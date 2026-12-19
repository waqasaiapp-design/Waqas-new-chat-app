import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Camera,
  ChevronLeft,
  ChevronRight,
  Eye,
  Image as ImageIcon,
  Link2,
  Loader2,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Shield,
  Smile,
  Trash2,
  Type,
  Users,
  Video,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import {
  deleteStatusUpdate,
  fetchActiveStatusesSnapshot,
  fetchAllowedContactViewerMap,
  fetchBlockedByAuthorsMap,
  getMyProfile,
  getStatusViewers,
  hasViewedStatus,
  publishStatusUpdate,
  recordStatusView,
  sendChatMessage,
  startDirectConversation,
  subscribeActiveStatuses,
  syncMyActiveStatusesAudience,
  updateUserProfile,
} from '../lib/chatService';
import { auth, formatAppError } from '../lib/firebase';
import {
  deleteUploadedMediaFile,
  getServerMediaLimits,
  inferMediaMime,
  isVideoMediaFile,
  uploadStatusMedia,
  UploadTaskHandle,
  withInferredMime,
} from '../lib/mediaUpload';
import { loadCachedStatuses, saveCachedStatuses } from '../lib/offlineStore';
import {
  buildSocialVideoFilename,
  detectSocialVideoLink,
  extractYouTubeVideoId,
  formatVideoBytes,
  getYouTubeEmbedUrl,
  getYouTubeThumbnailUrl,
  isUnsupportedVideoPlatformUrl,
  safeThumbnailUrl,
  SocialVideoPlatform,
} from '../lib/socialVideoLink';
import { canViewerSeeStatus } from '../lib/statusVisibility';
import {
  ContactRecord,
  Language,
  StatusPrivacyMode,
  StatusUpdate,
  StatusViewer,
  UserProfile,
} from '../types/chat';

interface UpdatesPanelProps {
  myProfile: UserProfile;
  contacts: ContactRecord[];
  peerProfiles?: Record<string, UserProfile>;
  directPeerUids?: string[];
  language: Language;
  onOpenChatConv?: (convId: string) => void;
  onProfileUpdated?: () => Promise<void>;
}

interface AuthorStatusGroup {
  uid: string;
  authorName: string;
  authorPhoto: string;
  statuses: StatusUpdate[];
  unseenCount: number;
  latestMs: number;
}

const BG_PALETTE = [
  '#128C7E',
  '#15803D',
  '#0F766E',
  '#1D4ED8',
  '#7C3AED',
  '#B45309',
  '#BE123C',
  '#1E293B',
];

const QUICK_EMOJIS = ['😀', '❤️', '🔥', '🎉', '👍', '🤲', '✨', '💚', '🥳', '🚀'];
const STORY_DURATION_MS = 6000;

function formatStatusTime(ts: unknown, expiresAtMs: number): string {
  let ms = expiresAtMs - 24 * 60 * 60 * 1000;
  if (typeof ts === 'number') {
    ms = ts;
  } else if (typeof (ts as { toMillis?: () => number })?.toMillis === 'function') {
    ms = (ts as { toMillis: () => number }).toMillis();
  } else if (typeof (ts as { toDate?: () => Date })?.toDate === 'function') {
    ms = (ts as { toDate: () => Date }).toDate().getTime();
  }
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const d = new Date(ms);
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return isToday ? `Today at ${timeStr}` : `Yesterday at ${timeStr}`;
}

/** JPEG poster frame for a Cloudinary-hosted video; other URLs have no generated thumbnail. */
function statusVideoPoster(url: string): string {
  if (!url.startsWith('https://res.cloudinary.com/') || !url.includes('/video/upload/')) return '';
  return url
    .replace('/video/upload/f_mp4,vc_h264/', '/video/upload/')
    .replace('/video/upload/', '/video/upload/so_0,w_480,f_jpg/')
    .replace(/\.[a-z0-9]+(\?.*)?$/i, '.jpg');
}

/** Fallback delivery URL when a transformed (f_mp4,vc_h264) Cloudinary video URL fails to load. */
function statusVideoFallbackUrl(url: string): string {
  if (!url.startsWith('https://res.cloudinary.com/') || !url.includes('/video/upload/f_mp4,vc_h264/')) return '';
  return url.replace('/video/upload/f_mp4,vc_h264/', '/video/upload/');
}

interface SegmentedRingAvatarProps {
  photoUrl: string;
  name: string;
  total: number;
  unseenCount: number;
  size?: number;
}

const SegmentedRingAvatar: React.FC<SegmentedRingAvatarProps> = ({
  photoUrl,
  name,
  total,
  unseenCount,
  size = 54,
}) => {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [photoUrl]);

  const stroke = 2.8;
  const radius = (size - stroke * 2) / 2;
  const cx = size / 2;
  const circumference = 2 * Math.PI * radius;
  const count = Math.max(1, Math.min(total, 18));
  const gap = count > 1 ? 4.5 : 0;
  const segLen = Math.max(2, circumference / count - gap);

  const seenCount = Math.max(0, count - Math.min(unseenCount, count));

  return (
    <div className="relative shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        {Array.from({ length: count }).map((_, idx) => {
          const isUnseen = idx >= seenCount;
          const offset = -idx * (segLen + gap);
          return (
            <circle
              key={idx}
              cx={cx}
              cy={cx}
              r={radius}
              fill="none"
              stroke={isUnseen ? '#10B981' : '#94A3B8'}
              strokeWidth={stroke}
              strokeDasharray={`${segLen} ${circumference}`}
              strokeDashoffset={offset}
              strokeLinecap="round"
            />
          );
        })}
      </svg>
      <div
        className="absolute inset-[5px] rounded-full overflow-hidden bg-emerald-100 dark:bg-emerald-950 flex items-center justify-center font-semibold text-emerald-700 dark:text-emerald-300 text-sm"
      >
        {photoUrl && !imgFailed ? (
          <img
            src={photoUrl}
            alt={name}
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="w-full h-full object-cover"
          />
        ) : (
          name.slice(0, 1).toUpperCase()
        )}
      </div>
    </div>
  );
};

