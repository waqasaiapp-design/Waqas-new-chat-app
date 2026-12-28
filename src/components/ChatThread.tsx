import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  ArrowLeft,
  Ban,
  Bell,
  BellOff,
  Camera,
  Check,
  CheckCheck,
  ChevronDown,
  Clock,
  Copy,
  Download,
  Edit3,
  FileText,
  Film,
  Forward,
  Image as ImageIcon,
  Info,
  Lock,
  MessageCircle,
  Mic,
  MoreVertical,
  Palette,
  Paperclip,
  Pause,
  Phone,
  Pin,
  Play,
  Reply,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smile,
  Square,
  Trash2,
  Video,
  WifiOff,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import {
  clearAllMessagesForMe,
  consumeViewOnceMessage,
  deleteMessageForEveryone,
  deleteMessageForMe,
  deleteMyRecentMessagesForEveryone,
  editChatMessage,
  fetchAllowedContactViewerMap,
  getConversationDetails,
  markInboxRead,
  markMessageRead,
  sendChatMessage,
  submitAbuseReport,
  subscribeConversationMembers,
  subscribeConversationMessages,
  subscribeDidPeerBlockMe,
  subscribeUserProfile,
  toggleMessageReaction,
  updateInboxFlags,
} from '../lib/chatService';
import {
  buildDoodleDataUri,
  CHAT_WALLPAPERS,
  getSavedChatWallpaperId,
  WALLPAPER_EVENT,
} from '../lib/chatWallpaper';
import { decryptDirectMessage, encryptDirectMessage } from '../lib/crypto';
import {
  formatAppError,
  isConnectivityOrOfflineError,
  testConnection,
  withTimeout,
} from '../lib/firebase';
import { downloadMediaWithProgress, uploadMediaFile, UploadTaskHandle } from '../lib/mediaUpload';
import {
  enqueueOfflineOperation,
  listPendingOutboxOperations,
  loadCachedMessages,
  OfflineOutboxOperation,
  removeOutboxOperation,
  saveCachedMessages,
  subscribeOutboxChanges,
} from '../lib/offlineStore';
import { flushOfflineOutbox } from '../lib/offlineSync';
import { presenceService } from '../lib/presenceService';
import { canSeeUserProfilePhoto, resolveVisiblePresence } from '../lib/presenceUtils';
import { dispatchServerPush } from '../lib/pushService';
import {
  buildVideoNoteFilename,
  isVideoNoteMessage,
  normalizeVideoMime,
} from '../lib/videoNoteUtils';
import { wsClient } from '../lib/wsClient';
import { VideoNoteBubble } from './VideoNoteBubble';
import { VideoNoteRecorder } from './VideoNoteRecorder';
import {
  ChatMessage,
  Conversation,
  ConversationMember,
  InboxEntry,
  Language,
  MessageType,
  ThemeMode,
  UserProfile,
} from '../types/chat';
import { CameraCaptureModal } from './CameraCaptureModal';
import { useSyncStatus } from './PWAControls';
import { WallpaperPickerModal } from './WallpaperPickerModal';
import {
  ShareableWhatsAppPayload,
  WhatsAppShareModal,
} from './WhatsAppShareModal';

interface ChatThreadProps {
  myProfile: UserProfile;
  inboxEntry: InboxEntry;
  peerProfile: UserProfile | null;
  isBlocked: boolean;
  language: Language;
  theme?: ThemeMode;
  allInboxEntries: InboxEntry[];
  onBack: () => void;
  onStartCall: (peer: UserProfile, type: 'voice' | 'video') => void;
  onOpenInfo: (conv: Conversation, members: ConversationMember[]) => void;
  onToggleBlockPeer?: (peer: UserProfile) => void;
  onToggleLockChat?: (entry: InboxEntry) => void;
  onOpenInVideoPlayer?: (params: { url: string; fileName: string }) => void;
}

interface PendingOutgoingMessage {
  tempId: string;
  convId: string;
  text: string;
  replyToId?: string;
  replyPreview?: string;
  createdAtMs: number;
  status: 'sending' | 'queued' | 'failed';
  errorText?: string;
}

const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const EMOJI_PALETTE = [
  '😀', '😂', '🥹', '😍', '🥰', '😎', '🤔', '😅',
  '👍', '❤️', '🔥', '🎉', '🙏', '👏', '💯', '✨',
  '😢', '😮', '😡', '🤝', '💪', '🌟', '☕', '🌙',
  '✅', '📞', '💬', '🎧', '📷', '🎥', '📄', '🚀',
];

function getTimestampMs(ts: unknown): number | null {
  if (!ts) return null;
  if (typeof ts === 'number') return ts;
  if (typeof (ts as { toMillis?: () => number }).toMillis === 'function') {
    return (ts as { toMillis: () => number }).toMillis();
  }
  if (typeof (ts as { toDate?: () => Date }).toDate === 'function') {
    return (ts as { toDate: () => Date }).toDate().getTime();
  }
  const d = new Date(ts as string);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function formatMsgTime(ts: unknown): string {
  const ms = getTimestampMs(ts);
  if (ms === null) {
    return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function getDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDateLabel(ms: number, language: Language): string {
  const d = new Date(ms);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 24 * 60 * 60 * 1000;
  const targetStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

  if (targetStart === todayStart) return t(language, 'today');
  if (targetStart === yesterdayStart) return t(language, 'yesterday');

  return d.toLocaleDateString(language === 'ur' ? 'ur-PK' : 'en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

function formatBytes(bytes?: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(sec?: number): string {
  const total = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export const ChatThread: React.FC<ChatThreadProps> = ({
  myProfile,
  inboxEntry,
  peerProfile,
  isBlocked,
  language,
  theme = 'light',
  allInboxEntries,
  onBack,
  onStartCall,
  onOpenInfo,
  onToggleBlockPeer,
  onToggleLockChat,
  onOpenInVideoPlayer,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pendingMessages, setPendingMessages] = useState<PendingOutgoingMessage[]>([]);
  const [decryptedTexts, setDecryptedTexts] = useState<Record<string, string>>({});
  const [members, setMembers] = useState<ConversationMember[]>([]);
  const [convMeta, setConvMeta] = useState<Conversation | null>(null);
  const [msgLimit, setMsgLimit] = useState(50);

  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [editingMsg, setEditingMsg] = useState<ChatMessage | null>(null);
  const [forwardingMsg, setForwardingMsg] = useState<ChatMessage | null>(null);
  const [whatsAppSharePayload, setWhatsAppSharePayload] =
    useState<ShareableWhatsAppPayload | null>(null);
  const [deleteTargetMsg, setDeleteTargetMsg] = useState<ChatMessage | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [showClearAllModal, setShowClearAllModal] = useState(false);
  const [clearAllBusy, setClearAllBusy] = useState(false);
  const [clearAllError, setClearAllError] = useState('');
  const [alsoDeleteRecent, setAlsoDeleteRecent] = useState(false);
  const [optimisticClearedMap, setOptimisticClearedMap] = useState<Record<string, number>>({});
  const [fallbackPeerProfile, setFallbackPeerProfile] = useState<UserProfile | null>(null);
  const [peerAvatarErr, setPeerAvatarErr] = useState(false);
  const [viewOnceArmed, setViewOnceArmed] = useState(false);
  const [viewOnceLoadingId, setViewOnceLoadingId] = useState<string | null>(null);
  const [viewOnceViewer, setViewOnceViewer] = useState<{
    msgId: string;
    type: 'image' | 'video' | 'voice' | 'audio';
    blobUrl: string;
    senderName: string;
    mediaName?: string;
    audioDuration?: number;
  } | null>(null);
  const [isBlockedByPeer, setIsBlockedByPeer] = useState(false);

  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [showCameraModal, setShowCameraModal] = useState(false);
  const [showWallpaperModal, setShowWallpaperModal] = useState(false);
  const [showEncryptionModal, setShowEncryptionModal] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [typingPeerName, setTypingPeerName] = useState<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [activeActionMsgId, setActiveActionMsgId] = useState<string | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [peerAllowsContactView, setPeerAllowsContactView] = useState(false);
  const [statusNotice, setStatusNotice] = useState('');
  const [convServerSynced, setConvServerSynced] = useState(false);
  const [brokenImageIds, setBrokenImageIds] = useState<Record<string, boolean>>({});
  const [brokenVideoIds, setBrokenVideoIds] = useState<Record<string, boolean>>({});
  const [mediaRetryNonce, setMediaRetryNonce] = useState<Record<string, number>>({});
  const [, setPresenceTick] = useState(0);
  const syncStatus = useSyncStatus();

  // Wallpaper state synced with Settings & per-chat selection
  const [wallpaperId, setWallpaperId] = useState<string>(() =>
    getSavedChatWallpaperId(myProfile.uid, inboxEntry.convId)
  );

  // Upload state
  const [uploadState, setUploadState] = useState<{
    file: File;
    progress: number;
    bytesTransferred?: number;
    error: string;
    handle: UploadTaskHandle;
  } | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<Record<string, number>>({});

  // Voice recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [recordedPreview, setRecordedPreview] = useState<{
    blob: Blob;
    url: string;
    duration: number;
  } | null>(null);
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const [voiceSpeed, setVoiceSpeed] = useState<number>(1);
  const [voiceProgress, setVoiceProgress] = useState<Record<string, number>>({});
  const [showVideoNoteRecorder, setShowVideoNoteRecorder] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const recordSecondsRef = useRef<number>(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const lastTypingEmitRef = useRef<number>(0);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const attachContainerRef = useRef<HTMLDivElement | null>(null);

  const convId = inboxEntry.convId;

  // Sync wallpaper on conv change or wallpaper update event
  useEffect(() => {
    setWallpaperId(getSavedChatWallpaperId(myProfile.uid, convId));
    const onChange = () => {
      setWallpaperId(getSavedChatWallpaperId(myProfile.uid, convId));
    };
    window.addEventListener(WALLPAPER_EVENT, onChange);
    return () => window.removeEventListener(WALLPAPER_EVENT, onChange);
  }, [myProfile.uid, convId]);

  useEffect(() => {
    let active = true;
    setMessages([]);
    setConvServerSynced(false);
    setDecryptedTexts({});
    setReplyTo(null);
    setEditingMsg(null);
    setSearchQuery('');
    setShowSearch(false);
    setShowEmojiPicker(false);
    setShowAttachMenu(false);
    setShowMenu(false);
    setActiveActionMsgId(null);
    setMsgLimit(50);

    // 1. Hydrate cached messages & persisted offline queued messages immediately from IndexedDB
    loadCachedMessages(convId).then((cached) => {
      if (active && cached.length > 0) {
        setMessages((prev) => (prev.length > 0 ? prev : cached));
      }
    });

    const syncQueuedIntoPending = () => {
      listPendingOutboxOperations(myProfile.uid).then((ops) => {
        if (!active) return;
        const queuedForConv: PendingOutgoingMessage[] = ops
          .filter(
            (op): op is Extract<OfflineOutboxOperation, { kind: 'send_message' }> =>
              op.kind === 'send_message' && op.payload.convId === convId
          )
          .map((op) => ({
            tempId: op.payload.messageId,
            convId,
            text:
              op.payload.localPreviewText ||
              op.payload.text ||
              op.payload.replyPreview ||
              '[Encrypted queued message]',
            replyToId: op.payload.replyToId,
            replyPreview: op.payload.replyPreview,
            createdAtMs: op.createdAtMs,
            status: 'queued' as const,
            errorText: op.lastError,
          }));
        setPendingMessages((prev) => {
          const activeInMemory = prev.filter(
            (p) => p.convId === convId && p.status !== 'queued'
          );
          const merged = [...activeInMemory];
          queuedForConv.forEach((q) => {
            if (!merged.some((m) => m.tempId === q.tempId)) {
              merged.push(q);
            }
          });
          return merged.sort((a, b) => a.createdAtMs - b.createdAtMs);
        });
      });
    };
    syncQueuedIntoPending();
    const unsubOutbox = subscribeOutboxChanges(syncQueuedIntoPending);

    // 2. Background online fetch & Firestore persistent cache subscription
    if (navigator.onLine) {
      getConversationDetails(convId).then(setConvMeta).catch(() => {});
      markInboxRead(myProfile.uid, convId).catch(() => {});
    } else if (inboxEntry.unreadCount > 0) {
      enqueueOfflineOperation({
        opId: `mark_read:${myProfile.uid}:${convId}`,
        uid: myProfile.uid,
        kind: 'mark_read',
        createdAtMs: Date.now(),
        attempts: 0,
        payload: { convId },
      }).catch(() => {});
    }

    const unsubMsgs = subscribeConversationMessages(convId, msgLimit, (freshMsgs, meta) => {
      if (!active) return;
      setMessages(freshMsgs);
      if (meta && !meta.fromCache) {
        setConvServerSynced(true);
      }
      saveCachedMessages(
        convId,
        freshMsgs.map(({ pendingSync: _pending, ...rest }) => rest)
      ).catch(() => {});
    });
    const unsubMembers = subscribeConversationMembers(convId, setMembers);
    return () => {
      active = false;
      unsubOutbox();
      unsubMsgs();
      unsubMembers();
    };
  }, [convId, myProfile.uid, msgLimit]);

  // Close popovers on outside click
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (showMenu && menuContainerRef.current && !menuContainerRef.current.contains(target)) {
        setShowMenu(false);
      }
      if (showAttachMenu && attachContainerRef.current && !attachContainerRef.current.contains(target)) {
        setShowAttachMenu(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [showMenu, showAttachMenu]);

  // Auto-resize composer textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [draft]);

  // Keep latest message visible when Android soft keyboard opens
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onResize = () => {
      bottomRef.current?.scrollIntoView({ behavior: 'auto' });
    };
    vv.addEventListener('resize', onResize);
    return () => vv.removeEventListener('resize', onResize);
  }, []);

  // Decrypt E2EE 1-to-1 messages & mark delivery/read receipts in real time
  useEffect(() => {
    let active = true;
    const run = async () => {
      const updates: Record<string, string> = {};
      for (const m of messages) {
        if (m.senderId !== myProfile.uid) {
          markMessageRead(
            convId,
            m.id,
            m.deliveredByIds || [],
            m.readByIds || [],
            myProfile.uid,
            myProfile.privacyReadReceipts
          );
        }
        if (m.isEncrypted && m.ciphertext && m.iv && !m.deletedForEveryone) {
          const otherPubKey =
            m.senderId === myProfile.uid
              ? peerProfile?.publicKeyJwk || ''
              : m.senderPublicKeyJwk || peerProfile?.publicKeyJwk || '';
          if (otherPubKey) {
            const plain = await decryptDirectMessage(
              myProfile.uid,
              otherPubKey,
              m.ciphertext,
              m.iv
            );
            if (plain !== null) {
              updates[m.id] = plain;
            }
          }
        }
      }
      if (active && Object.keys(updates).length > 0) {
        setDecryptedTexts((prev) => ({ ...prev, ...updates }));
      }
    };
    run();
    return () => {
      active = false;
    };
  }, [messages, convId, myProfile.uid, myProfile.privacyReadReceipts, peerProfile?.publicKeyJwk]);

  // Mark inbox read whenever new incoming messages arrive while thread is open
  useEffect(() => {
    if (inboxEntry.unreadCount > 0 && (typeof navigator === 'undefined' || navigator.onLine)) {
      markInboxRead(myProfile.uid, convId).catch(() => {});
    }
  }, [messages.length, inboxEntry.unreadCount, myProfile.uid, convId]);

  // Auto-scroll on new messages or pending sends
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, pendingMessages.length]);

  // Subscribe to real-time presence changes & refresh relative timestamps every 30s
  useEffect(() => {
    const unsubPresence = presenceService.subscribe(() => {
      setPresenceTick((n) => n + 1);
    });
    const timer = window.setInterval(() => {
      setPresenceTick((n) => n + 1);
    }, 30000);
    return () => {
      unsubPresence();
      window.clearInterval(timer);
    };
  }, []);

  // Ensure direct peer profile is always subscribed live even for older chats
  useEffect(() => {
    setFallbackPeerProfile(null);
    if (inboxEntry.type !== 'direct' || !inboxEntry.peerUid || peerProfile) {
      return;
    }
    return subscribeUserProfile(inboxEntry.peerUid, (prof) => {
      setFallbackPeerProfile(prof);
    });
  }, [inboxEntry.type, inboxEntry.peerUid, Boolean(peerProfile)]);

  const effectivePeerProfile = peerProfile || fallbackPeerProfile;

  useEffect(() => {
    setPeerAvatarErr(false);
  }, [effectivePeerProfile?.photoUrl, inboxEntry.photoUrl, convId]);

  // Check if direct peer allows contacts-scoped visibility for us
  useEffect(() => {
    if (inboxEntry.type !== 'direct' || !effectivePeerProfile?.uid) {
      setPeerAllowsContactView(false);
      return;
    }
    let active = true;
    fetchAllowedContactViewerMap(myProfile.uid, [effectivePeerProfile.uid]).then((map) => {
      if (active) setPeerAllowsContactView(Boolean(map[effectivePeerProfile.uid]));
    });
    return () => {
      active = false;
    };
  }, [
    inboxEntry.type,
    myProfile.uid,
    effectivePeerProfile?.uid,
    effectivePeerProfile?.privacyOnline,
    effectivePeerProfile?.privacyLastSeen,
    effectivePeerProfile?.privacyProfilePhoto,
  ]);

  // Subscribe to mutual block state in direct conversations
  useEffect(() => {
    if (inboxEntry.type !== 'direct' || !effectivePeerProfile?.uid) {
      setIsBlockedByPeer(false);
      return;
    }
    return subscribeDidPeerBlockMe(effectivePeerProfile.uid, myProfile.uid, setIsBlockedByPeer);
  }, [inboxEntry.type, effectivePeerProfile?.uid, myProfile.uid]);

  // Listen for WebSocket typing events
  useEffect(() => {
    let timer: number | null = null;
    const unsub = wsClient.subscribe((evt) => {
      if (evt.type === 'typing' && evt.convId === convId && evt.senderId !== myProfile.uid) {
        if (evt.isTyping) {
          setTypingPeerName(String(evt.senderName || 'Someone'));
          if (timer) window.clearTimeout(timer);
          timer = window.setTimeout(() => setTypingPeerName(null), 3200);
        } else {
          setTypingPeerName(null);
        }
      }
    });
    return () => {
      unsub();
      if (timer) window.clearTimeout(timer);
    };
  }, [convId, myProfile.uid]);

  const memberUids = useMemo(() => {
    if (members.length > 0) return members.map((m) => m.uid);
    return peerProfile ? [myProfile.uid, peerProfile.uid] : [myProfile.uid];
  }, [members, myProfile.uid, peerProfile]);

  const myMemberRecord = useMemo(
    () => members.find((m) => m.uid === myProfile.uid),
    [members, myProfile.uid]
  );

  const effectiveBlocked = isBlocked || isBlockedByPeer;

  const canPost = useMemo(() => {
    if (effectiveBlocked) return false;
    if (convMeta?.onlyAdminsPost && myMemberRecord?.role !== 'admin') return false;
    return true;
  }, [effectiveBlocked, convMeta?.onlyAdminsPost, myMemberRecord?.role]);

  const getDisplayText = useCallback(
    (m: ChatMessage): string => {
      if (m.deletedForEveryone) {
        return m.senderId === myProfile.uid
          ? t(language, 'youDeletedMessage')
          : t(language, 'deletedMessage');
      }
      if (m.isEncrypted) {
        return (
          decryptedTexts[m.id] ||
          m.text ||
          'Encrypted message (key unavailable on this device)'
        );
      }
      return m.text;
    },
    [decryptedTexts, language, myProfile.uid]
  );

  const effectiveClearedBeforeMs = Math.max(
    inboxEntry.clearedBeforeMs || 0,
    optimisticClearedMap[convId] || 0
  );

  const visibleMessages = useMemo(() => {
    const seenIds = new Set<string>();
    const filtered = messages.filter((m) => {
      if (!m.id || seenIds.has(m.id)) return false;
      seenIds.add(m.id);
      if ((m.deletedForIds || []).includes(myProfile.uid)) return false;
      if (effectiveClearedBeforeMs > 0) {
        const ms = getTimestampMs(m.createdAt);
        if (ms !== null && ms < effectiveClearedBeforeMs) return false;
      }
      return true;
    });
    if (!searchQuery.trim()) return filtered;
    const q = searchQuery.toLowerCase();
    return filtered.filter((m) => getDisplayText(m).toLowerCase().includes(q));
  }, [messages, myProfile.uid, effectiveClearedBeforeMs, searchQuery, getDisplayText]);

  const activeWallpaper = useMemo(
    () => CHAT_WALLPAPERS.find((w) => w.id === wallpaperId) || CHAT_WALLPAPERS[0],
    [wallpaperId]
  );

  const isDark = theme === 'dark' || document.documentElement.classList.contains('dark');
  const wallpaperBg = isDark ? activeWallpaper.darkBg : activeWallpaper.lightBg;
  const wallpaperPattern = activeWallpaper.hasDoodle
    ? buildDoodleDataUri(
        isDark ? activeWallpaper.doodleStrokeDark : activeWallpaper.doodleStrokeLight,
        isDark ? 0.34 : 0.42
      )
    : 'none';

  // Genuine E2EE verification flag (never falsely claims E2EE if keys are absent or group chat)
  const hasVerifiedE2ee =
    inboxEntry.type === 'direct' &&
    Boolean(myProfile.publicKeyJwk) &&
    Boolean(effectivePeerProfile?.publicKeyJwk);

  const emitTyping = (isTyping: boolean) => {
    const now = Date.now();
    if (isTyping && now - lastTypingEmitRef.current < 1500) return;
    lastTypingEmitRef.current = now;
    wsClient.send({
      type: 'typing',
      convId,
      targetUids: memberUids,
      senderName: myProfile.fullName,
      isTyping,
    });
  };

  const dispatchTextPayload = async (
    content: string,
    replyTarget: { id?: string; preview?: string } | null,
    existingTempId?: string
  ) => {
    const messageId =
      existingTempId || `msg_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;

    if (existingTempId) {
      setPendingMessages((prev) =>
        prev.map((p) =>
          p.tempId === existingTempId ? { ...p, status: 'sending', errorText: undefined } : p
        )
      );
    } else {
      setPendingMessages((prev) => [
        ...prev,
        {
          tempId: messageId,
          convId,
          text: content,
          replyToId: replyTarget?.id,
          replyPreview: replyTarget?.preview,
          createdAtMs: Date.now(),
          status: 'sending',
        },
      ]);
    }

    let isEncrypted = false;
    let ciphertext: string | undefined;
    let iv: string | undefined;
    let senderPublicKeyJwk: string | undefined;
    let textToSave = content;

    try {
      if (inboxEntry.type === 'direct' && effectivePeerProfile?.publicKeyJwk) {
        const enc = await encryptDirectMessage(
          myProfile.uid,
          effectivePeerProfile.publicKeyJwk,
          content
        );
        if (enc) {
          isEncrypted = true;
          ciphertext = enc.ciphertext;
          iv = enc.iv;
          senderPublicKeyJwk = enc.senderPublicKeyJwk;
          textToSave = '';
        }
      }

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        await enqueueOfflineOperation({
          opId: messageId,
          uid: myProfile.uid,
          kind: 'send_message',
          createdAtMs: Date.now(),
          attempts: 0,
          payload: {
            messageId,
            convId,
            convType: inboxEntry.type,
            convTitle: inboxEntry.title,
            convPhoto: inboxEntry.photoUrl,
            memberUids,
            type: 'text',
            text: textToSave,
            localPreviewText: content,
            ciphertext,
            iv,
            senderPublicKeyJwk,
            isEncrypted,
            replyToId: replyTarget?.id,
            replyPreview: replyTarget?.preview,
          },
        });
        setPendingMessages((prev) =>
          prev.map((p) => (p.tempId === messageId ? { ...p, status: 'queued' } : p))
        );
        return;
      }

      await withTimeout(
        sendChatMessage({
          messageId,
          convId,
          convType: inboxEntry.type,
          convTitle: inboxEntry.title,
          convPhoto: inboxEntry.photoUrl,
          senderProfile: myProfile,
          memberUids,
          type: 'text',
          text: textToSave,
          ciphertext,
          iv,
          senderPublicKeyJwk,
          isEncrypted,
          replyToId: replyTarget?.id,
          replyPreview: replyTarget?.preview,
        }),
        7000,
        'Sending message timed out.'
      );

      if (isEncrypted) {
        setDecryptedTexts((prev) => ({ ...prev, [messageId]: content }));
      }
      await removeOutboxOperation(messageId);
      setPendingMessages((prev) => prev.filter((p) => p.tempId !== messageId));

      wsClient.send({
        type: 'notify:event',
        targetUids: memberUids,
        convId,
        title: myProfile.fullName,
        body: isEncrypted ? 'New encrypted message' : content.slice(0, 80),
        kind: inboxEntry.type === 'group' ? 'group' : 'message',
      });
      dispatchServerPush({
        targetUids: memberUids,
        kind: inboxEntry.type === 'group' ? 'group' : 'message',
        convId,
        title: myProfile.fullName,
        body: isEncrypted ? 'New encrypted message' : content.slice(0, 80),
        lockedChat: Boolean(inboxEntry.locked),
      });
    } catch (err) {
      if (isConnectivityOrOfflineError(err)) {
        await enqueueOfflineOperation({
          opId: messageId,
          uid: myProfile.uid,
          kind: 'send_message',
          createdAtMs: Date.now(),
          attempts: 1,
          payload: {
            messageId,
            convId,
            convType: inboxEntry.type,
            convTitle: inboxEntry.title,
            convPhoto: inboxEntry.photoUrl,
            memberUids,
            type: 'text',
            text: textToSave,
            localPreviewText: content,
            ciphertext,
            iv,
            senderPublicKeyJwk,
            isEncrypted,
            replyToId: replyTarget?.id,
            replyPreview: replyTarget?.preview,
          },
        }).catch(() => {});
        setPendingMessages((prev) =>
          prev.map((p) =>
            p.tempId === messageId
              ? { ...p, status: 'queued', errorText: undefined }
              : p
          )
        );
        return;
      }

      setPendingMessages((prev) =>
        prev.map((p) =>
          p.tempId === messageId
            ? {
                ...p,
                status: 'failed',
                errorText: formatAppError(err, 'firestore'),
              }
            : p
        )
      );
    }
  };

  const handleSendText = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const content = draft.trim();
    if (!content || !canPost) return;

    setDraft('');
    setShowEmojiPicker(false);
    emitTyping(false);

    if (editingMsg) {
      try {
        let encryptedPayload: { ciphertext: string; iv: string } | undefined;
        let storedText = content;
        if (editingMsg.isEncrypted && peerProfile?.publicKeyJwk) {
          const enc = await encryptDirectMessage(
            myProfile.uid,
            peerProfile.publicKeyJwk,
            content
          );
          if (enc) {
            encryptedPayload = { ciphertext: enc.ciphertext, iv: enc.iv };
            storedText = '';
            setDecryptedTexts((prev) => ({ ...prev, [editingMsg.id]: content }));
          }
        }
        await editChatMessage(convId, editingMsg.id, storedText, encryptedPayload);
        setEditingMsg(null);
      } catch (err) {
        setStatusNotice(formatAppError(err, 'firestore'));
      }
      return;
    }

    const replyTarget = replyTo
      ? { id: replyTo.id, preview: getDisplayText(replyTo).slice(0, 140) }
      : null;
    setReplyTo(null);
    await dispatchTextPayload(content, replyTarget);
  };

  const startFileUpload = (file: File) => {
    if (!canPost) return;
    setShowAttachMenu(false);
    const sendAsViewOnce = viewOnceArmed;
    const handle = uploadMediaFile(file, file.name, (progress, bytesTransferred) => {
      setUploadState((prev) =>
        prev ? { ...prev, progress, bytesTransferred } : null
      );
    });
    setUploadState({ file, progress: 0, bytesTransferred: 0, error: '', handle });

    handle.promise
      .then(async (uploaded) => {
        setUploadState(null);
        const mime = uploaded.mediaMime;
        let msgType: MessageType = 'file';
        if (mime.startsWith('image/')) msgType = 'image';
        else if (mime.startsWith('video/')) msgType = 'video';
        else if (mime.startsWith('audio/')) msgType = 'audio';

        const applyViewOnce =
          sendAsViewOnce &&
          (msgType === 'image' || msgType === 'video' || msgType === 'audio');
        if (sendAsViewOnce && !applyViewOnce) {
          setStatusNotice('View Once applies only to photos, videos, and voice/audio messages. Sent as standard document.');
        }
        setViewOnceArmed(false);

        await sendChatMessage({
          convId,
          convType: inboxEntry.type,
          convTitle: inboxEntry.title,
          convPhoto: inboxEntry.photoUrl,
          senderProfile: myProfile,
          memberUids,
          type: msgType,
          text: '',
          isEncrypted: false,
          mediaUrl: uploaded.mediaUrl,
          mediaName: uploaded.mediaName,
          mediaSize: uploaded.mediaSize,
          mediaMime: uploaded.mediaMime,
          replyToId: replyTo?.id,
          replyPreview: replyTo ? getDisplayText(replyTo).slice(0, 140) : undefined,
          viewOnce: applyViewOnce,
        });
        setReplyTo(null);
        const notifyBody = applyViewOnce
          ? `Sent a View Once ${msgType}`
          : msgType === 'image'
            ? 'Sent a photo'
            : msgType === 'video'
              ? 'Sent a video'
              : 'Sent an attachment';
        wsClient.send({
          type: 'notify:event',
          targetUids: memberUids,
          convId,
          title: myProfile.fullName,
          body: notifyBody,
          kind: inboxEntry.type === 'group' ? 'group' : 'message',
        });
        dispatchServerPush({
          targetUids: memberUids,
          kind: inboxEntry.type === 'group' ? 'group' : 'message',
          convId,
          title: myProfile.fullName,
          body: notifyBody,
          lockedChat: Boolean(inboxEntry.locked),
        });
      })
      .catch((err) => {
        setUploadState((prev) =>
          prev
            ? { ...prev, error: err instanceof Error ? err.message : 'Upload failed.' }
            : null
        );
      });
  };

  const uploadAndSendVoiceBlob = async (blob: Blob, duration: number, viewOnce = false) => {
    const filename = `voice-${Date.now()}.webm`;
    const handle = uploadMediaFile(blob, filename);
    const uploaded = await handle.promise;
    await sendChatMessage({
      convId,
      convType: inboxEntry.type,
      convTitle: inboxEntry.title,
      convPhoto: inboxEntry.photoUrl,
      senderProfile: myProfile,
      memberUids,
      type: 'voice',
      text: '',
      isEncrypted: false,
      mediaUrl: uploaded.mediaUrl,
      mediaName: uploaded.mediaName,
      mediaSize: uploaded.mediaSize,
      mediaMime: uploaded.mediaMime,
      audioDuration: duration,
      viewOnce,
    });
    if (viewOnce) setViewOnceArmed(false);
    const body = viewOnce ? 'Sent a View Once voice message' : 'Sent a voice message';
    wsClient.send({
      type: 'notify:event',
      targetUids: memberUids,
      convId,
      title: myProfile.fullName,
      body,
      kind: inboxEntry.type === 'group' ? 'group' : 'message',
    });
    dispatchServerPush({
      targetUids: memberUids,
      kind: inboxEntry.type === 'group' ? 'group' : 'message',
      convId,
      title: myProfile.fullName,
      body,
      lockedChat: Boolean(inboxEntry.locked),
    });
  };

  const uploadAndSendVideoNoteBlob = async (
    blob: Blob,
    durationSec: number,
    mime: string,
    onProgress: (percent: number) => void
  ) => {
    const cleanMime = normalizeVideoMime(mime || blob.type);
    const filename = buildVideoNoteFilename(cleanMime);
    const typedBlob = blob.type === cleanMime ? blob : blob.slice(0, blob.size, cleanMime);
    const handle = uploadMediaFile(typedBlob, filename, (pct) => onProgress(pct), 'chat');
    const uploaded = await handle.promise;
    const useViewOnce = viewOnceArmed;

    await sendChatMessage({
      convId,
      convType: inboxEntry.type,
      convTitle: inboxEntry.title,
      convPhoto: inboxEntry.photoUrl,
      senderProfile: myProfile,
      memberUids,
      type: 'video',
      text: '',
      isEncrypted: false,
      mediaUrl: uploaded.mediaUrl,
      mediaName: filename,
      mediaSize: uploaded.mediaSize || typedBlob.size,
      mediaMime: uploaded.mediaMime || cleanMime,
      audioDuration: durationSec,
      viewOnce: useViewOnce,
    });
    if (useViewOnce) setViewOnceArmed(false);

    const body = useViewOnce ? 'Sent a View Once video note' : 'Sent a video note';
    wsClient.send({
      type: 'notify:event',
      targetUids: memberUids,
      convId,
      title: myProfile.fullName,
      body,
      kind: inboxEntry.type === 'group' ? 'group' : 'message',
    });
    dispatchServerPush({
      targetUids: memberUids,
      kind: inboxEntry.type === 'group' ? 'group' : 'message',
      convId,
      title: myProfile.fullName,
      body,
      lockedChat: Boolean(inboxEntry.locked),
    });
  };

  const handleOpenViewOnce = async (msg: ChatMessage) => {
    if (msg.senderId === myProfile.uid || msg.viewOnceConsumed || !msg.mediaUrl) return;
    if (viewOnceLoadingId) return;
    setViewOnceLoadingId(msg.id);
    let tempBlobUrl = '';
    try {
      const response = await fetch(msg.mediaUrl);
      if (!response.ok) {
        throw new Error('This View Once media has expired or been removed.');
      }
      const blob = await response.blob();
      tempBlobUrl = URL.createObjectURL(blob);

      // Atomically consume in Firestore & purge backend file before revealing
      await consumeViewOnceMessage(convId, msg.id, myProfile.uid, msg.mediaUrl);

      setViewOnceViewer({
        msgId: msg.id,
        type:
          msg.type === 'video' || msg.type === 'voice' || msg.type === 'audio'
            ? msg.type
            : 'image',
        blobUrl: tempBlobUrl,
        senderName: msg.senderName,
        mediaName: msg.mediaName,
        audioDuration: msg.audioDuration,
      });
    } catch (err) {
      if (tempBlobUrl) URL.revokeObjectURL(tempBlobUrl);
      setStatusNotice(formatAppError(err, 'firestore'));
    } finally {
      setViewOnceLoadingId(null);
    }
  };

  const closeViewOnceViewer = () => {
    if (viewOnceViewer?.blobUrl) {
      URL.revokeObjectURL(viewOnceViewer.blobUrl);
    }
    setViewOnceViewer(null);
  };

  const handleStartRecording = async () => {
    if (!canPost || isRecording) return;
    setShowEmojiPicker(false);
    setShowAttachMenu(false);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      recordChunksRef.current = [];
      recordSecondsRef.current = 0;

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) recordChunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((tr) => tr.stop());
        const blob = new Blob(recordChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        const finalDuration = recordSecondsRef.current;
        if (blob.size > 0) {
          if ((recorder as MediaRecorder & { _sendImmediately?: boolean })._sendImmediately) {
            uploadAndSendVoiceBlob(blob, finalDuration, viewOnceArmed).catch(() => {
              setStatusNotice('Failed to send voice message.');
            });
          } else {
            const url = URL.createObjectURL(blob);
            setRecordedPreview({ blob, url, duration: finalDuration });
          }
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
      setRecordSeconds(0);
      recordTimerRef.current = window.setInterval(() => {
        recordSecondsRef.current += 1;
        setRecordSeconds(recordSecondsRef.current);
      }, 1000);
    } catch {
      setStatusNotice('Microphone permission is required to record voice messages.');
    }
  };

  const stopRecording = (mode: 'cancel' | 'preview' | 'send') => {
    if (recordTimerRef.current) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    const rec = mediaRecorderRef.current as
      | (MediaRecorder & { _sendImmediately?: boolean })
      | null;
    if (rec && rec.state !== 'inactive') {
      if (mode === 'cancel') {
        rec.ondataavailable = null;
        rec.onstop = () => {
          rec.stream.getTracks().forEach((tr) => tr.stop());
        };
      } else if (mode === 'send') {
        rec._sendImmediately = true;
      }
      rec.stop();
    }
    setIsRecording(false);
  };

  const sendRecordedVoice = async () => {
    if (!recordedPreview) return;
    const { blob, url, duration } = recordedPreview;
    setRecordedPreview(null);
    URL.revokeObjectURL(url);
    try {
      await uploadAndSendVoiceBlob(blob, duration, viewOnceArmed);
    } catch {
      setStatusNotice('Failed to send voice message.');
    }
  };

  const toggleVoicePlayback = (msg: ChatMessage) => {
    if (!msg.mediaUrl) return;
    if (playingVoiceId === msg.id && audioElRef.current) {
      audioElRef.current.pause();
      setPlayingVoiceId(null);
      return;
    }
    if (audioElRef.current) {
      audioElRef.current.pause();
    }
    const audio = new Audio(msg.mediaUrl);
    audio.playbackRate = voiceSpeed;
    audio.ontimeupdate = () => {
      if (audio.duration > 0) {
        setVoiceProgress((prev) => ({
          ...prev,
          [msg.id]: Math.round((audio.currentTime / audio.duration) * 100),
        }));
      }
    };
    audio.onended = () => {
      setPlayingVoiceId(null);
      setVoiceProgress((prev) => ({ ...prev, [msg.id]: 0 }));
    };
    audioElRef.current = audio;
    audio.play().catch(() => {});
    setPlayingVoiceId(msg.id);
  };

  const handleForwardTo = async (targetEntry: InboxEntry) => {
    if (!forwardingMsg) return;
    const text = getDisplayText(forwardingMsg);
    await sendChatMessage({
      convId: targetEntry.convId,
      convType: targetEntry.type,
      convTitle: targetEntry.title,
      convPhoto: targetEntry.photoUrl,
      senderProfile: myProfile,
      memberUids: targetEntry.peerUid ? [myProfile.uid, targetEntry.peerUid] : [myProfile.uid],
      type: forwardingMsg.type,
      text: forwardingMsg.type === 'text' ? text : '',
      isEncrypted: false,
      mediaUrl: forwardingMsg.mediaUrl,
      mediaName: forwardingMsg.mediaName,
      mediaSize: forwardingMsg.mediaSize,
      mediaMime: forwardingMsg.mediaMime,
      audioDuration: forwardingMsg.audioDuration,
      forwarded: true,
    });
    setForwardingMsg(null);
  };

  const jumpToMessage = (msgId?: string) => {
    if (!msgId) return;
    const el = document.getElementById(`msg-row-${msgId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHighlightedMsgId(msgId);
      window.setTimeout(() => setHighlightedMsgId(null), 1600);
    }
  };

  const resolvedPeerPresence =
    inboxEntry.type === 'direct' && effectivePeerProfile
      ? resolveVisiblePresence({
          viewerUid: myProfile.uid,
          targetProfile: effectivePeerProfile,
          realtimePresence: presenceService.getUserPresence(effectivePeerProfile.uid),
          targetAllowsViewerAsContact: peerAllowsContactView,
          viewerConnectionState: presenceService.getConnectionState(),
          language,
          nowMs: presenceService.getServerNowMs(),
        })
      : null;

  const showPeerPhoto =
    inboxEntry.type === 'direct' && effectivePeerProfile
      ? canSeeUserProfilePhoto(myProfile.uid, effectivePeerProfile, peerAllowsContactView)
      : Boolean(inboxEntry.photoUrl);

  const headerPhotoUrl =
    inboxEntry.type === 'direct' && effectivePeerProfile
      ? effectivePeerProfile.photoUrl
      : inboxEntry.photoUrl;

  const headerDisplayName =
    inboxEntry.type === 'direct' && effectivePeerProfile
      ? effectivePeerProfile.fullName
      : inboxEntry.title;

  const subtitle = useMemo(() => {
    if (typingPeerName) {
      return inboxEntry.type === 'group'
        ? `${typingPeerName} ${t(language, 'typing')}`
        : t(language, 'typing');
    }
    if (inboxEntry.type === 'group') return `${members.length || convMeta?.memberCount || 1} members`;
    if (resolvedPeerPresence) return resolvedPeerPresence.statusLabel;
    return '';
  }, [typingPeerName, inboxEntry.type, members.length, convMeta?.memberCount, resolvedPeerPresence, language]);

  const isMuted = inboxEntry.mutedUntil > Date.now();
  const wsConnectionState = presenceService.getConnectionState();
  const wsErrorText = presenceService.getConnectionError();
  const isBrowserOffline =
    (typeof navigator !== 'undefined' && !navigator.onLine) || syncStatus.mode === 'offline';
  const isFirestoreSynced = convServerSynced || syncStatus.mode === 'online-synced';

  const connectionBannerText = useMemo(() => {
    if (isBrowserOffline) {
      return 'You appear offline — messages are saved locally and queued until reconnected.';
    }
    if (wsConnectionState === 'auth_error') {
      return wsErrorText || 'Real-time session authentication failed. Refresh or sign in again.';
    }
    if (syncStatus.mode === 'sync-error') {
      return syncStatus.lastError || 'Cloud message sync temporarily unavailable.';
    }
    if (!isFirestoreSynced && (wsConnectionState === 'connecting' || wsConnectionState === 'reconnecting')) {
      return 'Connecting real-time updates...';
    }
    if (!isFirestoreSynced && wsConnectionState === 'unavailable') {
      return 'Real-time connection unavailable right now — retrying automatically.';
    }
    return '';
  }, [isBrowserOffline, wsConnectionState, wsErrorText, syncStatus.mode, syncStatus.lastError, isFirestoreSynced]);

  const canRetryConnection =
    !isBrowserOffline &&
    (wsConnectionState === 'auth_error' ||
      syncStatus.mode === 'sync-error' ||
      (!isFirestoreSynced && wsConnectionState === 'unavailable'));

  const activePendingForConv = useMemo(() => {
    const existingIds = new Set(messages.map((m) => m.id));
    const seenPending = new Set<string>();
    return pendingMessages.filter((p) => {
      if (p.convId !== convId) return false;
      if (existingIds.has(p.tempId) || seenPending.has(p.tempId)) return false;
      seenPending.add(p.tempId);
      return true;
    });
  }, [pendingMessages, messages, convId]);

  // Build chronologically grouped feed items (with Date Separators + inline Encryption Banner)
  const timelineItems = useMemo(() => {
    type TimelineItem =
      | { kind: 'date'; key: string; label: string }
      | { kind: 'msg'; key: string; msg: ChatMessage; isFirstInRun: boolean }
      | { kind: 'pending'; key: string; pending: PendingOutgoingMessage };

    const items: TimelineItem[] = [];
    const usedKeys = new Set<string>();
    let lastDateKey = '';
    let lastSenderId = '';

    visibleMessages.forEach((msg) => {
      const ms = getTimestampMs(msg.createdAt) ?? Date.now();
      const dKey = getDateKey(ms);
      if (dKey !== lastDateKey) {
        const dateKey = `date_${dKey}`;
        if (!usedKeys.has(dateKey)) {
          usedKeys.add(dateKey);
          items.push({ kind: 'date', key: dateKey, label: formatDateLabel(ms, language) });
        }
        lastDateKey = dKey;
        lastSenderId = '';
      }
      const isFirstInRun = msg.senderId !== lastSenderId;
      lastSenderId = msg.senderId;
      if (!usedKeys.has(msg.id)) {
        usedKeys.add(msg.id);
        items.push({ kind: 'msg', key: msg.id, msg, isFirstInRun });
      }
    });

    activePendingForConv.forEach((p) => {
      const dKey = getDateKey(p.createdAtMs);
      if (dKey !== lastDateKey) {
        const dateKey = `date_pending_${dKey}`;
        if (!usedKeys.has(`date_${dKey}`) && !usedKeys.has(dateKey)) {
          usedKeys.add(dateKey);
          items.push({ kind: 'date', key: dateKey, label: formatDateLabel(p.createdAtMs, language) });
        }
        lastDateKey = dKey;
      }
      const pendingKey = `pending_${p.tempId}`;
      if (!usedKeys.has(pendingKey)) {
        usedKeys.add(pendingKey);
        items.push({ kind: 'pending', key: pendingKey, pending: p });
      }
    });

    return items;
  }, [visibleMessages, activePendingForConv, language]);

  const firstDateIndex = useMemo(
    () => timelineItems.findIndex((item) => item.kind === 'date'),
    [timelineItems]
  );

  const encryptionBannerNode = (
    <div className="my-2 px-2 flex justify-center">
      <button
        type="button"
        onClick={() => setShowEncryptionModal(true)}
        className="max-w-[360px] rounded-xl bg-[#FFEECD]/95 dark:bg-[#182229]/95 px-3.5 py-2 text-center text-[11.5px] leading-relaxed text-[#54656F] dark:text-[#FFD279] shadow-[0_1px_0.5px_rgba(11,20,26,0.1)] hover:brightness-[0.98] transition"
      >
        <Lock className="w-3 h-3 inline-block mr-1 -mt-0.5 text-[#54656F] dark:text-[#FFD279]" />
        <span>
          {hasVerifiedE2ee
            ? '1-to-1 text messages in this chat are end-to-end encrypted (ECDH P-256 + AES-GCM-256). Media files and calls use encrypted transport. '
            : 'Messages in this chat are protected by authenticated WAQAS CHAT member access and TLS transport encryption. '}
        </span>
        <span className="font-semibold text-[#027EB5] dark:text-[#53BDEB] hover:underline">
          {t(language, 'learnMore')}
        </span>
      </button>
    </div>
  );

  return (
    <div
      className="flex-1 flex flex-col h-full min-h-0 relative overflow-hidden"
      style={{
        backgroundColor: wallpaperBg,
        backgroundImage: wallpaperPattern,
        backgroundSize: '240px 240px',
      }}
    >
      {/* Top Chat Header (Clean White Surface) */}
      <header className="h-14 sm:h-16 px-2 sm:px-3.5 border-b border-slate-200/80 dark:border-slate-800 bg-white dark:bg-[#202C33] flex items-center justify-between gap-2 shrink-0 z-20">
        <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0 flex-1">
          <button
            type="button"
            onClick={onBack}
            className="min-h-[44px] min-w-[40px] flex items-center justify-center rounded-full hover:bg-slate-100 dark:hover:bg-slate-700/60 text-slate-800 dark:text-slate-100 shrink-0"
            aria-label="Back to chats"
            title="Back"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>

          <button
            type="button"
            onClick={() => convMeta && onOpenInfo(convMeta, members)}
            className="flex items-center gap-2.5 min-w-0 flex-1 text-left py-1"
          >
            <div className="relative w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
              {showPeerPhoto && headerPhotoUrl && !peerAvatarErr ? (
                <img
                  src={headerPhotoUrl}
                  alt={headerDisplayName}
                  referrerPolicy="no-referrer"
                  onError={() => setPeerAvatarErr(true)}
                  className="w-full h-full object-cover"
                />
              ) : (
                headerDisplayName.slice(0, 1).toUpperCase()
              )}
              {resolvedPeerPresence?.showOnlineIndicator && (
                <span
                  className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#202C33]"
                  title={resolvedPeerPresence.statusLabel}
                />
              )}
            </div>

            <div className="min-w-0 flex-1">
              <h2 className="font-semibold text-[15px] sm:text-base text-[#111B21] dark:text-[#E9EDEF] truncate leading-tight">
                {headerDisplayName}
              </h2>
              {subtitle && (
                <p
                  className={`text-[11.5px] truncate leading-tight mt-0.5 ${
                    typingPeerName || resolvedPeerPresence?.showOnlineIndicator
                      ? 'text-[#008069] dark:text-[#00A884] font-medium'
                      : 'text-[#667781] dark:text-[#8696A0]'
                  }`}
                >
                  {subtitle}
                </p>
              )}
            </div>
          </button>
        </div>

        <div className="flex items-center gap-0.5 shrink-0 relative" ref={menuContainerRef}>
          {inboxEntry.type === 'direct' && (effectivePeerProfile || peerProfile) && (
            <>
              <button
                type="button"
                disabled={effectiveBlocked}
                onClick={() => onStartCall((effectivePeerProfile || peerProfile)!, 'video')}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full hover:bg-slate-100 dark:hover:bg-slate-700/60 text-[#111B21] dark:text-[#E9EDEF] disabled:opacity-40 transition-colors"
                title={t(language, 'videoCall')}
                aria-label={t(language, 'videoCall')}
              >
                <Video className="w-[21px] h-[21px]" />
              </button>
              <button
                type="button"
                disabled={effectiveBlocked}
                onClick={() => onStartCall((effectivePeerProfile || peerProfile)!, 'voice')}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-full hover:bg-slate-100 dark:hover:bg-slate-700/60 text-[#111B21] dark:text-[#E9EDEF] disabled:opacity-40 transition-colors"
                title={t(language, 'voiceCall')}
                aria-label={t(language, 'voiceCall')}
              >
                <Phone className="w-[19px] h-[19px]" />
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setShowMenu((m) => !m)}
            className="min-h-[44px] min-w-[40px] flex items-center justify-center rounded-full hover:bg-slate-100 dark:hover:bg-slate-700/60 text-[#111B21] dark:text-[#E9EDEF] transition-colors"
            aria-label="Conversation options"
          >
            <MoreVertical className="w-5 h-5" />
          </button>

          {showMenu && (
            <div className="absolute right-0 top-12 w-56 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#233138] shadow-xl py-1.5 z-30 text-[13px] text-slate-800 dark:text-slate-100">
              {convMeta && (
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    onOpenInfo(convMeta, members);
                  }}
                  className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
                >
                  <Info className="w-4 h-4 text-[#00A884]" />
                  <span>{inboxEntry.type === 'group' ? 'Group info' : 'View contact'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  setShowSearch((s) => !s);
                }}
                className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
              >
                <Search className="w-4 h-4 text-slate-500 dark:text-slate-300" />
                <span>{t(language, 'search')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  setShowWallpaperModal(true);
                }}
                className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
              >
                <Palette className="w-4 h-4 text-[#00A884]" />
                <span>{t(language, 'wallpaper')}</span>
              </button>
              {onToggleLockChat && (
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    onToggleLockChat(inboxEntry);
                  }}
                  className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
                >
                  <Lock className="w-4 h-4 text-[#00A884]" />
                  <span>{inboxEntry.locked ? t(language, 'unlockChat') : t(language, 'lockChat')}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  setShowEncryptionModal(true);
                }}
                className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
              >
                <Lock className="w-4 h-4 text-slate-500 dark:text-slate-300" />
                <span>Encryption & privacy</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  updateInboxFlags(myProfile.uid, convId, { pinned: !inboxEntry.pinned });
                }}
                className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
              >
                <Pin className="w-4 h-4 text-slate-500 dark:text-slate-300" />
                <span>{inboxEntry.pinned ? t(language, 'unpinChat') : t(language, 'pinChat')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  updateInboxFlags(myProfile.uid, convId, { archived: !inboxEntry.archived });
                }}
                className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
              >
                <Archive className="w-4 h-4 text-slate-500 dark:text-slate-300" />
                <span>{inboxEntry.archived ? t(language, 'unarchiveChat') : t(language, 'archiveChat')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  updateInboxFlags(myProfile.uid, convId, {
                    mutedUntil: isMuted ? 0 : Date.now() + 7 * 24 * 60 * 60 * 1000,
                  });
                }}
                className="w-full px-4 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
              >
                {isMuted ? (
                  <Bell className="w-4 h-4 text-slate-500 dark:text-slate-300" />
                ) : (
                  <BellOff className="w-4 h-4 text-slate-500 dark:text-slate-300" />
                )}
                <span>{isMuted ? t(language, 'unmuteChat') : t(language, 'muteChat')}</span>
              </button>
              {(effectivePeerProfile || peerProfile) && onToggleBlockPeer && (
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    onToggleBlockPeer((effectivePeerProfile || peerProfile)!);
                  }}
                  className="w-full px-4 py-2.5 text-left hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 dark:text-rose-400 flex items-center gap-2.5"
                >
                  <ShieldAlert className="w-4 h-4" />
                  <span>{isBlocked ? t(language, 'unblockUser') : t(language, 'blockUser')}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  setClearAllError('');
                  setAlsoDeleteRecent(false);
                  setShowClearAllModal(true);
                }}
                className="w-full px-4 py-2.5 text-left hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 dark:text-rose-400 flex items-center gap-2.5"
              >
                <Trash2 className="w-4 h-4" />
                <span>{t(language, 'deleteAllMessages')}</span>
              </button>
              <button
                type="button"
                onClick={async () => {
                  setShowMenu(false);
                  await submitAbuseReport({
                    reporterId: myProfile.uid,
                    targetType: inboxEntry.type === 'group' ? 'group' : 'user',
                    targetId: (effectivePeerProfile || peerProfile)?.uid || convId,
                    reason: 'Inappropriate behavior / spam',
                    details: `Reported from conversation ${convId}`,
                  });
                  setStatusNotice('Report submitted for moderation review.');
                }}
                className="w-full px-4 py-2.5 text-left hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 dark:text-rose-400 flex items-center gap-2.5"
              >
                <ShieldAlert className="w-4 h-4" />
                <span>{t(language, 'reportUser')}</span>
              </button>
            </div>
          )}
        </div>
      </header>

      {/* In-chat Search Bar */}
      {showSearch && (
        <div className="px-4 py-2 bg-white dark:bg-[#202C33] border-b border-slate-200 dark:border-slate-800 flex items-center gap-2 z-10">
          <Search className="w-4 h-4 text-slate-400 shrink-0" />
          <input
            type="text"
            autoFocus
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t(language, 'searchInChat')}
            className="flex-1 text-xs bg-transparent text-slate-900 dark:text-slate-100 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              setShowSearch(false);
            }}
            className="p-1 text-slate-400 hover:text-slate-600"
            aria-label="Close search"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Reconnecting / Offline / Transient Error Notice */}
      {(connectionBannerText || statusNotice) && (
        <div className="px-3 py-1.5 bg-amber-50/95 dark:bg-[#182229]/95 border-b border-amber-200/70 dark:border-slate-800 flex items-center justify-between gap-2 text-[11px] text-amber-800 dark:text-amber-300 z-10">
          <div className="flex items-center gap-1.5 min-w-0">
            <WifiOff className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{statusNotice || connectionBannerText}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {canRetryConnection && !statusNotice && (
              <button
                type="button"
                onClick={() => {
                  presenceService.refresh();
                  flushOfflineOutbox(true).catch(() => {});
                  testConnection({ forceReconnect: true }).catch(() => {});
                }}
                className="px-2 py-0.5 rounded-md bg-amber-600/15 hover:bg-amber-600/25 text-amber-900 dark:text-amber-200 font-semibold flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Retry</span>
              </button>
            )}
            {statusNotice && (
              <button
                type="button"
                onClick={() => setStatusNotice('')}
                className="p-0.5 text-slate-500"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Scrollable Messages Feed */}
      <div
        className="flex-1 overflow-y-auto px-3 sm:px-6 lg:px-10 py-3 space-y-1 min-h-0"
        onClick={() => {
          if (activeActionMsgId) setActiveActionMsgId(null);
        }}
      >
        {messages.length >= msgLimit &&
          (effectiveClearedBeforeMs === 0 ||
            (messages[0] && (getTimestampMs(messages[0].createdAt) ?? 0) >= effectiveClearedBeforeMs)) && (
          <div className="text-center py-2">
            <button
              type="button"
              onClick={() => setMsgLimit((l) => l + 50)}
              className="px-3.5 py-1 rounded-full bg-white/90 dark:bg-[#182229]/90 text-xs font-medium text-[#008069] dark:text-[#00A884] shadow-xs hover:bg-white"
            >
              Load older messages
            </button>
          </div>
        )}

        {/* Show encryption banner near top when there are no messages yet */}
        {firstDateIndex === -1 && encryptionBannerNode}

        {timelineItems.map((item, idx) => {
          if (item.kind === 'date') {
            return (
              <React.Fragment key={item.key}>
                <div className="flex justify-center py-2">
                  <span className="bg-white/95 dark:bg-[#182229]/95 text-[#54656F] dark:text-[#8696A0] shadow-[0_1px_0.5px_rgba(11,20,26,0.13)] text-[11.5px] font-medium px-3 py-1 rounded-lg">
                    {item.label}
                  </span>
                </div>
                {idx === firstDateIndex && encryptionBannerNode}
              </React.Fragment>
            );
          }

          if (item.kind === 'pending') {
            const p = item.pending;
            return (
              <div key={item.key} className="flex flex-col items-end mt-1.5">
                <div className="relative max-w-[82%] sm:max-w-[66%] rounded-lg rounded-tr-none bg-[#D9FDD3] dark:bg-[#005C4B] text-[#111B21] dark:text-[#E9EDEF] px-3 py-1.5 text-[14px] shadow-[0_1px_0.5px_rgba(11,20,26,0.13)]">
                  {p.replyPreview && (
                    <div className="mb-1.5 px-2.5 py-1.5 rounded-md bg-black/[0.05] dark:bg-black/25 border border-black/[0.08] text-xs opacity-80">
                      <p className="truncate">{p.replyPreview}</p>
                    </div>
                  )}
                  <div className="flex flex-wrap items-end justify-end gap-x-2 gap-y-0.5">
                    <p className="whitespace-pre-wrap break-words leading-snug">{p.text}</p>
                    <span className="inline-flex items-center gap-1 text-[11px] text-[#667781] dark:text-[#8696A0] tabular-nums shrink-0 -mb-0.5">
                      <span>{formatMsgTime(p.createdAtMs)}</span>
                      {p.status === 'sending' ? (
                        <Clock className="w-3 h-3" />
                      ) : p.status === 'queued' ? (
                        <Clock className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                      ) : (
                        <AlertCircle className="w-3.5 h-3.5 text-rose-600" />
                      )}
                    </span>
                  </div>
                  {p.status === 'queued' && (
                    <div className="mt-1 flex items-center justify-end gap-2 text-[10.5px] text-amber-700 dark:text-amber-300">
                      <span>{t(language, 'offlineQueued')}</span>
                      {navigator.onLine && (
                        <button
                          type="button"
                          onClick={() => flushOfflineOutbox(true).catch(() => {})}
                          className="underline font-semibold"
                        >
                          Sync now
                        </button>
                      )}
                    </div>
                  )}
                  {p.status === 'failed' && (
                    <button
                      type="button"
                      onClick={() =>
                        dispatchTextPayload(
                          p.text,
                          p.replyToId ? { id: p.replyToId, preview: p.replyPreview } : null,
                          p.tempId
                        )
                      }
                      className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold text-rose-700 dark:text-rose-300 underline"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>Failed · Tap to retry</span>
                    </button>
                  )}
                </div>
              </div>
            );
          }

          const msg = item.msg;
          const isMine = msg.senderId === myProfile.uid;
          const isPendingServerWrite = Boolean(msg.pendingSync);
          const isRead =
            !isPendingServerWrite && (msg.readByIds || []).some((uid) => uid !== msg.senderId);
          const isDelivered =
            !isPendingServerWrite &&
            (isRead || (msg.deliveredByIds || []).some((uid) => uid !== msg.senderId));
          const displayText = getDisplayText(msg);
          const isHighlighted = highlightedMsgId === msg.id;

          const reactionCounts = new Map<string, number>();
          (msg.reactionEntries || []).forEach((entry) => {
            const parts = entry.split(':');
            const emoji = parts[1];
            if (emoji) reactionCounts.set(emoji, (reactionCounts.get(emoji) || 0) + 1);
          });

          const useInlineMeta =
            !msg.deletedForEveryone &&
            msg.type === 'text' &&
            !msg.replyPreview &&
            !msg.forwarded &&
            !(!isMine && inboxEntry.type === 'group') &&
            displayText.length < 48 &&
            !displayText.includes('\n');

          const metaRow = (
            <span className="inline-flex items-center gap-1 text-[11px] text-[#667781] dark:text-[#99A8B0] tabular-nums shrink-0 select-none">
              {msg.edited && !msg.deletedForEveryone && (
                <span className="italic">{t(language, 'edited')}</span>
              )}
              <span>{formatMsgTime(msg.createdAt)}</span>
              {isMine && !msg.deletedForEveryone && (
                isPendingServerWrite ? (
                  <Clock
                    className="w-3.5 h-3.5 text-[#667781] dark:text-[#99A8B0]"
                    aria-label="Sending"
                  />
                ) : isRead ? (
                  <CheckCheck className="w-4 h-4 text-[#53BDEB]" aria-label="Read" />
                ) : isDelivered ? (
                  <CheckCheck
                    className="w-4 h-4 text-[#667781] dark:text-[#99A8B0]"
                    aria-label="Delivered"
                  />
                ) : (
                  <Check
                    className="w-3.5 h-3.5 text-[#667781] dark:text-[#99A8B0]"
                    aria-label="Sent"
                  />
                )
              )}
            </span>
          );

          return (
            <div
              key={item.key}
              id={`msg-row-${msg.id}`}
              className={`flex flex-col ${isMine ? 'items-end' : 'items-start'} ${
                item.isFirstInRun ? 'mt-2' : 'mt-0.5'
              } group`}
            >
              <div
                onClick={(e) => {
                  e.stopPropagation();
                }}
                className={`relative max-w-[84%] sm:max-w-[68%] lg:max-w-[60%] rounded-xl px-3 py-1.5 text-[14.5px] shadow-[0_1px_0.5px_rgba(11,20,26,0.13)] transition-all ${
                  isMine
                    ? `bg-[#D9FDD3] dark:bg-[#005C4B] text-[#111B21] dark:text-[#E9EDEF] ${
                        item.isFirstInRun ? 'rounded-tr-none' : ''
                      }`
                    : `bg-white dark:bg-[#202C33] text-[#111B21] dark:text-[#E9EDEF] ${
                        item.isFirstInRun ? 'rounded-tl-none' : ''
                      }`
                } ${isHighlighted ? 'ring-2 ring-[#00A884]' : ''}`}
              >
                {/* Top corner speech tail on first bubble of consecutive sender group */}
                {item.isFirstInRun && (
                  <span
                    aria-hidden="true"
                    className={`absolute top-0 ${
                      isMine
                        ? '-right-2 text-[#D9FDD3] dark:text-[#005C4B]'
                        : '-left-2 text-white dark:text-[#202C33]'
                    }`}
                  >
                    <svg width="8" height="13" viewBox="0 0 8 13" className="fill-current block">
                      {isMine ? (
                        <path d="M5.188 1H0v11.193l6.467-8.625C7.526 2.156 6.958 1 5.188 1z" />
                      ) : (
                        <path d="M2.812 1H8v11.193L1.533 3.568C.474 2.156 1.042 1 2.812 1z" />
                      )}
                    </svg>
                  </span>
                )}

                {/* Subtle Message Action Chevron Trigger */}
                {!msg.deletedForEveryone && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveActionMsgId((prev) => (prev === msg.id ? null : msg.id));
                    }}
                    className={`absolute top-1 right-1 z-10 w-6 h-6 rounded-full flex items-center justify-center transition-opacity ${
                      activeActionMsgId === msg.id
                        ? 'opacity-100 bg-black/10 dark:bg-white/10'
                        : 'opacity-50 md:opacity-0 md:group-hover:opacity-100 hover:bg-black/10 dark:hover:bg-white/10'
                    }`}
                    aria-label="Message actions"
                  >
                    <ChevronDown className="w-3.5 h-3.5 text-[#54656F] dark:text-[#CFD8DC]" />
                  </button>
                )}

                {/* Group sender name */}
                {!isMine && inboxEntry.type === 'group' && (
                  <p className="text-[12px] font-semibold text-[#008069] dark:text-[#00A884] mb-0.5 pr-5">
                    {msg.senderName}
                  </p>
                )}

                {/* Forwarded badge */}
                {msg.forwarded && !msg.deletedForEveryone && (
                  <p className="flex items-center gap-1 text-[11px] italic text-[#667781] dark:text-[#8696A0] mb-0.5 pr-5">
                    <Forward className="w-3 h-3" />
                    <span>Forwarded</span>
                  </p>
                )}

                {/* Reply preview block */}
                {msg.replyPreview && !msg.deletedForEveryone && (
                  <button
                    type="button"
                    onClick={() => jumpToMessage(msg.replyToId)}
                    className="w-full text-left mb-1.5 px-2.5 py-1.5 rounded-lg bg-black/[0.045] dark:bg-black/25 border border-black/[0.08] dark:border-white/10 text-xs hover:brightness-95 transition"
                  >
                    <p className="truncate text-[#54656F] dark:text-[#CFD8DC]">{msg.replyPreview}</p>
                  </button>
                )}

                {/* Deleted Placeholder matching screenshot */}
                {msg.deletedForEveryone ? (
                  <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-0.5 py-0.5">
                    <p className="flex items-center gap-1.5 italic text-[#54656F] dark:text-[#99A8B0] text-[13.5px]">
                      <Ban className="w-3.5 h-3.5 shrink-0 opacity-75" />
                      <span>{displayText}</span>
                    </p>
                    {metaRow}
                  </div>
                ) : msg.viewOnce ? (
                  <>
                    <div className="py-1 pr-4">
                      {msg.viewOnceConsumed ? (
                        <div className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg bg-black/[0.04] dark:bg-black/20 text-xs text-[#667781] dark:text-[#99A8B0] italic">
                          <span className="w-5 h-5 rounded-full border border-dashed border-current flex items-center justify-center text-[10px] font-bold">
                            1
                          </span>
                          <span>
                            {msg.type === 'video'
                              ? 'View Once Video'
                              : msg.type === 'voice' || msg.type === 'audio'
                                ? 'View Once Voice'
                                : 'View Once Photo'}{' '}
                            · {t(language, 'viewOnceOpened')}
                          </span>
                        </div>
                      ) : isMine ? (
                        <div className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg bg-black/[0.04] dark:bg-black/20 text-xs text-[#008069] dark:text-[#00A884] font-medium">
                          <span className="w-5 h-5 rounded-full border-2 border-[#00A884] flex items-center justify-center text-[10px] font-bold">
                            1
                          </span>
                          <span>
                            {msg.type === 'video'
                              ? 'View Once Video sent'
                              : msg.type === 'voice' || msg.type === 'audio'
                                ? 'View Once Voice sent'
                                : 'View Once Photo sent'}
                          </span>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={viewOnceLoadingId === msg.id}
                          onClick={() => handleOpenViewOnce(msg)}
                          className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-[#00A884]/12 hover:bg-[#00A884]/20 border border-[#00A884]/30 text-xs font-semibold text-[#008069] dark:text-[#00A884] transition"
                        >
                          <span className="w-5 h-5 rounded-full bg-[#00A884] text-white flex items-center justify-center text-[10px] font-bold">
                            1
                          </span>
                          <span>
                            {viewOnceLoadingId === msg.id
                              ? 'Opening...'
                              : msg.type === 'video'
                                ? 'Video · Tap to view once'
                                : msg.type === 'voice' || msg.type === 'audio'
                                  ? 'Voice message · Tap to listen once'
                                  : 'Photo · Tap to view once'}
                          </span>
                        </button>
                      )}
                    </div>
                    <div className="flex items-center justify-end mt-0.5">{metaRow}</div>
                  </>
                ) : (
                  <>
                    {/* Media Content */}
                    {msg.type === 'image' && msg.mediaUrl && (
                      brokenImageIds[msg.id] ? (
                        <div className="mb-1 rounded-lg border border-amber-300/60 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/30 px-3 py-2.5 flex items-center justify-between gap-2 text-xs">
                          <span className="truncate text-amber-800 dark:text-amber-200">
                            Photo unavailable ({msg.mediaName || 'image'})
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setBrokenImageIds((prev) => ({ ...prev, [msg.id]: false }));
                              setMediaRetryNonce((prev) => ({
                                ...prev,
                                [msg.id]: (prev[msg.id] || 0) + 1,
                              }));
                            }}
                            className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-600 text-white font-semibold"
                          >
                            <RotateCcw className="w-3 h-3" /> Retry
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setLightboxUrl(msg.mediaUrl!)}
                          className="block mb-1 rounded-lg overflow-hidden"
                        >
                          <img
                            key={`${msg.id}_${mediaRetryNonce[msg.id] || 0}`}
                            src={msg.mediaUrl}
                            alt={msg.mediaName || 'Photo'}
                            referrerPolicy="no-referrer"
                            onError={() =>
                              setBrokenImageIds((prev) => ({ ...prev, [msg.id]: true }))
                            }
                            className="max-h-72 w-auto object-cover rounded-lg"
                          />
                        </button>
                      )
                    )}

                    {msg.type === 'video' && msg.mediaUrl && (
                      isVideoNoteMessage(msg) ? (
                        <VideoNoteBubble
                          mediaUrl={msg.mediaUrl}
                          durationSec={msg.audioDuration}
                          isMine={isMine}
                        />
                      ) : (
                        <div className="mb-1 space-y-1">
                          {brokenVideoIds[msg.id] ? (
                            <div className="rounded-lg bg-slate-900 text-slate-200 border border-slate-700 px-3.5 py-4 flex flex-col items-center justify-center gap-2 text-center min-w-[220px]">
                              <Film className="w-6 h-6 text-amber-400" />
                              <p className="text-[11px] leading-snug text-slate-300">
                                Video unavailable inline (file expired on server or format not supported).
                              </p>
                              <button
                                type="button"
                                onClick={() => {
                                  setBrokenVideoIds((prev) => ({ ...prev, [msg.id]: false }));
                                  setMediaRetryNonce((prev) => ({
                                    ...prev,
                                    [msg.id]: (prev[msg.id] || 0) + 1,
                                  }));
                                }}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold"
                              >
                                <RotateCcw className="w-3 h-3" /> Retry video
                              </button>
                            </div>
                          ) : (
                            <video
                              key={`${msg.id}_${mediaRetryNonce[msg.id] || 0}`}
                              src={msg.mediaUrl}
                              controls
                              playsInline
                              preload="metadata"
                              onError={() =>
                                setBrokenVideoIds((prev) => ({ ...prev, [msg.id]: true }))
                              }
                              className="max-h-72 rounded-lg w-full bg-black"
                            />
                          )}
                          {onOpenInVideoPlayer && (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenInVideoPlayer({
                                  url: msg.mediaUrl!,
                                  fileName: msg.mediaName || `chat_video_${msg.id}.mp4`,
                                })
                              }
                              className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:underline"
                            >
                              <Play className="w-3 h-3" />
                              <span>Open in WAQAS VIDEO PLAYER</span>
                            </button>
                          )}
                        </div>
                      )
                    )}

                    {(msg.type === 'voice' || msg.type === 'audio') && msg.mediaUrl && (
                      <div className="flex items-center gap-2.5 min-w-[210px] py-1 pr-4">
                        <button
                          type="button"
                          onClick={() => toggleVoicePlayback(msg)}
                          className="w-9 h-9 rounded-full bg-[#00A884] text-white flex items-center justify-center shrink-0 shadow-xs"
                          aria-label={playingVoiceId === msg.id ? 'Pause voice message' : 'Play voice message'}
                        >
                          {playingVoiceId === msg.id ? (
                            <Pause className="w-4 h-4" />
                          ) : (
                            <Play className="w-4 h-4 ml-0.5" />
                          )}
                        </button>
                        <div className="flex-1 space-y-1">
                          <div className="h-1.5 rounded-full overflow-hidden bg-black/10 dark:bg-white/15">
                            <div
                              className="h-full bg-[#00A884] transition-all"
                              style={{ width: `${voiceProgress[msg.id] || 0}%` }}
                            />
                          </div>
                          <div className="flex items-center justify-between text-[10.5px] text-[#667781] dark:text-[#99A8B0] tabular-nums">
                            <span>{formatDuration(msg.audioDuration)}</span>
                            <button
                              type="button"
                              onClick={() => {
                                const next = voiceSpeed === 1 ? 1.5 : voiceSpeed === 1.5 ? 2 : 1;
                                setVoiceSpeed(next);
                                if (audioElRef.current) audioElRef.current.playbackRate = next;
                              }}
                              className="font-mono font-semibold hover:underline"
                            >
                              {voiceSpeed}x
                            </button>
                          </div>
                        </div>
                      </div>
                    )}

                    {msg.type === 'file' && msg.mediaUrl && (
                      <div className="flex items-center gap-2.5 p-2 rounded-lg bg-black/[0.04] dark:bg-black/20 border border-black/[0.06] dark:border-white/10 mb-1 pr-5">
                        <FileText className="w-7 h-7 shrink-0 text-[#00A884]" />
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-medium truncate">{msg.mediaName || 'Document'}</p>
                          <p className="text-[10.5px] text-[#667781] dark:text-[#99A8B0] tabular-nums">
                            {formatBytes(msg.mediaSize)}
                            {downloadProgress[msg.id] ? ` · ${downloadProgress[msg.id]}%` : ''}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            downloadMediaWithProgress(
                              msg.mediaUrl!,
                              msg.mediaName || 'file',
                              (pct) => setDownloadProgress((p) => ({ ...p, [msg.id]: pct }))
                            )
                          }
                          className="p-2 rounded-lg hover:bg-black/10"
                          title="Download"
                        >
                          <Download className="w-4 h-4" />
                        </button>
                      </div>
                    )}

                    {/* Text body + inline or bottom-right timestamp/ticks */}
                    {useInlineMeta ? (
                      <div className="flex flex-wrap items-end justify-end gap-x-2.5 gap-y-0.5 pr-4">
                        <p className="whitespace-pre-wrap break-words leading-snug text-left">
                          {displayText}
                        </p>
                        <span className="-mb-0.5">{metaRow}</span>
                      </div>
                    ) : (
                      <>
                        {msg.type === 'text' && (
                          <p className="whitespace-pre-wrap break-words leading-snug pr-5">
                            {displayText}
                          </p>
                        )}
                        <div className="flex items-center justify-end mt-0.5">{metaRow}</div>
                      </>
                    )}
                  </>
                )}

                {/* Reaction chips */}
                {reactionCounts.size > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {Array.from(reactionCounts.entries()).map(([emoji, count]) => (
                      <button
                        key={emoji}
                        type="button"
                        onClick={() =>
                          toggleMessageReaction(
                            convId,
                            msg.id,
                            msg.reactionEntries || [],
                            myProfile.uid,
                            emoji
                          )
                        }
                        className="px-1.5 py-0.5 rounded-full text-xs bg-white/95 dark:bg-[#182229] text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700 shadow-xs"
                      >
                        {emoji} {count > 1 ? count : ''}
                      </button>
                    ))}
                  </div>
                )}

                {/* Message Action Popover */}
                {activeActionMsgId === msg.id && (
                  <div className="mt-2 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#233138] text-slate-800 dark:text-slate-100 shadow-xl space-y-2 z-20">
                    <div className="flex items-center gap-1 pb-1.5 border-b border-slate-100 dark:border-slate-700">
                      {QUICK_REACTIONS.map((emoji) => (
                        <button
                          key={emoji}
                          type="button"
                          onClick={() => {
                            toggleMessageReaction(
                              convId,
                              msg.id,
                              msg.reactionEntries || [],
                              myProfile.uid,
                              emoji
                            );
                            setActiveActionMsgId(null);
                          }}
                          className="p-1.5 hover:bg-slate-100 dark:hover:bg-[#182229] rounded-lg text-base"
                        >
                          {emoji}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap gap-1 text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          setReplyTo(msg);
                          setActiveActionMsgId(null);
                          textareaRef.current?.focus();
                        }}
                        className="px-2.5 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-1"
                      >
                        <Reply className="w-3.5 h-3.5" /> {t(language, 'reply')}
                      </button>
                      {!msg.viewOnce && (
                        <button
                          type="button"
                          onClick={() => {
                            setForwardingMsg(msg);
                            setActiveActionMsgId(null);
                          }}
                          className="px-2.5 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-1"
                        >
                          <Forward className="w-3.5 h-3.5" /> {t(language, 'forward')}
                        </button>
                      )}
                      {!msg.viewOnce && (
                        <button
                          type="button"
                          onClick={() => {
                            const allowedType =
                              msg.type === 'image' ||
                              msg.type === 'video' ||
                              msg.type === 'voice' ||
                              msg.type === 'audio' ||
                              msg.type === 'file'
                                ? msg.type
                                : 'text';
                            setWhatsAppSharePayload({
                              type: allowedType,
                              text: msg.type === 'text' ? displayText : '',
                              mediaUrl: msg.mediaUrl,
                              mediaName: msg.mediaName,
                              mediaMime: msg.mediaMime,
                            });
                            setActiveActionMsgId(null);
                          }}
                          className="px-2.5 py-1.5 rounded-lg hover:bg-emerald-50 dark:hover:bg-emerald-950/40 text-[#00A884] flex items-center gap-1"
                        >
                          <MessageCircle className="w-3.5 h-3.5" /> WhatsApp
                        </button>
                      )}
                      {msg.type === 'text' && (
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard?.writeText(displayText);
                            setActiveActionMsgId(null);
                          }}
                          className="px-2.5 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-1"
                        >
                          <Copy className="w-3.5 h-3.5" /> {t(language, 'copy')}
                        </button>
                      )}
                      {isMine && msg.type === 'text' && (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingMsg(msg);
                            setDraft(displayText);
                            setActiveActionMsgId(null);
                            textareaRef.current?.focus();
                          }}
                          className="px-2.5 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-1"
                        >
                          <Edit3 className="w-3.5 h-3.5" /> {t(language, 'edit')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setDeleteError('');
                          setDeleteTargetMsg(msg);
                          setActiveActionMsgId(null);
                        }}
                        className="px-2.5 py-1.5 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 dark:text-rose-400 flex items-center gap-1"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> Delete
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {/* Upload Progress / Retry Bar */}
      {uploadState && (
        <div className="mx-3 mb-1.5 px-3.5 py-2 rounded-xl bg-white/95 dark:bg-[#202C33] border border-slate-200 dark:border-slate-700 shadow-sm flex items-start justify-between gap-2.5 text-xs">
          <div className="min-w-0 flex-1">
            <p
              className={`font-medium ${
                uploadState.error
                  ? 'text-rose-700 dark:text-rose-300 break-words leading-snug'
                  : 'truncate text-slate-800 dark:text-slate-100'
              }`}
            >
              {uploadState.error
                ? `Failed: ${uploadState.file.name} (${uploadState.error})`
                : `Uploading ${uploadState.file.name} (${uploadState.progress}%${
                    typeof uploadState.bytesTransferred === 'number' && uploadState.file.size > 1024 * 1024
                      ? ` · ${formatBytes(uploadState.bytesTransferred)} / ${formatBytes(uploadState.file.size)}`
                      : ''
                  })`}
            </p>
            {!uploadState.error && (
              <div className="h-1.5 bg-slate-200 dark:bg-slate-700 rounded-full mt-1 overflow-hidden">
                <div
                  className="h-full bg-[#00A884] transition-all"
                  style={{ width: `${uploadState.progress}%` }}
                />
              </div>
            )}
          </div>
          {uploadState.error ? (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => startFileUpload(uploadState.file)}
                className="px-2.5 py-1 rounded-lg bg-[#00A884] text-white flex items-center gap-1"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Retry
              </button>
              <button
                type="button"
                onClick={() => setUploadState(null)}
                className="p-1 rounded-lg border border-slate-300 dark:border-slate-600 text-slate-500 hover:text-slate-800 dark:hover:text-white"
                aria-label="Dismiss upload error"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                uploadState.handle.cancel();
                setUploadState(null);
              }}
              className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-600 shrink-0"
            >
              Cancel
            </button>
          )}
        </div>
      )}

      {/* Reply / Edit Banner */}
      {(replyTo || editingMsg) && (
        <div className="mx-3 mb-1 px-3.5 py-2 rounded-2xl bg-white/95 dark:bg-[#202C33] border border-slate-200/80 dark:border-slate-700 shadow-sm flex items-center justify-between text-xs">
          <div className="min-w-0 pr-2">
            <p className="font-semibold text-[#00A884]">
              {editingMsg ? 'Editing message' : `Replying to ${replyTo?.senderName}`}
            </p>
            <p className="truncate text-slate-600 dark:text-slate-300">
              {editingMsg ? getDisplayText(editingMsg) : replyTo ? getDisplayText(replyTo) : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setReplyTo(null);
              setEditingMsg(null);
              setDraft('');
            }}
            className="p-1.5 rounded-full hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-500"
            aria-label="Cancel reply or edit"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Voice Recording Preview Bar */}
      {recordedPreview && (
        <div className="mx-3 mb-1.5 px-3.5 py-2 rounded-2xl bg-white/95 dark:bg-[#202C33] border border-slate-200 dark:border-slate-700 shadow-md flex items-center justify-between gap-2">
          <audio src={recordedPreview.url} controls className="h-9 flex-1 min-w-0" />
          <button
            type="button"
            onClick={() => setViewOnceArmed((v) => !v)}
            className={`w-8 h-8 rounded-full text-xs font-bold border flex items-center justify-center shrink-0 transition ${
              viewOnceArmed
                ? 'bg-[#00A884] text-white border-[#00A884]'
                : 'border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300'
            }`}
            title="Send voice message as View Once"
            aria-label="Toggle View Once for voice message"
          >
            1
          </button>
          <button
            type="button"
            onClick={() => {
              URL.revokeObjectURL(recordedPreview.url);
              setRecordedPreview(null);
            }}
            className="p-2 rounded-full border border-slate-300 dark:border-slate-600 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30"
            title="Discard recording"
            aria-label="Discard recording"
          >
            <Trash2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={sendRecordedVoice}
            className="px-3.5 py-2 rounded-full bg-[#00A884] hover:bg-[#009675] text-white text-xs font-semibold flex items-center gap-1.5"
          >
            <Send className="w-3.5 h-3.5" />
            <span>{t(language, 'send')}</span>
          </button>
        </div>
      )}

      {/* Hidden File Inputs for Attachments */}
      <input
        ref={mediaInputRef}
        type="file"
        accept="image/*,video/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) startFileUpload(file);
          e.target.value = '';
        }}
      />
      <input
        ref={docInputRef}
        type="file"
        accept=".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.zip,audio/*,image/*,video/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) startFileUpload(file);
          e.target.value = '';
        }}
      />

      {/* View Once Armed Notice */}
      {canPost && viewOnceArmed && !recordedPreview && (
        <div className="mx-3 mb-1 px-3 py-1.5 rounded-xl bg-[#00A884]/12 border border-[#00A884]/30 flex items-center justify-between text-[11px] text-[#008069] dark:text-[#00A884]">
          <span className="font-medium">
            <strong>View Once active:</strong> Next photo, video, or voice message can be opened once by the recipient.
          </span>
          <button
            type="button"
            onClick={() => setViewOnceArmed(false)}
            className="p-0.5 hover:opacity-75"
            aria-label="Disable View Once"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Bottom Message Composer (Fixed at bottom, matches screenshot layout) */}
      {!canPost ? (
        <div className="mx-3 mb-3 px-4 py-2.5 rounded-2xl bg-white/95 dark:bg-[#202C33] border border-slate-200 dark:border-slate-700 text-center text-xs text-slate-600 dark:text-slate-300 shrink-0 shadow-xs flex flex-wrap items-center justify-center gap-2">
          <span>
            {isBlocked
              ? 'You blocked this contact. Unblock to send messages or call.'
              : isBlockedByPeer
                ? 'You cannot send messages or call this user.'
                : 'Only group administrators can send messages in this group.'}
          </span>
          {isBlocked && peerProfile && onToggleBlockPeer && (
            <button
              type="button"
              onClick={() => onToggleBlockPeer(peerProfile)}
              className="px-3 py-1 rounded-lg bg-[#00A884] text-white text-[11px] font-semibold"
            >
              {t(language, 'unblockUser')}
            </button>
          )}
        </div>
      ) : (
        <form
          onSubmit={handleSendText}
          className="relative px-2 sm:px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] flex items-end gap-2 shrink-0 z-20"
        >
          {/* Expanded Emoji Picker Popover */}
          {showEmojiPicker && (
            <div className="absolute bottom-16 left-2 sm:left-3 w-72 p-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#233138] shadow-xl grid grid-cols-8 gap-1 z-30">
              {EMOJI_PALETTE.map((e) => (
                <button
                  key={e}
                  type="button"
                  onClick={() => {
                    setDraft((d) => d + e);
                    textareaRef.current?.focus();
                  }}
                  className="h-8 w-8 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-[#182229] rounded-lg text-lg"
                >
                  {e}
                </button>
              ))}
            </div>
          )}

          {/* White Pill Composer Bar (Emoji · Input · Attachment · Camera) */}
          <div className="flex-1 flex items-end gap-0.5 sm:gap-1 rounded-[26px] bg-white dark:bg-[#202C33] px-1.5 py-1 shadow-[0_1px_2px_rgba(11,20,26,0.14)] border border-black/[0.04] dark:border-white/[0.05] min-w-0">
            <button
              type="button"
              onClick={() => {
                setShowEmojiPicker((v) => !v);
                setShowAttachMenu(false);
              }}
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full hover:bg-slate-100 dark:hover:bg-slate-700/60 text-[#54656F] dark:text-[#8696A0] shrink-0"
              title="Emoji"
              aria-label="Emoji"
            >
              <Smile className="w-[22px] h-[22px]" />
            </button>

            {isRecording ? (
              <div className="flex-1 flex items-center justify-between px-2 py-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse shrink-0" />
                  <span className="text-sm font-semibold text-rose-600 dark:text-rose-400 tabular-nums">
                    {formatDuration(recordSeconds)}
                  </span>
                  <span className="text-xs text-slate-500 dark:text-slate-400 truncate hidden sm:inline">
                    Recording voice message...
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => stopRecording('cancel')}
                    className="px-2.5 py-1 rounded-full text-xs font-medium text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => stopRecording('preview')}
                    className="p-1.5 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-100"
                    title="Stop & preview"
                    aria-label="Stop and preview voice message"
                  >
                    <Square className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ) : (
              <>
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={draft}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    emitTyping(e.target.value.length > 0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) {
                      e.preventDefault();
                      handleSendText();
                    }
                  }}
                  placeholder={language === 'ur' ? t(language, 'typeMessage') : 'Message'}
                  className="flex-1 min-w-0 max-h-28 resize-none bg-transparent py-2 px-1 text-[15px] leading-snug text-[#111B21] dark:text-[#E9EDEF] placeholder:text-[#667781] dark:placeholder:text-[#8696A0] focus:outline-none overflow-y-auto"
                />

                {/* Attachment trigger + compact picker */}
                <div className="relative shrink-0" ref={attachContainerRef}>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachMenu((v) => !v);
                      setShowEmojiPicker(false);
                    }}
                    className="min-h-[40px] min-w-[38px] flex items-center justify-center rounded-full hover:bg-slate-100 dark:hover:bg-slate-700/60 text-[#54656F] dark:text-[#8696A0]"
                    title="Attach file"
                    aria-label="Attach photo, video, or document"
                  >
                    <Paperclip className="w-[21px] h-[21px] -rotate-45" />
                  </button>

                  {showAttachMenu && (
                    <div className="absolute bottom-12 right-0 w-44 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#233138] shadow-xl py-1.5 z-30 text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          setShowAttachMenu(false);
                          mediaInputRef.current?.click();
                        }}
                        className="w-full px-3.5 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
                      >
                        <ImageIcon className="w-4 h-4 text-emerald-600" />
                        <span>Photo & Video</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setShowAttachMenu(false);
                          docInputRef.current?.click();
                        }}
                        className="w-full px-3.5 py-2.5 text-left hover:bg-slate-100 dark:hover:bg-[#182229] flex items-center gap-2.5"
                      >
                        <FileText className="w-4 h-4 text-sky-600" />
                        <span>Document / Audio</span>
                      </button>
                    </div>
                  )}
                </div>

                {/* View Once ("1") toggle button for next photo/video/voice */}
                {!draft.trim() && (
                  <button
                    type="button"
                    onClick={() => setViewOnceArmed((v) => !v)}
                    className={`min-h-[34px] min-w-[34px] mx-0.5 rounded-full text-xs font-bold border flex items-center justify-center shrink-0 transition ${
                      viewOnceArmed
                        ? 'bg-[#00A884] text-white border-[#00A884]'
                        : 'border-slate-300 dark:border-slate-600 text-[#54656F] dark:text-[#8696A0] hover:bg-slate-100 dark:hover:bg-slate-700/60'
                    }`}
                    title="View Once (Photo, Video, Voice)"
                    aria-label="Toggle View Once media"
                  >
                    1
                  </button>
                )}

                {/* Video Note (circular message) button */}
                {!draft.trim() && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowEmojiPicker(false);
                      setShowAttachMenu(false);
                      setShowVideoNoteRecorder(true);
                    }}
                    className="min-h-[40px] min-w-[36px] flex items-center justify-center rounded-full hover:bg-slate-100 dark:hover:bg-slate-700/60 text-[#54656F] dark:text-[#8696A0] shrink-0"
                    title="Record video message"
                    aria-label="Record video message"
                  >
                    <Video className="w-[21px] h-[21px]" />
                  </button>
                )}

                {/* Camera button */}
                {!draft.trim() && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowEmojiPicker(false);
                      setShowAttachMenu(false);
                      setShowCameraModal(true);
                    }}
                    className="min-h-[40px] min-w-[38px] flex items-center justify-center rounded-full hover:bg-slate-100 dark:hover:bg-slate-700/60 text-[#54656F] dark:text-[#8696A0] shrink-0"
                    title="Camera"
                    aria-label="Open camera"
                  >
                    <Camera className="w-[21px] h-[21px]" />
                  </button>
                )}
              </>
            )}
          </div>

          {/* Green Circular Mic / Send Action Button */}
          {isRecording ? (
            <button
              type="button"
              onClick={() => stopRecording('send')}
              className="w-12 h-12 rounded-full bg-[#00A884] hover:bg-[#009675] active:scale-95 text-white shadow-md flex items-center justify-center shrink-0 transition-transform"
              title="Send voice message"
              aria-label="Send voice message"
            >
              <Send className="w-5 h-5" />
            </button>
          ) : draft.trim() || editingMsg ? (
            <button
              type="submit"
              className="w-12 h-12 rounded-full bg-[#00A884] hover:bg-[#009675] active:scale-95 text-white shadow-md flex items-center justify-center shrink-0 transition-transform"
              aria-label={t(language, 'send')}
              title={t(language, 'send')}
            >
              <Send className="w-5 h-5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={handleStartRecording}
              className="w-12 h-12 rounded-full bg-[#00A884] hover:bg-[#009675] active:scale-95 text-white shadow-md flex items-center justify-center shrink-0 transition-transform"
              title="Record voice message"
              aria-label="Record voice message"
            >
              <Mic className="w-5 h-5" />
            </button>
          )}
        </form>
      )}

      {/* Image Lightbox */}
      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 bg-black/90 flex flex-col items-center justify-center p-4"
        >
          <button
            type="button"
            onClick={() => setLightboxUrl(null)}
            className="self-end mb-3 p-2 rounded-full bg-white/15 text-white hover:bg-white/25"
            aria-label="Close preview"
          >
            <X className="w-5 h-5" />
          </button>
          <img
            src={lightboxUrl}
            alt="Preview"
            referrerPolicy="no-referrer"
            className="max-w-full max-h-[85vh] rounded-xl object-contain"
          />
        </div>
      )}

      {/* Camera Capture Modal */}
      {showCameraModal && (
        <CameraCaptureModal
          onClose={() => setShowCameraModal(false)}
          onCaptureFile={(file) => startFileUpload(file)}
        />
      )}

      {/* Chat Wallpaper Picker Modal */}
      {showWallpaperModal && (
        <WallpaperPickerModal
          uid={myProfile.uid}
          convId={convId}
          convTitle={inboxEntry.title}
          theme={theme}
          onClose={() => setShowWallpaperModal(false)}
        />
      )}

      {/* Honest Encryption Verification Modal */}
      {showEncryptionModal && (
        <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-full bg-emerald-100 dark:bg-emerald-950 text-[#00A884] flex items-center justify-center">
                  <ShieldCheck className="w-5 h-5" />
                </div>
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                  {hasVerifiedE2ee ? 'End-to-End Encryption' : 'Chat Privacy & Security'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowEncryptionModal(false)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {hasVerifiedE2ee ? (
                <>
                  <p>
                    1-to-1 text messages between you and <strong>{inboxEntry.title}</strong> are encrypted locally in your browser using <strong>ECDH P-256</strong> key exchange and <strong>AES-GCM-256</strong> before leaving your device.
                  </p>
                  <p>
                    Your private key remains stored locally in browser IndexedDB and is never uploaded to Firestore or the WAQAS CHAT server.
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Note: Media attachments, voice recordings, and group chats use authenticated member access and encrypted TLS transport rather than per-message ECDH payloads.
                  </p>
                </>
              ) : (
                <>
                  <p>
                    {inboxEntry.type === 'group'
                      ? 'Group conversations use authenticated member-only Firestore rules and TLS transport encryption.'
                      : '1-to-1 text messages upgrade automatically to ECDH P-256 + AES-GCM-256 encryption once both accounts have active browser encryption keys. Until then, messages are protected by authenticated member-only access and TLS transport.'}
                  </p>
                </>
              )}
            </div>

            <button
              type="button"
              onClick={() => setShowEncryptionModal(false)}
              className="w-full py-2.5 rounded-xl bg-[#00A884] hover:bg-[#009675] text-white text-xs font-semibold"
            >
              OK
            </button>
          </div>
        </div>
      )}

      {/* Forward Message Modal */}
      {forwardingMsg && (
        <div className="fixed inset-0 z-50 bg-black/55 flex items-center justify-center p-4">
          <div className="max-w-sm w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-sm">Forward Message To</h3>
              <button type="button" onClick={() => setForwardingMsg(null)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {allInboxEntries.map((entry) => (
                <button
                  key={entry.convId}
                  type="button"
                  onClick={() => handleForwardTo(entry)}
                  className="w-full py-2.5 px-2 text-left text-sm hover:bg-emerald-50 dark:hover:bg-slate-800 rounded-lg flex items-center justify-between"
                >
                  <span className="truncate font-medium">{entry.title}</span>
                  <Forward className="w-4 h-4 text-[#00A884]" />
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Dialog */}
      {deleteTargetMsg && (
        <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="max-w-sm w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 shadow-2xl space-y-4">
            <div className="space-y-1">
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                {t(language, 'deleteMessageTitle')}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Choose how you want to delete this message. Deletion updates Cloud Firestore in real time.
              </p>
            </div>

            {deleteError && (
              <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
                {deleteError}
              </div>
            )}

            <div className="flex flex-col gap-2">
              {(() => {
                const isSender = deleteTargetMsg.senderId === myProfile.uid;
                const createdMs = getTimestampMs(deleteTargetMsg.createdAt) ?? Date.now();
                const withinLimit =
                  isSender &&
                  !deleteTargetMsg.deletedForEveryone &&
                  Date.now() - createdMs < 15 * 60 * 1000;
                return withinLimit ? (
                  <button
                    type="button"
                    disabled={deleteBusy}
                    onClick={async () => {
                      setDeleteBusy(true);
                      setDeleteError('');
                      try {
                        await deleteMessageForEveryone(
                          convId,
                          deleteTargetMsg.id,
                          deleteTargetMsg.mediaUrl
                        );
                        setDeleteTargetMsg(null);
                      } catch (err) {
                        setDeleteError(formatAppError(err, 'firestore'));
                      } finally {
                        setDeleteBusy(false);
                      }
                    }}
                    className="w-full py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white text-xs font-semibold"
                  >
                    {deleteBusy ? 'Deleting...' : t(language, 'deleteForEveryone')}
                  </button>
                ) : null;
              })()}

              <button
                type="button"
                disabled={deleteBusy}
                onClick={async () => {
                  setDeleteBusy(true);
                  setDeleteError('');
                  try {
                    await deleteMessageForMe(
                      convId,
                      deleteTargetMsg.id,
                      deleteTargetMsg.deletedForIds || [],
                      myProfile.uid
                    );
                    setDeleteTargetMsg(null);
                  } catch (err) {
                    setDeleteError(formatAppError(err, 'firestore'));
                  } finally {
                    setDeleteBusy(false);
                  }
                }}
                className="w-full py-2.5 px-4 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-60 text-xs font-semibold"
              >
                {deleteBusy ? 'Deleting...' : t(language, 'deleteForMe')}
              </button>

              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => {
                  setDeleteError('');
                  setDeleteTargetMsg(null);
                }}
                className="w-full py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                {t(language, 'cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete All Messages Confirmation Modal */}
      {showClearAllModal && (
        <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="max-w-sm w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 shadow-2xl space-y-4">
            <div className="space-y-1.5">
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                {t(language, 'deleteAllMessagesTitle')}
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                {t(language, 'deleteAllMessagesDesc')}
              </p>
            </div>

            {clearAllError && (
              <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
                {clearAllError}
              </div>
            )}

            <label className="flex items-start gap-2 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={alsoDeleteRecent}
                onChange={(e) => setAlsoDeleteRecent(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                Also unsend my recent messages (&lt;15 min) for everyone in this chat
              </span>
            </label>

            <div className="flex flex-col gap-2">
              <button
                type="button"
                disabled={clearAllBusy}
                onClick={async () => {
                  setClearAllBusy(true);
                  setClearAllError('');
                  try {
                    const lastMsg = messages[messages.length - 1];
                    const knownLatestMs = lastMsg ? getTimestampMs(lastMsg.createdAt) ?? undefined : undefined;
                    if (alsoDeleteRecent) {
                      await deleteMyRecentMessagesForEveryone(convId, myProfile.uid);
                    }
                    const clearedTs = await clearAllMessagesForMe(
                      myProfile.uid,
                      convId,
                      knownLatestMs
                    );
                    setOptimisticClearedMap((prev) => ({ ...prev, [convId]: clearedTs }));
                    setPendingMessages((prev) => prev.filter((p) => p.convId !== convId));
                    setReplyTo(null);
                    setEditingMsg(null);
                    setShowClearAllModal(false);
                    setStatusNotice('All messages in this chat were cleared for you.');
                  } catch (err) {
                    setClearAllError(formatAppError(err, 'firestore'));
                  } finally {
                    setClearAllBusy(false);
                  }
                }}
                className="w-full py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white text-xs font-semibold"
              >
                {clearAllBusy ? 'Clearing...' : t(language, 'deleteAllForMe')}
              </button>

              <button
                type="button"
                disabled={clearAllBusy}
                onClick={() => {
                  setClearAllError('');
                  setShowClearAllModal(false);
                }}
                className="w-full py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                {t(language, 'cancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* View Once Fullscreen Viewer (media purged from Firestore & backend upon open) */}
      {viewOnceViewer && (
        <div className="fixed inset-0 z-50 bg-black/95 text-white flex flex-col justify-between p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span className="w-6 h-6 rounded-full bg-[#00A884] text-white text-xs font-bold flex items-center justify-center">
                1
              </span>
              <div>
                <p className="text-sm font-semibold">{viewOnceViewer.senderName}</p>
                <p className="text-[11px] text-slate-300">View Once · Disappears when closed</p>
              </div>
            </div>
            <button
              type="button"
              onClick={closeViewOnceViewer}
              className="p-2 rounded-full bg-white/15 hover:bg-white/25"
              aria-label="Close View Once"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="flex-1 flex items-center justify-center my-4 overflow-hidden">
            {viewOnceViewer.type === 'image' && (
              <img
                src={viewOnceViewer.blobUrl}
                alt={viewOnceViewer.mediaName || 'View Once'}
                className="max-w-full max-h-[75vh] object-contain rounded-xl select-none"
                onContextMenu={(e) => e.preventDefault()}
              />
            )}
            {viewOnceViewer.type === 'video' && (
              <video
                src={viewOnceViewer.blobUrl}
                controls
                autoPlay
                controlsList="nodownload"
                className="max-w-full max-h-[75vh] rounded-xl"
                onContextMenu={(e) => e.preventDefault()}
              />
            )}
            {(viewOnceViewer.type === 'voice' || viewOnceViewer.type === 'audio') && (
              <div className="w-full max-w-sm rounded-2xl bg-[#111B21] border border-slate-700 p-6 space-y-4 text-center">
                <div className="w-14 h-14 rounded-full bg-[#00A884] text-white mx-auto flex items-center justify-center font-bold text-lg">
                  1
                </div>
                <p className="text-sm font-semibold">View Once Voice Message</p>
                <audio
                  src={viewOnceViewer.blobUrl}
                  controls
                  autoPlay
                  controlsList="nodownload"
                  className="w-full"
                  onEnded={closeViewOnceViewer}
                />
              </div>
            )}
          </div>

          <p className="text-center text-[11px] text-slate-400">
            Access to this file has already been removed from the server. Note: Browser/PWA cannot block device screenshots or external camera capture.
          </p>
        </div>
      )}

      {/* WhatsApp-style Circular Video Message (Video Note) Recorder */}
      {showVideoNoteRecorder && (
        <VideoNoteRecorder
          language={language}
          onClose={() => setShowVideoNoteRecorder(false)}
          onSend={uploadAndSendVideoNoteBlob}
        />
      )}

      {/* Share Message / Media to WhatsApp Modal */}
      {whatsAppSharePayload && (
        <WhatsAppShareModal
          myUid={myProfile.uid}
          language={language}
          payload={whatsAppSharePayload}
          onClose={() => setWhatsAppSharePayload(null)}
        />
      )}
    </div>
  );
};