export const UpdatesPanel: React.FC<UpdatesPanelProps> = ({
  myProfile,
  contacts,
  peerProfiles = {},
  directPeerUids = [],
  language,
  onOpenChatConv,
  onProfileUpdated,
}) => {
  const [statuses, setStatuses] = useState<StatusUpdate[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [allowedAuthors, setAllowedAuthors] = useState<Record<string, boolean>>({});
  const [blockedByAuthors, setBlockedByAuthors] = useState<Record<string, boolean>>({});
  const [refreshingFeed, setRefreshingFeed] = useState(false);
  const [myViewerCounts, setMyViewerCounts] = useState<Record<string, number>>({});
  const [myAvatarErr, setMyAvatarErr] = useState(false);
  const [viewedIds, setViewedIds] = useState<Set<string>>(() => {
    try {
      const saved = localStorage.getItem(`waqas_viewed_statuses_${myProfile.uid}`);
      return new Set(saved ? JSON.parse(saved) : []);
    } catch {
      return new Set();
    }
  });

  // Composer state
  const [showComposer, setShowComposer] = useState(false);
  const [composeType, setComposeType] = useState<'text' | 'media'>('text');
  const [statusText, setStatusText] = useState('');
  const [bgColor, setBgColor] = useState(BG_PALETTE[0]);
  const [fontStyle, setFontStyle] = useState<'sans' | 'serif' | 'mono'>('sans');
  const [caption, setCaption] = useState('');
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [mediaPreviewUrl, setMediaPreviewUrl] = useState('');
  const [uploadPercent, setUploadPercent] = useState(0);
  const [publishing, setPublishing] = useState(false);
  const [composerError, setComposerError] = useState('');
  const [publishPhase, setPublishPhase] = useState<'idle' | 'uploading' | 'saving'>('idle');
  const [privacyError, setPrivacyError] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const [feedError, setFeedError] = useState('');

  // Inline social video link conversion state (lives inside existing Text Status composer)
  const [convertingLink, setConvertingLink] = useState(false);
  const [convertPercent, setConvertPercent] = useState<number | null>(null);
  const [convertError, setConvertError] = useState('');
  const [convertMeta, setConvertMeta] = useState<{
    url: string;
    platform: SocialVideoPlatform;
    title: string;
    thumbnailUrl: string;
    sizeBytes?: number;
  } | null>(null);
  const [convertedPreviewMeta, setConvertedPreviewMeta] = useState<{
    platform: SocialVideoPlatform;
    title: string;
    thumbnailUrl: string;
    sizeBytes: number;
  } | null>(null);
  const convertAbortRef = useRef<AbortController | null>(null);
  const phoneVideoInputRef = useRef<HTMLInputElement | null>(null);

  // Status Privacy Modal state
  const [showPrivacyModal, setShowPrivacyModal] = useState(false);
  const [privacyMode, setPrivacyMode] = useState<StatusPrivacyMode>(
    myProfile.statusPrivacyMode || (myProfile.privacyStatus === 'everyone' ? 'everyone' : 'contacts')
  );
  const [excludedUids, setExcludedUids] = useState<string[]>(myProfile.statusExcludedUids || []);
  const [includedUids, setIncludedUids] = useState<string[]>(myProfile.statusIncludedUids || []);
  const [savingPrivacy, setSavingPrivacy] = useState(false);

  // Full-screen Story Viewer state
  const [viewerStack, setViewerStack] = useState<StatusUpdate[]>([]);
  const [viewerIndex, setViewerIndex] = useState(0);
  const [viewerProgress, setViewerProgress] = useState(0);
  const [viewerPaused, setViewerPaused] = useState(false);
  const [videoMuted, setVideoMuted] = useState(false);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const [mediaRetryNonce, setMediaRetryNonce] = useState(0);
  const [videoSrcOverride, setVideoSrcOverride] = useState<{ id: string; url: string } | null>(null);
  const [viewersList, setViewersList] = useState<StatusViewer[]>([]);
  const [showViewersSheet, setShowViewersSheet] = useState(false);

  // Private reply state
  const [replyText, setReplyText] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const [replyNotice, setReplyNotice] = useState('');
  const [lastReplyConvId, setLastReplyConvId] = useState<string | null>(null);

  const videoViewerRef = useRef<HTMLVideoElement | null>(null);
  const uploadHandleRef = useRef<UploadTaskHandle | null>(null);

  useEffect(() => {
    setMyAvatarErr(false);
  }, [myProfile.photoUrl]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(`waqas_viewed_statuses_${myProfile.uid}`);
      setViewedIds(new Set(saved ? JSON.parse(saved) : []));
    } catch {
      setViewedIds(new Set());
    }
  }, [myProfile.uid]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    setPrivacyMode(
      myProfile.statusPrivacyMode || (myProfile.privacyStatus === 'everyone' ? 'everyone' : 'contacts')
    );
    setExcludedUids(myProfile.statusExcludedUids || []);
    setIncludedUids(myProfile.statusIncludedUids || []);
  }, [
    myProfile.statusPrivacyMode,
    myProfile.privacyStatus,
    myProfile.statusExcludedUids,
    myProfile.statusIncludedUids,
  ]);

  useEffect(() => {
    let active = true;
    loadCachedStatuses(myProfile.uid).then((cached) => {
      if (active && cached.length > 0) {
        setStatuses((prev) => (prev.length > 0 ? prev : cached));
      }
    });
    const unsub = subscribeActiveStatuses(
      myProfile.uid,
      (fresh) => {
        if (!active) return;
        setStatuses(fresh);
        setNowMs(Date.now());
        saveCachedStatuses(myProfile.uid, fresh).catch(() => {});
      },
      (errMessage) => {
        if (active) setFeedError(errMessage);
      }
    );
    return () => {
      active = false;
      unsub();
    };
  }, [myProfile.uid]);

  // Generate local object URL preview for selected composer media
  useEffect(() => {
    if (!mediaFile) {
      setMediaPreviewUrl('');
      return;
    }
    const url = URL.createObjectURL(mediaFile);
    setMediaPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [mediaFile]);

  const blockedUidSet = useMemo(() => {
    const set = new Set<string>();
    contacts.forEach((c) => {
      if (c.blocked) set.add(c.contactUid);
    });
    return set;
  }, [contacts]);

  // Saved non-blocked contacts map
  const contactMap = useMemo(() => {
    const map = new Map<string, ContactRecord>();
    contacts.forEach((c) => {
      if (!c.blocked) map.set(c.contactUid, c);
    });
    return map;
  }, [contacts]);

  const contactUidSet = useMemo(() => new Set(contactMap.keys()), [contactMap]);

  const directPeerSet = useMemo(() => new Set(directPeerUids), [directPeerUids]);

  const peerAuthorUids = useMemo(() => {
    const set = new Set<string>();
    statuses.forEach((s) => {
      if (s.uid !== myProfile.uid) set.add(s.uid);
    });
    return Array.from(set).sort();
  }, [statuses, myProfile.uid]);

  const peerAuthorKey = peerAuthorUids.join(',');

  const refreshPeerPermissions = async () => {
    if (peerAuthorUids.length === 0) return;
    const [allowedRes, blockedRes] = await Promise.allSettled([
      fetchAllowedContactViewerMap(myProfile.uid, peerAuthorUids),
      fetchBlockedByAuthorsMap(myProfile.uid, peerAuthorUids),
    ]);
    if (allowedRes.status === 'fulfilled') {
      setAllowedAuthors(allowedRes.value);
    }
    if (blockedRes.status === 'fulfilled') {
      setBlockedByAuthors(blockedRes.value);
    }
  };

  useEffect(() => {
    if (peerAuthorUids.length === 0) {
      setAllowedAuthors({});
      setBlockedByAuthors({});
      return;
    }
    let active = true;
    const runRefresh = () => {
      if (!active) return;
      Promise.allSettled([
        fetchAllowedContactViewerMap(myProfile.uid, peerAuthorUids),
        fetchBlockedByAuthorsMap(myProfile.uid, peerAuthorUids),
      ]).then(([allowedRes, blockedRes]) => {
        if (!active) return;
        if (allowedRes.status === 'fulfilled') setAllowedAuthors(allowedRes.value);
        if (blockedRes.status === 'fulfilled') setBlockedByAuthors(blockedRes.value);
      });
    };
    runRefresh();
    const timer = window.setInterval(runRefresh, 20_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [myProfile.uid, peerAuthorKey]);

  const lastResumeRefreshRef = useRef(0);

  const handleManualRefresh = async () => {
    if (refreshingFeed) return;
    lastResumeRefreshRef.current = Date.now();
    setRefreshingFeed(true);
    try {
      setNowMs(Date.now());
      setFeedError('');
      await syncMyActiveStatusesAudience(
        myProfile.uid,
        [...Array.from(contactUidSet), ...directPeerUids],
        Array.from(blockedUidSet)
      );
      const fresh = await fetchActiveStatusesSnapshot(myProfile.uid, (msg) => {
        setFeedError(`Status refresh warning: ${msg}`);
      });
      setStatuses(fresh);
      saveCachedStatuses(myProfile.uid, fresh).catch(() => {});
      await refreshPeerPermissions();
    } catch {
      // Non-fatal if temporarily offline
    } finally {
      setRefreshingFeed(false);
    }
  };

  useEffect(() => {
    const onResume = () => {
      if (document.visibilityState === 'visible') {
        const now = Date.now();
        if (now - lastResumeRefreshRef.current < 4000) return;
        handleManualRefresh().catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('focus', onResume);
    return () => {
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('focus', onResume);
    };
  }, [myProfile.uid, peerAuthorKey]);

  const myStatuses = useMemo(
    () =>
      statuses
        .filter((s) => s.uid === myProfile.uid && s.expiresAtMs > nowMs)
        .sort((a, b) => a.expiresAtMs - b.expiresAtMs),
    [statuses, myProfile.uid, nowMs]
  );

  // Load real viewer counts for user's own active statuses
  useEffect(() => {
    if (myStatuses.length === 0) {
      setMyViewerCounts({});
      return;
    }
    let cancelled = false;
    Promise.all(
      myStatuses.map(async (st) => {
        try {
          const list = await getStatusViewers(st.id);
          return [st.id, list.length] as const;
        } catch {
          return [st.id, 0] as const;
        }
      })
    ).then((entries) => {
      if (cancelled) return;
      const map: Record<string, number> = {};
      entries.forEach(([id, count]) => {
        map[id] = count;
      });
      setMyViewerCounts(map);
    });
    return () => {
      cancelled = true;
    };
  }, [myStatuses.map((s) => s.id).join(',')]);

  const visiblePeerStatuses = useMemo(() => {
    return statuses.filter((s) =>
      canViewerSeeStatus({
        status: s,
        viewerUid: myProfile.uid,
        nowMs,
        myBlockedUids: blockedUidSet,
        blockedByAuthorMap: blockedByAuthors,
        contactUids: contactUidSet,
        allowedByAuthorMap: allowedAuthors,
        directPeerUids: directPeerSet,
      })
    );
  }, [
    statuses,
    myProfile.uid,
    nowMs,
    blockedUidSet,
    blockedByAuthors,
    contactUidSet,
    allowedAuthors,
    directPeerSet,
  ]);

  // Viewed state also lives in Firestore (statuses/{id}/viewers/{me}), so it follows the user across devices.
  const checkedViewedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const pending = visiblePeerStatuses
      .map((s) => s.id)
      .filter((id) => !viewedIds.has(id) && !checkedViewedRef.current.has(id));
    if (pending.length === 0) return;
    pending.forEach((id) => checkedViewedRef.current.add(id));
    let cancelled = false;
    Promise.all(pending.map(async (id) => ((await hasViewedStatus(id, myProfile.uid)) ? id : null))).then((ids) => {
      const seen = ids.filter((x): x is string => !!x);
      if (cancelled || seen.length === 0) return;
      setViewedIds((prev) => {
        const next = new Set(prev);
        seen.forEach((id) => next.add(id));
        try {
          localStorage.setItem(`waqas_viewed_statuses_${myProfile.uid}`, JSON.stringify(Array.from(next)));
        } catch {
          // storage unavailable
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [visiblePeerStatuses, myProfile.uid]);

  const { unseenGroups, viewedGroups } = useMemo(() => {
    const byUid = new Map<string, AuthorStatusGroup>();
    for (const st of visiblePeerStatuses) {
      const livePeer = peerProfiles[st.uid];
      const resolvedName =
        contactMap.get(st.uid)?.displayName || livePeer?.fullName || st.authorName;
      const resolvedPhoto = livePeer?.photoUrl ?? st.authorPhoto;
      let grp = byUid.get(st.uid);
      if (!grp) {
        grp = {
          uid: st.uid,
          authorName: resolvedName,
          authorPhoto: resolvedPhoto,
          statuses: [],
          unseenCount: 0,
          latestMs: st.expiresAtMs,
        };
        byUid.set(st.uid, grp);
      } else {
        if (resolvedPhoto) grp.authorPhoto = resolvedPhoto;
        grp.authorName = resolvedName;
      }
      grp.statuses.push({
        ...st,
        authorName: resolvedName,
        authorPhoto: resolvedPhoto,
      });
      if (!viewedIds.has(st.id)) {
        grp.unseenCount += 1;
      }
      if (st.expiresAtMs > grp.latestMs) {
        grp.latestMs = st.expiresAtMs;
      }
    }

    const unseen: AuthorStatusGroup[] = [];
    const viewed: AuthorStatusGroup[] = [];
    for (const grp of byUid.values()) {
      grp.statuses.sort((a, b) => a.expiresAtMs - b.expiresAtMs);
      if (grp.unseenCount > 0) unseen.push(grp);
      else viewed.push(grp);
    }
    unseen.sort((a, b) => b.latestMs - a.latestMs);
    viewed.sort((a, b) => b.latestMs - a.latestMs);
    return { unseenGroups: unseen, viewedGroups: viewed };
  }, [visiblePeerStatuses, contactMap, peerProfiles, viewedIds]);

  const privacySelectablePeers = useMemo(() => {
    const map = new Map<string, string>();
    contacts.forEach((c) => {
      if (!c.blocked && c.contactUid !== myProfile.uid) {
        map.set(c.contactUid, c.displayName);
      }
    });
    directPeerUids.forEach((uid) => {
      if (uid !== myProfile.uid && !blockedUidSet.has(uid) && !map.has(uid)) {
        map.set(uid, peerProfiles[uid]?.fullName || 'Chat Friend');
      }
    });
    return Array.from(map.entries()).map(([uid, name]) => ({ uid, name }));
  }, [contacts, directPeerUids, blockedUidSet, peerProfiles, myProfile.uid]);

  const activeStatus = viewerStack[viewerIndex] || null;
  const activeYouTubeId = useMemo(
    () => (activeStatus?.type === 'text' ? extractYouTubeVideoId(activeStatus.text) : null),
    [activeStatus?.type, activeStatus?.text]
  );

  // Record view, reset media state, and load viewers when activeStatus changes
  useEffect(() => {
    if (!activeStatus) {
      setViewersList([]);
      setShowViewersSheet(false);
      setReplyNotice('');
      setLastReplyConvId(null);
      setMediaLoading(false);
      setMediaError(false);
      return;
    }

    setMediaError(false);
    setMediaLoading(activeStatus.type !== 'text' && Boolean(activeStatus.mediaUrl));

    if (activeStatus.uid === myProfile.uid) {
      getStatusViewers(activeStatus.id)
        .then((list) => {
          setViewersList(list);
          setMyViewerCounts((prev) => ({ ...prev, [activeStatus.id]: list.length }));
        })
        .catch(() => {});
    } else {
      recordStatusView(activeStatus.id, myProfile).catch(() => {});
      setViewedIds((prev) => {
        if (prev.has(activeStatus.id)) return prev;
        const next = new Set(prev);
        next.add(activeStatus.id);
        localStorage.setItem(
          `waqas_viewed_statuses_${myProfile.uid}`,
          JSON.stringify(Array.from(next))
        );
        return next;
      });
    }
  }, [activeStatus?.id, myProfile.uid]);

  const handleNextStory = () => {
    if (viewerIndex + 1 < viewerStack.length) {
      setViewerIndex((i) => i + 1);
      setViewerProgress(0);
    } else {
      setViewerStack([]);
      setViewerIndex(0);
    }
  };

  const handlePrevStory = () => {
    if (viewerIndex > 0) {
      setViewerIndex((i) => i - 1);
      setViewerProgress(0);
    } else {
      setViewerProgress(0);
    }
  };

  // Auto-advance timer for text and loaded image statuses (paused for videos and YouTube embeds)
  useEffect(() => {
    if (!activeStatus || viewerPaused || showViewersSheet) return;
    if (activeStatus.type === 'video' || activeYouTubeId) return;
    if (activeStatus.type === 'image' && (mediaLoading || mediaError)) return;

    setViewerProgress(0);
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      const elapsed = Date.now() - startedAt;
      const pct = Math.min(100, (elapsed / STORY_DURATION_MS) * 100);
      setViewerProgress(pct);
      if (elapsed >= STORY_DURATION_MS) {
        window.clearInterval(timer);
        handleNextStory();
      }
    }, 50);

    return () => window.clearInterval(timer);
  }, [
    activeStatus?.id,
    viewerPaused,
    showViewersSheet,
    mediaLoading,
    mediaError,
    viewerIndex,
    viewerStack.length,
  ]);

  const openStack = (items: StatusUpdate[], startIdx = 0) => {
    if (items.length === 0) return;
    setViewerStack(items);
    setViewerIndex(startIdx);
    setViewerProgress(0);
    setViewerPaused(false);
    setReplyText('');
  };

  const openGroupStack = (grp: AuthorStatusGroup) => {
    const firstUnseen = grp.statuses.findIndex((s) => !viewedIds.has(s.id));
    openStack(grp.statuses, firstUnseen >= 0 ? firstUnseen : 0);
  };

  const handleSavePrivacy = async () => {
    setPrivacyError('');
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setPrivacyError('Connect to the internet to update status privacy settings.');
      return;
    }
    if (privacyMode === 'only' && includedUids.length === 0) {
      setPrivacyError('Select at least 1 contact to share with, or choose a different option.');
      return;
    }
    setSavingPrivacy(true);
    try {
      await updateUserProfile(myProfile, {
        privacyStatus: privacyMode === 'everyone' ? 'everyone' : 'contacts',
        statusPrivacyMode: privacyMode,
        statusExcludedUids: excludedUids,
        statusIncludedUids: includedUids,
      });
      if (onProfileUpdated) await onProfileUpdated();
      setShowPrivacyModal(false);
    } catch (err) {
      setPrivacyError(formatAppError(err, 'firestore'));
    } finally {
      setSavingPrivacy(false);
    }
  };

  // One id per composing attempt (retries reuse it) and an upload that finished but was not saved yet.
  const statusIdRef = useRef<string | null>(null);
  const pendingUploadRef = useRef<{ file: File; mediaUrl: string; mime: string } | null>(null);
  const publishingRef = useRef(false);

  const discardPendingUpload = () => {
    const pending = pendingUploadRef.current;
    pendingUploadRef.current = null;
    statusIdRef.current = null;
    if (pending) void deleteUploadedMediaFile(pending.mediaUrl, 'status');
  };

  const cancelVideoConversion = () => {
    if (convertAbortRef.current) {
      convertAbortRef.current.abort();
      convertAbortRef.current = null;
    }
    setConvertingLink(false);
    setConvertPercent(null);
  };

  const resetConversionState = () => {
    cancelVideoConversion();
    setConvertError('');
    setConvertMeta(null);
    setConvertedPreviewMeta(null);
  };

  const detectedVideoLink = useMemo(() => detectSocialVideoLink(statusText), [statusText]);
  const detectedYouTubeId = useMemo(
    () => (detectedVideoLink?.platform === 'youtube' ? extractYouTubeVideoId(detectedVideoLink.url) : null),
    [detectedVideoLink]
  );
  const unsupportedVideoPlatform = useMemo(
    () => (!detectedVideoLink ? isUnsupportedVideoPlatformUrl(statusText) : null),
    [detectedVideoLink, statusText]
  );

  // Clear stale conversion errors/metadata when the user edits or removes the pasted link
  useEffect(() => {
    if (!detectedVideoLink) {
      setConvertError('');
      setConvertMeta(null);
      return;
    }
    if (convertMeta && convertMeta.url !== detectedVideoLink.url) {
      setConvertError('');
      setConvertMeta(null);
    }
  }, [detectedVideoLink, convertMeta]);

  const handleConvertSocialVideo = async () => {
    if (!detectedVideoLink || convertingLink || publishingRef.current) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setConvertError('You are offline. Connect to the internet to convert this video link.');
      return;
    }
    setComposerError('');
    setConvertError('');
    setConvertingLink(true);
    setConvertPercent(null);

    const controller = new AbortController();
    convertAbortRef.current = controller;

    try {
      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) {
        setConvertError('Please sign in again to convert a video link.');
        return;
      }

      const response = await fetch('/api/status/social-video/download', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ url: detectedVideoLink.url }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let payload: {
          message?: string;
          title?: string;
          thumbnailUrl?: string;
        } = {};
        try {
          payload = await response.json();
        } catch {
          payload = {};
        }
        const safeThumb = safeThumbnailUrl(payload.thumbnailUrl);
        if (payload.title || safeThumb) {
          setConvertMeta({
            url: detectedVideoLink.url,
            platform: detectedVideoLink.platform,
            title: payload.title || '',
            thumbnailUrl: safeThumb,
          });
        }
        setConvertError(
          payload.message ||
            'Could not retrieve a playable video from this link. Save the video on your phone and pick it below.'
        );
        return;
      }

      const mimeHeader = (response.headers.get('X-Video-Mime') || response.headers.get('Content-Type') || 'video/mp4')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!mimeHeader.startsWith('video/')) {
        setConvertError('The link did not return a playable video file.');
        return;
      }

      const rawTitle = response.headers.get('X-Video-Title');
      const rawThumb = response.headers.get('X-Video-Thumbnail');
      const rawFilename = response.headers.get('X-Video-Filename');
      const decodeSafe = (v: string | null) => {
        if (!v) return '';
        try {
          return decodeURIComponent(v);
        } catch {
          return '';
        }
      };

      const title = decodeSafe(rawTitle);
      const thumbnailUrl = safeThumbnailUrl(decodeSafe(rawThumb));
      const filename =
        decodeSafe(rawFilename) || buildSocialVideoFilename(detectedVideoLink.platform, mimeHeader, title);

      const contentLength = Number(response.headers.get('Content-Length') || 0);
      const chunks: Uint8Array[] = [];
      let received = 0;

      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            if (contentLength > 0) {
              setConvertPercent(Math.min(99, Math.round((received / contentLength) * 100)));
            }
          }
        }
      } else {
        const buf = new Uint8Array(await response.arrayBuffer());
        chunks.push(buf);
        received = buf.byteLength;
      }

      if (received <= 0) {
        setConvertError('Downloaded video file was empty. Try again or select the video from your phone.');
        return;
      }

      const blob = new Blob(chunks as BlobPart[], { type: mimeHeader });
      const file = new File([blob], filename, { type: mimeHeader });
      setConvertPercent(100);

      const accepted = await pickStatusFile(file);
      if (accepted) {
        setConvertedPreviewMeta({
          platform: detectedVideoLink.platform,
          title,
          thumbnailUrl,
          sizeBytes: file.size,
        });
        setConvertError('');
        setComposeType('media');
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        setConvertError('');
        return;
      }
      setConvertError(
        'Could not convert this video link right now. Please retry or select the video from your phone.'
      );
    } finally {
      if (convertAbortRef.current === controller) {
        convertAbortRef.current = null;
      }
      setConvertingLink(false);
      setConvertPercent(null);
    }
  };

  const closeComposer = () => {
    if (publishingRef.current) return;
    resetConversionState();
    discardPendingUpload();
    setShowComposer(false);
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (publishingRef.current) return; // double tap / Enter while a publish is running
    setComposerError('');
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setComposerError('You are offline. Connect to the internet to publish a status update.');
      return;
    }
    if (composeType === 'text' && !statusText.trim()) {
      setComposerError('Please enter text for your status.');
      return;
    }
    if (composeType === 'media' && !mediaFile) {
      setComposerError('Please select a photo or video.');
      return;
    }
    if (privacyMode === 'only' && includedUids.length === 0) {
      setComposerError('Select at least 1 contact in "Only share with..." or switch privacy.');
      return;
    }

    publishingRef.current = true;
    setPublishing(true);
    setUploadPercent(0);
    setPublishPhase(composeType === 'media' ? 'uploading' : 'saving');
    let uploadDone = false;
    try {
      if (composeType === 'text' && pendingUploadRef.current) discardPendingUpload();
      if (!statusIdRef.current) {
        statusIdRef.current = `st_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
      }
      const base = {
        myProfile,
        statusId: statusIdRef.current,
        privacyMode,
        excludedUids,
        includedUids,
        extraCandidateUids: [...Array.from(contactUidSet), ...directPeerUids],
        extraBlockedUids: Array.from(blockedUidSet),
      };

      if (composeType === 'text') {
        await publishStatusUpdate({ ...base, type: 'text', text: statusText.trim(), bgColor, fontStyle, mediaUrl: '', caption: '' });
      } else if (mediaFile) {
        let pending = pendingUploadRef.current;
        if (!pending || pending.file !== mediaFile) {
          if (pending) void deleteUploadedMediaFile(pending.mediaUrl, 'status');
          pendingUploadRef.current = null;
          const handle = uploadStatusMedia(mediaFile, myProfile.uid, setUploadPercent);
          uploadHandleRef.current = handle;
          const uploaded = await handle.promise;
          uploadHandleRef.current = null;
          pending = {
            file: mediaFile,
            mediaUrl: uploaded.mediaUrl,
            mime: (uploaded.mediaMime || inferMediaMime(mediaFile)).toLowerCase(),
          };
          pendingUploadRef.current = pending;
        }
        uploadDone = true;
        setUploadPercent(100);
        setPublishPhase('saving');
        await publishStatusUpdate({
          ...base,
          type: pending.mime.startsWith('video/') ? 'video' : 'image',
          text: '',
          bgColor,
          mediaUrl: pending.mediaUrl,
          caption: caption.trim(),
        });
      }
      // Saved: the media now belongs to the status, so it must not be cleaned up as an orphan.
      pendingUploadRef.current = null;
      statusIdRef.current = null;
      resetConversionState();
      setStatusText('');
      setCaption('');
      setMediaFile(null);
      setShowComposer(false);
    } catch (err) {
      uploadHandleRef.current = null;
      if (uploadDone) {
        // Keep the uploaded file: pressing Publish again re-saves it without uploading twice.
        setComposerError(
          `${formatAppError(err, 'firestore')} Your ${composeType === 'media' ? 'upload is kept' : 'status is kept'}; tap Publish to retry.`
        );
      } else {
        setComposerError(formatAppError(err, composeType === 'text' ? 'firestore' : 'storage'));
      }
    } finally {
      publishingRef.current = false;
      setPublishing(false);
      setPublishPhase('idle');
      setUploadPercent(0);
    }
  };

  const [statusLimitText, setStatusLimitText] = useState('');
  useEffect(() => {
    void getServerMediaLimits().then((l) => {
      if (l) {
        setStatusLimitText(
          `photos up to ${Math.round(l.imageBytes / 1048576)} MB, videos up to ${Math.round(l.videoBytes / 1048576)} MB`
        );
      }
    });
  }, []);

  const pickStatusFile = async (file: File | null, clearConvertedBadge = false): Promise<boolean> => {
    if (!file) return false;
    const mime = inferMediaMime(file);
    const okType = /^(image\/(jpeg|png|webp|gif|heic|heif)|video\/(mp4|webm|quicktime|3gpp))$/.test(mime);
    if (!okType) {
      setComposerError(`Unsupported file type (${mime || 'unknown'}). Choose a photo or an MP4/WebM/MOV video.`);
      return false;
    }
    const limits = await getServerMediaLimits();
    const maxBytes = limits ? (mime.startsWith('video/') ? limits.videoBytes : limits.imageBytes) : 500 * 1024 * 1024;
    if (file.size <= 0 || file.size > maxBytes) {
      setComposerError(`This file is too large. Limit: ${Math.round(maxBytes / 1048576)} MB.`);
      return false;
    }
    setComposerError('');
    if (clearConvertedBadge) setConvertedPreviewMeta(null);
    discardPendingUpload();
    setMediaFile(withInferredMime(file));
    return true;
  };

  const handleDeleteCurrentStatus = async (statusId: string) => {
    if (typeof window !== 'undefined' && !window.confirm('Delete this status update?')) return;
    setDeleteError('');
    try {
      await deleteStatusUpdate(statusId);
    } catch (err) {
      setDeleteError(formatAppError(err, 'firestore'));
      return;
    }
    const remaining = viewerStack.filter((s) => s.id !== statusId);
    if (remaining.length === 0) {
      setViewerStack([]);
      setViewerIndex(0);
    } else {
      setViewerStack(remaining);
      setViewerIndex((i) => Math.min(i, remaining.length - 1));
      setViewerProgress(0);
    }
  };

  const handlePrivateReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeStatus || !replyText.trim() || sendingReply) return;
    setSendingReply(true);
    setReplyNotice('');
    try {
      const peerProfile = await getMyProfile(activeStatus.uid);
      if (!peerProfile) {
        setReplyNotice('Could not load recipient profile.');
        return;
      }
      const convId = await startDirectConversation(myProfile, peerProfile);
      const statusSnippet =
        activeStatus.type === 'text'
          ? activeStatus.text
          : activeStatus.caption || `${activeStatus.type} status`;
      await sendChatMessage({
        convId,
        convType: 'direct',
        convTitle: peerProfile.fullName,
        convPhoto: peerProfile.photoUrl,
        senderProfile: myProfile,
        memberUids: [myProfile.uid, peerProfile.uid],
        type: 'text',
        text: replyText.trim(),
        isEncrypted: false,
        replyPreview: `Status reply: ${statusSnippet.slice(0, 80)}`,
      });
      setReplyText('');
      setLastReplyConvId(convId);
      setReplyNotice(`Reply sent privately to ${activeStatus.authorName}`);
    } catch (err) {
      setReplyNotice(formatAppError(err, 'firestore'));
    } finally {
      setSendingReply(false);
    }
  };

  const privacyLabel =
    privacyMode === 'everyone'
      ? 'Everyone on WAQAS CHAT'
      : privacyMode === 'except'
        ? `My contacts except (${excludedUids.length})`
        : privacyMode === 'only'
          ? `Only share with (${includedUids.length})`
          : 'My contacts';

  const totalMyViews = Object.values(myViewerCounts).reduce((a, b) => a + b, 0);

  const toggleSelectionUid = (uid: string, list: string[], setter: (v: string[]) => void) => {
    setter(list.includes(uid) ? list.filter((id) => id !== uid) : [...list, uid]);
  };

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-6 max-w-3xl mx-auto w-full space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold">{t(language, 'updates')}</h2>
          <p className="text-xs text-slate-500">
            Photos, videos & text statuses from real contacts · 24h expiry
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={refreshingFeed}
            className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            title="Refresh statuses"
          >
            <RefreshCw className={`w-4 h-4 ${refreshingFeed ? 'animate-spin text-emerald-600' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => {
              setPrivacyError('');
              setShowPrivacyModal(true);
            }}
            className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-slate-800 text-xs font-medium flex items-center gap-1.5"
          >
            <Lock className="w-3.5 h-3.5 text-emerald-600" />
            <span>{t(language, 'statusPrivacy')}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setComposeType('media');
              setShowComposer(true);
            }}
            className="p-2.5 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
            title="Photo / Video Status"
          >
            <Camera className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              setComposeType('text');
              setShowComposer(true);
            }}
            className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm"
          >
            <Plus className="w-4 h-4" />
            <span>{t(language, 'addStatus')}</span>
          </button>
        </div>
      </div>

      {feedError && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{feedError}</span>
        </div>
      )}

      {/* My Status Section */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() =>
              myStatuses.length > 0 ? openStack(myStatuses, 0) : setShowComposer(true)
            }
            className="flex items-center gap-3.5 text-left flex-1 min-w-0"
          >
            <div className="relative">
              {myStatuses.length > 0 ? (
                <SegmentedRingAvatar
                  photoUrl={myProfile.photoUrl}
                  name={myProfile.fullName}
                  total={myStatuses.length}
                  unseenCount={myStatuses.length}
                  size={56}
                />
              ) : (
                <div className="w-14 h-14 rounded-full bg-emerald-100 dark:bg-emerald-950 overflow-hidden flex items-center justify-center font-bold text-lg text-emerald-700">
                  {myProfile.photoUrl && !myAvatarErr ? (
                    <img
                      src={myProfile.photoUrl}
                      alt={myProfile.fullName}
                      referrerPolicy="no-referrer"
                      onError={() => setMyAvatarErr(true)}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    myProfile.fullName.slice(0, 1).toUpperCase()
                  )}
                </div>
              )}
              {myStatuses.length === 0 && (
                <span className="absolute -bottom-0.5 -right-0.5 w-5 h-5 rounded-full bg-emerald-600 text-white border-2 border-white dark:border-[#111B21] flex items-center justify-center">
                  <Plus className="w-3 h-3" />
                </span>
              )}
            </div>
            <div className="min-w-0">
              <p className="text-sm font-bold text-slate-900 dark:text-white">
                {t(language, 'myStatus')}
              </p>
              <p className="text-xs text-slate-500 truncate">
                {myStatuses.length === 0
                  ? 'Tap to add status update'
                  : `${myStatuses.length} active update${myStatuses.length > 1 ? 's' : ''} · ${totalMyViews} total view${totalMyViews === 1 ? '' : 's'}`}
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => setShowComposer(true)}
            className="px-3 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 text-xs font-semibold hover:bg-emerald-100"
          >
            + Add
          </button>
        </div>

        {deleteError && (
          <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
            {deleteError}
          </div>
        )}

        {myStatuses.length > 0 && (
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
            {myStatuses.map((st, idx) => (
              <div
                key={st.id}
                className="flex items-center justify-between gap-3 p-2 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-900/60 transition-colors"
              >
                <button
                  type="button"
                  onClick={() => openStack(myStatuses, idx)}
                  className="flex items-center gap-3 text-left flex-1 min-w-0"
                >
                  <div
                    className="w-10 h-10 rounded-full flex items-center justify-center text-white text-[11px] font-bold shrink-0 overflow-hidden border border-emerald-500"
                    style={{ backgroundColor: st.bgColor }}
                  >
                    {st.type === 'image' && st.mediaUrl ? (
                      <img
                        src={st.mediaUrl}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : st.type === 'video' && st.mediaUrl ? (
                      statusVideoPoster(st.mediaUrl) ? (
                        <img
                          src={statusVideoPoster(st.mediaUrl)}
                          alt=""
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <video
                          src={st.mediaUrl}
                          muted
                          playsInline
                          preload="metadata"
                          className="w-full h-full object-cover"
                        />
                      )
                    ) : st.type === 'text' && extractYouTubeVideoId(st.text) ? (
                      <img
                        src={getYouTubeThumbnailUrl(extractYouTubeVideoId(st.text)!)}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      st.text.slice(0, 2).toUpperCase()
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-semibold truncate">
                      {st.type === 'text'
                        ? extractYouTubeVideoId(st.text)
                          ? 'YouTube Video Status'
                          : st.text
                        : st.caption || `${st.type.toUpperCase()} status`}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      {formatStatusTime(st.createdAt, st.expiresAtMs)} ·{' '}
                      <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                        {myViewerCounts[st.id] ?? 0} views
                      </span>
                    </p>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteCurrentStatus(st.id)}
                  className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                  title="Delete status"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Unseen / Recent Updates */}
      <section className="space-y-2.5">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 px-1">
          {t(language, 'recentStatus')} ({unseenGroups.length})
        </h3>
        {unseenGroups.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-5 text-center text-xs text-slate-500">
            No unseen updates from your contacts right now.
          </div>
        ) : (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
            {unseenGroups.map((grp) => {
              const latest = grp.statuses[grp.statuses.length - 1];
              return (
                <button
                  key={grp.uid}
                  type="button"
                  onClick={() => openGroupStack(grp)}
                  className="w-full p-3.5 flex items-center gap-3.5 text-left hover:bg-emerald-50/40 dark:hover:bg-slate-900/60 transition-colors"
                >
                  <SegmentedRingAvatar
                    photoUrl={grp.authorPhoto}
                    name={grp.authorName}
                    total={grp.statuses.length}
                    unseenCount={grp.unseenCount}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-semibold truncate">{grp.authorName}</p>
                      <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium shrink-0">
                        {grp.unseenCount} new
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 truncate">
                      {formatStatusTime(latest.createdAt, latest.expiresAtMs)} ·{' '}
                      {latest.caption || latest.text || `${latest.type} status`}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Viewed Updates */}
      {viewedGroups.length > 0 && (
        <section className="space-y-2.5">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 px-1">
            {t(language, 'viewedStatus')} ({viewedGroups.length})
          </h3>
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
            {viewedGroups.map((grp) => {
              const latest = grp.statuses[grp.statuses.length - 1];
              return (
                <button
                  key={grp.uid}
                  type="button"
                  onClick={() => openGroupStack(grp)}
                  className="w-full p-3.5 flex items-center gap-3.5 text-left opacity-80 hover:opacity-100 hover:bg-slate-50 dark:hover:bg-slate-900/60 transition-all"
                >
                  <SegmentedRingAvatar
                    photoUrl={grp.authorPhoto}
                    name={grp.authorName}
                    total={grp.statuses.length}
                    unseenCount={0}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold truncate">{grp.authorName}</p>
                    <p className="text-xs text-slate-500 truncate">
                      {formatStatusTime(latest.createdAt, latest.expiresAtMs)} ·{' '}
                      {grp.statuses.length} update{grp.statuses.length > 1 ? 's' : ''}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Composer Modal */}
      {showComposer && (
        <div className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4">
          <form
            onSubmit={handlePublish}
            className="max-w-md w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 space-y-4 max-h-[92vh] overflow-y-auto"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display font-bold text-base">Create 24-Hour Status</h3>
              <button
                type="button"
                onClick={closeComposer}
                className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {composerError && (
              <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
                {composerError}
              </div>
            )}

            <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-[#0B141A]">
              <button
                type="button"
                onClick={() => setComposeType('text')}
                className={`py-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 ${
                  composeType === 'text' ? 'bg-white dark:bg-emerald-700 shadow-sm' : ''
                }`}
              >
                <Type className="w-4 h-4" /> Text
              </button>
              <button
                type="button"
                onClick={() => setComposeType('media')}
                className={`py-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 ${
                  composeType === 'media' ? 'bg-white dark:bg-emerald-700 shadow-sm' : ''
                }`}
              >
                <ImageIcon className="w-4 h-4" /> Photo / Video
              </button>
            </div>

            {composeType === 'text' ? (
              <div className="space-y-3">
                <textarea
                  rows={5}
                  required
                  maxLength={700}
                  value={statusText}
                  onChange={(e) => setStatusText(e.target.value)}
                  placeholder="Type a status update..."
                  style={{ backgroundColor: bgColor }}
                  className={`w-full p-5 rounded-2xl text-white placeholder-white/70 text-center text-lg focus:outline-none ${
                    fontStyle === 'serif'
                      ? 'font-serif'
                      : fontStyle === 'mono'
                        ? 'font-mono font-semibold'
                        : 'font-sans font-semibold'
                  }`}
                />

                {/* Hidden direct phone video picker triggered by fallback button */}
                <input
                  ref={phoneVideoInputRef}
                  type="file"
                  accept="video/*"
                  className="hidden"
                  onChange={async (e) => {
                    const picked = e.target.files?.[0] || null;
                    e.target.value = '';
                    if (!picked) return;
                    const ok = await pickStatusFile(picked, true);
                    if (ok) {
                      setConvertError('');
                      setComposeType('media');
                    }
                  }}
                />

                {/* Inline social video link detector & Convert to Video action */}
                {detectedVideoLink && (
                  <div className="p-2.5 rounded-xl border border-emerald-200 dark:border-emerald-800/80 bg-emerald-50/70 dark:bg-emerald-950/30 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        {convertMeta?.thumbnailUrl ? (
                          <img
                            src={convertMeta.thumbnailUrl}
                            alt=""
                            referrerPolicy="no-referrer"
                            className="w-9 h-9 rounded-lg object-cover shrink-0 border border-emerald-200 dark:border-emerald-800"
                          />
                        ) : (
                          <span className="w-8 h-8 rounded-lg bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
                            <Link2 className="w-4 h-4" />
                          </span>
                        )}
                        <div className="min-w-0">
                          <p className="text-[11px] font-semibold text-emerald-800 dark:text-emerald-200 truncate">
                            {detectedVideoLink.label} detected
                          </p>
                          <p className="text-[10px] text-slate-600 dark:text-slate-400 truncate">
                            {convertMeta?.title || detectedVideoLink.host}
                          </p>
                        </div>
                      </div>
                      {convertingLink ? (
                        <button
                          type="button"
                          onClick={cancelVideoConversion}
                          className="px-2.5 py-1.5 rounded-lg border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-[11px] font-semibold shrink-0 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                        >
                          Cancel
                        </button>
                      ) : !convertError ? (
                        <button
                          type="button"
                          disabled={publishing}
                          onClick={handleConvertSocialVideo}
                          className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-[11px] font-semibold shrink-0 flex items-center gap-1"
                        >
                          <Video className="w-3.5 h-3.5" />
                          <span>Convert to Video</span>
                        </button>
                      ) : null}
                    </div>

                    {convertingLink && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[10px] text-emerald-800 dark:text-emerald-300">
                          <span className="flex items-center gap-1.5">
                            <Loader2 className="w-3 h-3 animate-spin" />
                            {convertPercent !== null
                              ? `Downloading video... ${convertPercent}%`
                              : 'Checking public video link...'}
                          </span>
                        </div>
                        <div className="w-full h-1.5 rounded-full bg-emerald-200/70 dark:bg-emerald-900/60 overflow-hidden">
                          <div
                            className={`h-full bg-emerald-600 transition-all ${
                              convertPercent === null ? 'w-1/3 animate-pulse' : ''
                            }`}
                            style={convertPercent !== null ? { width: `${convertPercent}%` } : undefined}
                          />
                        </div>
                      </div>
                    )}

                    {convertError && !convertingLink && (
                      detectedYouTubeId ? (
                        <div className="p-2.5 rounded-xl bg-white dark:bg-[#0B141A] border border-emerald-200 dark:border-emerald-800 space-y-2">
                          <div className={`w-full overflow-hidden rounded-lg bg-black ${detectedVideoLink.isReel ? 'aspect-[9/14] max-h-64 mx-auto max-w-[200px]' : 'aspect-video'}`}>
                            <iframe
                              src={getYouTubeEmbedUrl(detectedYouTubeId)}
                              title={convertMeta?.title || 'YouTube video preview'}
                              className="w-full h-full border-0"
                              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                              referrerPolicy="strict-origin-when-cross-origin"
                              allowFullScreen
                            />
                          </div>
                          <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-snug">
                            YouTube blocks direct MP4 downloads from servers, so this publishes as a <strong>playable official YouTube Status</strong> (24h expiry &amp; same privacy).
                          </p>
                          <div className="flex items-center gap-2 flex-wrap">
                            <button
                              type="submit"
                              disabled={publishing}
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-[11px] font-semibold flex items-center gap-1"
                            >
                              <Play className="w-3.5 h-3.5" />
                              <span>Publish YouTube Status</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => phoneVideoInputRef.current?.click()}
                              className="px-2.5 py-1.5 rounded-lg border border-emerald-300 dark:border-emerald-700 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/50"
                            >
                              Select MP4 from Phone
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/80 space-y-2">
                          <p className="text-[11px] text-rose-700 dark:text-rose-300 leading-snug">
                            {convertError}
                          </p>
                          <div className="flex items-center gap-2 flex-wrap">
                            <button
                              type="button"
                              onClick={handleConvertSocialVideo}
                              className="px-2.5 py-1 rounded-lg border border-rose-300 dark:border-rose-800 text-[11px] font-semibold text-rose-700 dark:text-rose-200 hover:bg-rose-100/70 dark:hover:bg-rose-900/40"
                            >
                              Retry
                            </button>
                            <button
                              type="button"
                              onClick={() => phoneVideoInputRef.current?.click()}
                              className="px-2.5 py-1 rounded-lg bg-white dark:bg-[#0B141A] border border-emerald-300 dark:border-emerald-700 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/50"
                            >
                              Select Video from Phone
                            </button>
                          </div>
                        </div>
                      )
                    )}
                  </div>
                )}

                {!detectedVideoLink && unsupportedVideoPlatform && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 rounded-xl px-2.5 py-1.5">
                    {unsupportedVideoPlatform} links cannot be converted directly. Paste a public TikTok, Facebook video/Reel, or direct MP4/WebM link, or pick a video from Photo / Video.
                  </p>
                )}

                {/* Emoji bar + Font selector */}
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1 flex-wrap">
                    {QUICK_EMOJIS.slice(0, 7).map((emo) => (
                      <button
                        key={emo}
                        type="button"
                        onClick={() => setStatusText((prev) => `${prev}${emo}`.slice(0, 700))}
                        className="w-7 h-7 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-sm"
                      >
                        {emo}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setFontStyle((f) => (f === 'sans' ? 'serif' : f === 'serif' ? 'mono' : 'sans'))
                    }
                    className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold"
                  >
                    Font: {fontStyle.toUpperCase()}
                  </button>
                </div>

                {/* Color swatches */}
                <div className="flex items-center gap-2 flex-wrap">
                  {BG_PALETTE.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setBgColor(c)}
                      style={{ backgroundColor: c }}
                      className={`w-7 h-7 rounded-full border-2 transition-transform ${
                        bgColor === c ? 'border-slate-900 dark:border-white scale-110' : 'border-transparent'
                      }`}
                    />
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="p-4 rounded-2xl border-2 border-dashed border-emerald-300 dark:border-emerald-800 text-center space-y-3">
                  {mediaPreviewUrl && mediaFile ? (
                    isVideoMediaFile(mediaFile) ? (
                      <div className="space-y-2">
                        {convertedPreviewMeta && (
                          <div className="flex items-center justify-center gap-1.5 text-[11px] text-emerald-700 dark:text-emerald-300 font-medium">
                            <Video className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate max-w-[260px]">
                              {convertedPreviewMeta.title || `Converted from ${convertedPreviewMeta.platform}`}
                            </span>
                            <span className="text-slate-500 shrink-0">
                              · {formatVideoBytes(convertedPreviewMeta.sizeBytes)}
                            </span>
                          </div>
                        )}
                        <video
                          key={mediaPreviewUrl}
                          src={mediaPreviewUrl}
                          poster={convertedPreviewMeta?.thumbnailUrl || undefined}
                          controls
                          playsInline
                          preload="metadata"
                          className="max-h-48 mx-auto rounded-xl"
                        />
                      </div>
                    ) : (
                      <img
                        src={mediaPreviewUrl}
                        alt="Preview"
                        className="max-h-48 mx-auto rounded-xl object-contain"
                      />
                    )
                  ) : (
                    <div className="space-y-1">
                      <Camera className="w-7 h-7 mx-auto text-emerald-600" />
                      <p className="text-xs font-medium">Choose a photo or video{statusLimitText ? ` (${statusLimitText})` : ''}</p>
                    </div>
                  )}
                  <div className="flex items-center justify-center gap-2">
                    <label className="px-3 py-1.5 rounded-xl border border-emerald-300 dark:border-emerald-800 text-xs font-medium cursor-pointer hover:bg-emerald-50 dark:hover:bg-slate-900/50">
                      Gallery
                      <input
                        type="file"
                        accept="image/*,video/*"
                        className="hidden"
                        onChange={(e) => {
                          pickStatusFile(e.target.files?.[0] || null, true);
                          e.target.value = '';
                        }}
                      />
                    </label>
                    <label className="px-3 py-1.5 rounded-xl border border-emerald-300 dark:border-emerald-800 text-xs font-medium cursor-pointer hover:bg-emerald-50 dark:hover:bg-slate-900/50">
                      Camera photo
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        className="hidden"
                        onChange={(e) => {
                          pickStatusFile(e.target.files?.[0] || null, true);
                          e.target.value = '';
                        }}
                      />
                    </label>
                    <label className="px-3 py-1.5 rounded-xl border border-emerald-300 dark:border-emerald-800 text-xs font-medium cursor-pointer hover:bg-emerald-50 dark:hover:bg-slate-900/50">
                      Record video
                      <input
                        type="file"
                        accept="video/*"
                        capture="environment"
                        className="hidden"
                        onChange={(e) => {
                          pickStatusFile(e.target.files?.[0] || null, true);
                          e.target.value = '';
                        }}
                      />
                    </label>
                  </div>
                </div>

                <div className="space-y-2">
                  <input
                    type="text"
                    maxLength={300}
                    value={caption}
                    onChange={(e) => setCaption(e.target.value)}
                    placeholder="Add a caption..."
                    className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
                  />
                  <div className="flex items-center gap-1 flex-wrap">
                    <Smile className="w-3.5 h-3.5 text-slate-400 mr-1" />
                    {QUICK_EMOJIS.map((emo) => (
                      <button
                        key={emo}
                        type="button"
                        onClick={() => setCaption((prev) => `${prev}${emo}`.slice(0, 300))}
                        className="w-7 h-7 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-sm"
                      >
                        {emo}
                      </button>
                    ))}
                  </div>
                </div>

                {publishing && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-slate-500">
                      <span>{publishPhase === 'saving' ? 'Saving status...' : `Uploading status media... ${uploadPercent}%`}</span>
                      <button
                        type="button"
                        onClick={() => uploadHandleRef.current?.cancel()}
                        disabled={publishPhase === 'saving'}
                        className="text-rose-600 font-semibold hover:underline disabled:opacity-40"
                      >
                        Cancel
                      </button>
                    </div>
                    <div className="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-emerald-600 transition-all"
                        style={{ width: `${uploadPercent}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowPrivacyModal(true)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-between text-xs hover:bg-slate-50 dark:hover:bg-slate-900"
            >
              <span className="flex items-center gap-1.5 text-slate-500">
                <Shield className="w-3.5 h-3.5 text-emerald-600" />
                Status Privacy:
              </span>
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                {privacyLabel}
              </span>
            </button>

            <button
              type="submit"
              disabled={publishing}
              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold"
            >
              {publishing ? 'Publishing Status...' : 'Publish Status'}
            </button>
          </form>
        </div>
      )}

      {/* Status Privacy Modal */}
      {showPrivacyModal && (
        <div className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4">
          <div className="max-w-md w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 space-y-4 max-h-[88vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="font-display font-bold text-base">{t(language, 'statusPrivacy')}</h3>
              <button
                type="button"
                onClick={() => setShowPrivacyModal(false)}
                className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-500">Who can see my 24-hour status updates</p>
            {privacyError && (
              <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
                {privacyError}
              </div>
            )}

            <div className="space-y-2 text-xs">
              {(
                [
                  { id: 'contacts', label: t(language, 'myContacts'), desc: 'Share with all your saved contacts' },
                  { id: 'except', label: t(language, 'contactsExcept'), desc: 'Hide status from selected contacts' },
                  { id: 'only', label: t(language, 'onlyShareWith'), desc: 'Share exclusively with selected contacts' },
                  { id: 'everyone', label: t(language, 'everyone'), desc: 'Visible to everyone on WAQAS CHAT' },
                ] as const
              ).map((opt) => (
                <label
                  key={opt.id}
                  className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer ${
                    privacyMode === opt.id
                      ? 'border-emerald-500 bg-emerald-50/50 dark:bg-emerald-950/30'
                      : 'border-slate-200 dark:border-slate-800'
                  }`}
                >
                  <input
                    type="radio"
                    name="statusPrivacyMode"
                    checked={privacyMode === opt.id}
                    onChange={() => setPrivacyMode(opt.id)}
                    className="mt-0.5"
                  />
                  <div>
                    <p className="font-semibold">{opt.label}</p>
                    <p className="text-[11px] text-slate-500">{opt.desc}</p>
                  </div>
                </label>
              ))}
            </div>

            {(privacyMode === 'except' || privacyMode === 'only') && (
              <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <p className="text-xs font-semibold flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5 text-emerald-600" />
                  {privacyMode === 'except'
                    ? 'Select contacts to exclude:'
                    : 'Select contacts to share with:'}
                </p>
                {privacySelectablePeers.length === 0 ? (
                  <p className="text-[11px] text-slate-400">
                    Add contacts or start a chat first to customize per-friend status sharing.
                  </p>
                ) : (
                  <div className="max-h-44 overflow-y-auto space-y-1 pr-1">
                    {privacySelectablePeers.map((c) => {
                      const targetList = privacyMode === 'except' ? excludedUids : includedUids;
                      const setter = privacyMode === 'except' ? setExcludedUids : setIncludedUids;
                      const checked = targetList.includes(c.uid);
                      return (
                        <label
                          key={c.uid}
                          className="flex items-center justify-between p-2 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-900 cursor-pointer text-xs"
                        >
                          <span>{c.name}</span>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleSelectionUid(c.uid, targetList, setter)}
                          />
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={savingPrivacy}
              onClick={handleSavePrivacy}
              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
            >
              {savingPrivacy ? 'Saving...' : 'Done'}
            </button>
          </div>
        </div>
      )}

      {/* Fullscreen WhatsApp Status Story Viewer */}
      {activeStatus && (
        <div className="fixed inset-0 z-50 bg-black text-white flex flex-col justify-between p-4 sm:p-6">
          {/* Segmented top progress bars + header */}
          <div className="space-y-3 max-w-2xl w-full mx-auto">
            <div className="flex items-center gap-1.5">
              {viewerStack.map((st, idx) => (
                <div key={st.id} className="flex-1 h-1 rounded-full bg-white/25 overflow-hidden">
                  <div
                    className="h-full bg-white transition-[width] duration-75"
                    style={{
                      width:
                        idx < viewerIndex
                          ? '100%'
                          : idx === viewerIndex
                            ? `${viewerProgress}%`
                            : '0%',
                    }}
                  />
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-full bg-emerald-800 overflow-hidden flex items-center justify-center font-bold text-xs shrink-0">
                  {activeStatus.authorPhoto ? (
                    <img
                      src={activeStatus.authorPhoto}
                      alt={activeStatus.authorName}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    activeStatus.authorName.slice(0, 1).toUpperCase()
                  )}
                </div>
                <div className="min-w-0">
                  <p className="font-semibold text-sm truncate">{activeStatus.authorName}</p>
                  <p className="text-[11px] text-slate-300">
                    {formatStatusTime(activeStatus.createdAt, activeStatus.expiresAtMs)}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1">
                {activeStatus.type === 'video' && (
                  <button
                    type="button"
                    onClick={() => setVideoMuted((m) => !m)}
                    className="p-2 rounded-full hover:bg-white/10"
                    title={videoMuted ? 'Unmute' : 'Mute'}
                  >
                    {videoMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setViewerPaused((p) => {
                      const next = !p;
                      if (videoViewerRef.current) {
                        if (next) videoViewerRef.current.pause();
                        else videoViewerRef.current.play().catch(() => {});
                      }
                      return next;
                    });
                  }}
                  className="p-2 rounded-full hover:bg-white/10"
                  title={viewerPaused ? 'Play' : 'Pause'}
                >
                  {viewerPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
                </button>
                {activeStatus.uid === myProfile.uid && (
                  <button
                    type="button"
                    onClick={() => handleDeleteCurrentStatus(activeStatus.id)}
                    className="p-2 rounded-full hover:bg-rose-500/20 text-rose-400"
                    title="Delete status"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setViewerStack([])}
                  className="p-2 rounded-full hover:bg-white/10"
                  title="Close"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>
          </div>

          {/* Center Media / Text Canvas with Prev & Next Controls */}
          <div className="relative flex-1 my-3 max-w-2xl w-full mx-auto flex items-center justify-center overflow-hidden rounded-2xl">
            <div
              onMouseDown={(e) => {
                if ((e.target as HTMLElement)?.closest('video, iframe, button, input')) return;
                setViewerPaused(true);
              }}
              onMouseUp={() => setViewerPaused(false)}
              onTouchStart={(e) => {
                if ((e.target as HTMLElement)?.closest('video, iframe, button, input')) return;
                setViewerPaused(true);
              }}
              onTouchEnd={() => setViewerPaused(false)}
              className="relative w-full h-full flex items-center justify-center p-4 sm:p-6 rounded-2xl"
              style={{
                backgroundColor: activeStatus.type === 'text' && !activeYouTubeId ? activeStatus.bgColor : '#090D10',
              }}
            >
              {activeStatus.type === 'text' && activeYouTubeId ? (
                <div className="w-full h-full flex flex-col items-center justify-center gap-3">
                  <div
                    className={`w-full overflow-hidden rounded-2xl bg-black shadow-2xl ${
                      /\/shorts\//i.test(activeStatus.text)
                        ? 'aspect-[9/16] max-h-[65vh] max-w-[360px]'
                        : 'aspect-video max-w-xl'
                    }`}
                  >
                    <iframe
                      key={activeStatus.id}
                      src={getYouTubeEmbedUrl(activeYouTubeId)}
                      title="YouTube status video"
                      className="w-full h-full border-0"
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                      referrerPolicy="strict-origin-when-cross-origin"
                      allowFullScreen
                    />
                  </div>
                  {activeStatus.text.replace(/https?:\/\/\S+/gi, '').trim() && (
                    <p className="text-sm sm:text-base text-white/95 text-center max-w-md px-3">
                      {activeStatus.text.replace(/https?:\/\/\S+/gi, '').trim()}
                    </p>
                  )}
                </div>
              ) : activeStatus.type === 'text' ? (
                <p
                  className={`text-2xl sm:text-3xl text-center max-w-xl whitespace-pre-wrap leading-relaxed ${
                    activeStatus.fontStyle === 'serif'
                      ? 'font-serif'
                      : activeStatus.fontStyle === 'mono'
                        ? 'font-mono font-semibold'
                        : 'font-sans font-semibold'
                  }`}
                >
                  {activeStatus.text}
                </p>
              ) : null}
              {activeStatus.type === 'image' && activeStatus.mediaUrl && !mediaError && (
                <img
                  key={`${activeStatus.id}_${mediaRetryNonce}`}
                  src={activeStatus.mediaUrl}
                  alt={activeStatus.caption || 'Status photo'}
                  referrerPolicy="no-referrer"
                  onLoad={() => {
                    setMediaLoading(false);
                    setMediaError(false);
                  }}
                  onError={() => {
                    setMediaLoading(false);
                    setMediaError(true);
                  }}
                  className="max-h-full max-w-full object-contain rounded-xl"
                />
              )}
              {activeStatus.type === 'video' && activeStatus.mediaUrl && !mediaError && (
                <video
                  key={`${activeStatus.id}_${mediaRetryNonce}`}
                  ref={videoViewerRef}
                  src={videoSrcOverride && videoSrcOverride.id === activeStatus.id ? videoSrcOverride.url : activeStatus.mediaUrl}
                  poster={statusVideoPoster(activeStatus.mediaUrl) || undefined}
                  controls
                  autoPlay
                  muted={videoMuted}
                  playsInline
                  preload="auto"
                  onLoadedData={(e) => {
                    setMediaLoading(false);
                    setMediaError(false);
                    const vid = e.currentTarget;
                    vid.play().catch(() => {
                      // Mobile browsers often block unmuted autoplay; retry muted cleanly
                      if (!vid.muted) {
                        setVideoMuted(true);
                        vid.muted = true;
                        vid.play().catch(() => {});
                      }
                    });
                  }}
                  onCanPlay={() => {
                    setMediaLoading(false);
                    setMediaError(false);
                  }}
                  onError={() => {
                    const fb = statusVideoFallbackUrl(activeStatus.mediaUrl);
                    if (fb && !(videoSrcOverride && videoSrcOverride.id === activeStatus.id)) {
                      setVideoSrcOverride({ id: activeStatus.id, url: fb });
                      return;
                    }
                    setMediaLoading(false);
                    setMediaError(true);
                  }}
                  onTimeUpdate={(e) => {
                    const vid = e.currentTarget;
                    if (vid.duration > 0) {
                      setViewerProgress((vid.currentTime / vid.duration) * 100);
                    }
                  }}
                  onEnded={handleNextStory}
                  className="max-h-full max-w-full rounded-xl"
                />
              )}
              {mediaLoading && !mediaError && activeStatus.type !== 'text' && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/35 pointer-events-none">
                  <Loader2 className="w-7 h-7 animate-spin text-emerald-400" />
                  <span className="text-xs text-slate-200">Loading {activeStatus.type}...</span>
                </div>
              )}
              {mediaError && activeStatus.type !== 'text' && (
                <div className="flex flex-col items-center justify-center gap-3 text-center max-w-xs">
                  <AlertCircle className="w-9 h-9 text-rose-400" />
                  <p className="text-xs text-slate-200">
                    Unable to load this {activeStatus.type} status right now. Check your internet connection and retry.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setMediaError(false);
                      setMediaLoading(true);
                      setMediaRetryNonce((n) => n + 1);
                    }}
                    className="px-4 py-1.5 rounded-full bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white"
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>

            {viewerIndex > 0 && (
              <button
                type="button"
                onClick={handlePrevStory}
                className="absolute left-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/50 hover:bg-black/75 text-white"
                aria-label="Previous status"
              >
                <ChevronLeft className="w-5 h-5" />
              </button>
            )}
            <button
              type="button"
              onClick={handleNextStory}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-full bg-black/50 hover:bg-black/75 text-white"
              aria-label="Next status"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </div>

          {/* Bottom Caption + Viewers Drawer or Private Reply Input */}
          <div className="max-w-2xl w-full mx-auto space-y-2.5">
            {activeStatus.caption && (
              <p className="text-center text-sm bg-black/50 px-4 py-2 rounded-xl">
                {activeStatus.caption}
              </p>
            )}

            {activeStatus.uid === myProfile.uid ? (
              <div className="text-center">
                <button
                  type="button"
                  onClick={() => setShowViewersSheet((s) => !s)}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white/15 hover:bg-white/25 text-xs font-medium"
                >
                  <Eye className="w-4 h-4 text-emerald-400" />
                  <span>{viewersList.length} {viewersList.length === 1 ? 'view' : 'views'}</span>
                </button>
                {showViewersSheet && (
                  <div className="mt-2 p-3 rounded-2xl bg-slate-900/95 border border-white/15 text-left max-h-40 overflow-y-auto space-y-1.5">
                    {viewersList.length === 0 ? (
                      <p className="text-xs text-slate-400 text-center">No views yet.</p>
                    ) : (
                      viewersList.map((v) => (
                        <div key={v.viewerUid} className="flex items-center justify-between text-xs">
                          <span className="font-medium">{v.viewerName}</span>
                          <span className="text-[11px] text-slate-400">
                            {formatStatusTime(v.viewedAt, Date.now() + 86400000)}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-1.5">
                {replyNotice && (
                  <div className="flex items-center justify-center gap-2 text-xs text-emerald-300">
                    <span>{replyNotice}</span>
                    {lastReplyConvId && onOpenChatConv && (
                      <button
                        type="button"
                        onClick={() => {
                          setViewerStack([]);
                          onOpenChatConv(lastReplyConvId);
                        }}
                        className="underline font-semibold"
                      >
                        Open Chat
                      </button>
                    )}
                  </div>
                )}
                <form onSubmit={handlePrivateReply} className="flex items-center gap-2">
                  <input
                    type="text"
                    maxLength={1000}
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    placeholder={t(language, 'replyToStatus')}
                    className="flex-1 px-4 py-2.5 rounded-full bg-white/15 border border-white/20 text-sm text-white placeholder-white/60 focus:outline-none focus:ring-2 focus:ring-emerald-400"
                  />
                  <button
                    type="submit"
                    disabled={sendingReply || !replyText.trim()}
                    className="p-2.5 rounded-full bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white"
                    aria-label="Send private reply"
                  >
                    <Send className="w-4 h-4" />
                  </button>
                </form>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
