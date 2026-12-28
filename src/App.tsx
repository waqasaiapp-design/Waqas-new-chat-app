import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signOut, User } from 'firebase/auth';
import {
  Activity,
  Archive,
  ArrowLeft,
  BadgeCheck,
  Clapperboard,
  Download,
  Film,
  Headphones,
  Image as ImageIcon,
  Link2,
  Loader2,
  Lock,
  Megaphone,
  MessageCircle,
  MessageSquare,
  Phone,
  Pin,
  Plus,
  Radio,
  Search,
  Settings,
  Share2,
  ShieldAlert,
  Unlock,
  Users,
  Wifi,
  X,
} from 'lucide-react';
import { AllVideoDownloaderPage } from './components/AllVideoDownloaderPage';
import { AudioPlayerPage } from './components/AudioPlayerPage';
import { AuthNotice, AuthView } from './components/AuthView';
import { ActiveCallSession, CallOverlay } from './components/CallOverlay';
import { CallsPanel } from './components/CallsPanel';
import { ChatThread } from './components/ChatThread';
import { ContactsPanel } from './components/ContactsPanel';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  ConversationInfoModal,
  JoinGroupModal,
  NewGroupModal,
} from './components/GroupModals';
import { NearbyChatPanel } from './components/NearbyChatPanel';
import { OnlineStatusPanel } from './components/OnlineStatusPanel';
import {
  CreatePinModal,
  PinLockOverlay,
  VerifyPinModal,
} from './components/PinLockOverlay';
import { ProfileSetupView } from './components/ProfileSetupView';
import { OfflineIndicator, PWAInstallButton, useSyncStatus } from './components/PWAControls';
import { PhotoGalleryPage } from './components/PhotoGalleryPage';
import { SettingsPanel, SettingsSection } from './components/SettingsPanel';
import { ChannelsPanel } from './components/ChannelsPanel';
import { UpdatesPanel } from './components/UpdatesPanel';
import { VideoPlayerPage } from './components/VideoPlayerPage';
import { WaqasSharePanel } from './components/WaqasSharePanel';
import { WhatsAppExternalThread } from './components/WhatsAppExternalThread';
import { WaqasAiThread } from './components/WaqasAiThread';
import { SocialVideoPlayerProvider } from './components/SocialVideoPlayerContext';
import { SocialVideoPlayerPage } from './components/SocialVideoPlayerPage';
import { subscribeAiConversations } from './lib/waqasAiService';
import {
  AiConversation,
  WAQAS_AI_CONTACT_AVATAR,
  WAQAS_AI_NAME,
  WAQAS_AI_SUBTITLE_EN,
  WAQAS_AI_SUBTITLE_UR,
} from './types/ai';
import {
  fetchWhatsAppConversations,
  linkExternalWhatsAppContact,
} from './lib/whatsappService';
import { formatWhatsAppPhone, normalizeWhatsAppPhone } from './lib/whatsappUtils';
import type { WhatsAppConversation } from './types/whatsapp';
import { t } from './i18n/translations';
import {
  addOrUpdateContact,
  createCallRecord,
  fetchAllowedContactViewerMap,
  getMyPrivateInfo,
  getMyProfile,
  isBlockedBetweenUsers,
  markConversationMessagesDelivered,
  registerOrTouchCurrentDevice,
  startDirectConversation,
  subscribeContacts,
  subscribeFriendRequests,
  subscribeFriends,
  subscribeInbox,
  subscribeLinkedDevices,
  subscribeUserProfile,
  syncAllowedViewersFromContacts,
  syncBlockedUsersFromContacts,
  syncMyActiveStatusesAudience,
  updateCallRecordStatus,
  updateInboxFlags,
  updatePrivatePreferences,
  updateUserPresenceTimestamp,
  updateUserProfile,
} from './lib/chatService';
import { parseDirectPeerUid } from './lib/statusVisibility';
import { ensureIdentityKeyPair } from './lib/crypto';
import { getCurrentDeviceMeta, MAX_LINKED_DEVICES } from './lib/deviceService';
import {
  auth,
  authPersistenceReady,
  ensureFreshVerifiedToken,
  formatAppError,
  isConnectivityOrOfflineError,
  isUserIdentityVerified,
  resolveVerifiedUserSession,
  withTimeout,
} from './lib/firebase';
import {
  clearCachedSessionOnSignOut,
  getLastSignedInUidHint,
  loadCachedAccount,
  loadCachedContacts,
  loadCachedInbox,
  loadCachedPeerProfiles,
  saveCachedAccount,
  saveCachedContacts,
  saveCachedInbox,
  saveCachedPeerProfiles,
  setLastSignedInUidHint,
  setSyncStatusPatch,
} from './lib/offlineStore';
import {
  flushOfflineOutbox,
  startOfflineSyncEngine,
  stopOfflineSyncEngine,
  updateSyncEngineProfile,
} from './lib/offlineSync';
import { presenceService } from './lib/presenceService';
import { canSeeUserProfilePhoto, resolveVisiblePresence } from './lib/presenceUtils';
import {
  playNotificationTone,
  registerWebPushNotifications,
  showServiceWorkerNotification,
  syncBlockedPeersToServer,
  syncPushPrefsToServiceWorker,
  triggerNotificationVibration,
} from './lib/pushService';
import { wsClient } from './lib/wsClient';
import {
  ContactRecord,
  Conversation,
  ConversationMember,
  FriendRecord,
  FriendRequestRecord,
  InboxEntry,
  Language,
  MainTab,
  ThemeMode,
  UserPrivateInfo,
  UserProfile,
} from './types/chat';

function toTimestampMs(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : 0;
  if (typeof (ts as { toMillis?: () => number })?.toMillis === 'function') {
    return (ts as { toMillis: () => number }).toMillis();
  }
  const d =
    typeof (ts as { toDate?: () => Date })?.toDate === 'function'
      ? (ts as { toDate: () => Date }).toDate()
      : new Date(ts as string);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

function formatInboxTime(ts: unknown): string {
  if (!ts) return '';
  const d =
    typeof (ts as { toDate?: () => Date })?.toDate === 'function'
      ? (ts as { toDate: () => Date }).toDate()
      : new Date(ts as string | number);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [authVerified, setAuthVerified] = useState(false);
  const [localBootReady, setLocalBootReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [cachedVerifiedUid, setCachedVerifiedUid] = useState<string | null>(null);
  const cachedVerifiedUidRef = useRef<string | null>(null);
  cachedVerifiedUidRef.current = cachedVerifiedUid;
  const [myProfile, setMyProfile] = useState<UserProfile | null>(() => {
    const uid = getLastSignedInUidHint();
    if (!uid) return null;
    try {
      const raw = localStorage.getItem(`waqas_cached_profile_${uid}`);
      return raw ? (JSON.parse(raw) as UserProfile) : null;
    } catch {
      return null;
    }
  });
  const [privateInfo, setPrivateInfo] = useState<UserPrivateInfo | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [profileLoadError, setProfileLoadError] = useState('');
  const [authNotice, setAuthNotice] = useState<AuthNotice | null>(null);
  const [bootSlow, setBootSlow] = useState(false);
  const syncStatus = useSyncStatus();

  const [language, setLanguage] = useState<Language>(() => {
    try {
      const saved = localStorage.getItem('waqas_lang');
      return saved === 'ur' ? 'ur' : 'en';
    } catch {
      return 'en';
    }
  });
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem('waqas_theme');
      return saved === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });
  const [pinUnlocked, setPinUnlocked] = useState(false);

  // Navigation & data
  const [activeTab, setActiveTab] = useState<MainTab>('chats');
  const [settingsInitialSection, setSettingsInitialSection] = useState<SettingsSection>('profile');
  const [inbox, setInbox] = useState<InboxEntry[]>([]);
  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [friends, setFriends] = useState<FriendRecord[]>([]);
  const [friendRequests, setFriendRequests] = useState<FriendRequestRecord[]>([]);
  const [chatSearch, setChatSearch] = useState('');
  const [chatFilter, setChatFilter] = useState<'all' | 'unread' | 'archived'>('all');
  const [selectedConvId, setSelectedConvId] = useState<string | null>(null);
  const [selectedAiChat, setSelectedAiChat] = useState(false);
  const [aiConversations, setAiConversations] = useState<AiConversation[]>([]);
  const [aiUnreadCount, setAiUnreadCount] = useState(0);
  const [waConversations, setWaConversations] = useState<WhatsAppConversation[]>([]);
  const [selectedWaId, setSelectedWaId] = useState<string | null>(null);
  const [waRefreshTick, setWaRefreshTick] = useState(0);
  const [showNewWaChat, setShowNewWaChat] = useState(false);
  const [newWaPhone, setNewWaPhone] = useState('');
  const [newWaName, setNewWaName] = useState('');
  const [newWaBusy, setNewWaBusy] = useState(false);
  const [newWaError, setNewWaError] = useState('');
  const [peerProfiles, setPeerProfiles] = useState<Record<string, UserProfile>>({});
  const [peerAllowedMap, setPeerAllowedMap] = useState<Record<string, boolean>>({});
  const [, setPresenceTick] = useState(0);

  // Chat Lock drawer & verification modals
  const [lockedDrawerUnlocked, setLockedDrawerUnlocked] = useState(false);
  const [viewingLockedDrawer, setViewingLockedDrawer] = useState(false);
  const [verifyPinModal, setVerifyPinModal] = useState<{
    title: string;
    description: string;
    onVerified: () => void | Promise<void>;
  } | null>(null);
  const [createPinForLock, setCreatePinForLock] = useState<{
    convId: string;
    title: string;
  } | null>(null);

  // Modals, Alerts & Call state
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [showJoinGroup, setShowJoinGroup] = useState(false);
  const [infoModal, setInfoModal] = useState<{
    conv: Conversation;
    members: ConversationMember[];
  } | null>(null);
  const [activeCall, setActiveCall] = useState<ActiveCallSession | null>(null);
  const [securityAlert, setSecurityAlert] = useState('');
  const [actionAlert, setActionAlert] = useState('');
  const [pendingOpenConvId, setPendingOpenConvId] = useState<string | null>(null);
  const [pendingChannelInvite, setPendingChannelInvite] = useState<string | null>(null);
  const [initialVideoRequest, setInitialVideoRequest] = useState<{
    url: string;
    fileName: string;
  } | null>(null);

  const [myAvatarErr, setMyAvatarErr] = useState(false);

  const handleSafeSignOutRef = useRef<(notice?: AuthNotice | null) => Promise<void>>(async () => {});
  const inboxRef = useRef<InboxEntry[]>([]);
  const activeCallRef = useRef<ActiveCallSession | null>(null);
  const privateInfoRef = useRef<UserPrivateInfo | null>(null);
  const pendingCallActionRef = useRef<{ callId: string; action: 'answer' | 'decline' } | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  const backgroundedAtRef = useRef<number | null>(null);

  useEffect(() => {
    inboxRef.current = inbox;
  }, [inbox]);

  useEffect(() => {
    activeCallRef.current = activeCall;
  }, [activeCall]);

  useEffect(() => {
    privateInfoRef.current = privateInfo;
  }, [privateInfo]);

  useEffect(() => {
    setMyAvatarErr(false);
  }, [myProfile?.photoUrl]);

  // Sync HTML dir/lang and dark class
  useEffect(() => {
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ur' ? 'rtl' : 'ltr';
    try {
      localStorage.setItem('waqas_lang', language);
    } catch {
      // ignore storage failure
    }
  }, [language]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem('waqas_theme', theme);
    } catch {
      // ignore storage failure
    }
  }, [theme]);

  const markAppUnlocked = useCallback((uid: string) => {
    const now = Date.now();
    lastActivityRef.current = now;
    try {
      localStorage.setItem(`waqas_unlocked_at_${uid}`, String(now));
      sessionStorage.setItem(`waqas_tab_unlocked_${uid}`, '1');
    } catch {
      // ignore storage failure
    }
    setPinUnlocked(true);
  }, []);

  const handleLockNow = useCallback(() => {
    const uid = myProfile?.uid || auth.currentUser?.uid;
    if (uid) {
      try {
        localStorage.removeItem(`waqas_unlocked_at_${uid}`);
        sessionStorage.removeItem(`waqas_tab_unlocked_${uid}`);
      } catch {
        // ignore
      }
    }
    setPinUnlocked(false);
  }, [myProfile?.uid]);

  const evaluateInitialLockState = useCallback(
    (uid: string, priv: UserPrivateInfo | null, opts?: { preserveIfUnlocked?: boolean }) => {
      if (!priv?.pinHash) {
        setPinUnlocked(true);
        return;
      }
      if (opts?.preserveIfUnlocked) {
        return;
      }
      const timeoutMs =
        typeof priv.autoLockTimeoutMs === 'number' ? priv.autoLockTimeoutMs : 300_000;
      const tabUnlocked = sessionStorage.getItem(`waqas_tab_unlocked_${uid}`) === '1';
      const lastUnlockMs = Number(localStorage.getItem(`waqas_unlocked_at_${uid}`) || 0);
      const stillValid =
        timeoutMs === 0 ? tabUnlocked : tabUnlocked || Date.now() - lastUnlockMs < timeoutMs;
      if (stillValid) {
        markAppUnlocked(uid);
      } else {
        setPinUnlocked(false);
      }
    },
    [markAppUnlocked]
  );

  const hydrateLocalAccount = useCallback(
    async (uid: string): Promise<UserProfile | null> => {
      const [acct, cachedInbox, cachedContacts, cachedPeers] = await Promise.all([
        loadCachedAccount(uid),
        loadCachedInbox(uid),
        loadCachedContacts(uid),
        loadCachedPeerProfiles(),
      ]);

      if (cachedInbox.length > 0) {
        setInbox((prev) => (prev.length > 0 ? prev : cachedInbox));
      }
      if (cachedContacts.length > 0) {
        setContacts((prev) => (prev.length > 0 ? prev : cachedContacts));
      }
      if (Object.keys(cachedPeers).length > 0) {
        setPeerProfiles((prev) => ({ ...cachedPeers, ...prev }));
      }

      if (acct?.profile && acct.isVerified) {
        setCachedVerifiedUid(uid);
        setMyProfile((prev) => prev || acct.profile);
        setPrivateInfo((prev) => prev || acct.privateInfo);
        if (acct.privateInfo?.language) setLanguage(acct.privateInfo.language);
        if (acct.privateInfo?.theme) setTheme(acct.privateInfo.theme);
        evaluateInitialLockState(uid, acct.privateInfo, { preserveIfUnlocked: true });
        return acct.profile;
      }

      try {
        const raw = localStorage.getItem(`waqas_cached_profile_${uid}`);
        if (raw) {
          const parsed = JSON.parse(raw) as UserProfile;
          setCachedVerifiedUid(uid);
          setMyProfile((prev) => prev || parsed);
          setPinUnlocked(true);
          return parsed;
        }
      } catch {
        // ignore invalid cache
      }
      return null;
    },
    [evaluateInitialLockState]
  );

  const loadAccountDocs = useCallback(
    async (user: User, opts?: { silent?: boolean }) => {
      if (!opts?.silent) {
        setLoadingProfile(true);
      }
      setProfileLoadError('');

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setSyncStatusPatch({ mode: 'offline', isOnline: false });
        if (!opts?.silent) {
          setLoadingProfile(false);
        }
        return;
      }

        setSyncStatusPatch({ mode: 'syncing', isOnline: true, lastError: '' });
      try {
        await ensureFreshVerifiedToken(user, 4000);
        let prof: UserProfile | null = null;
        let priv: UserPrivateInfo | null = null;
        try {
          [prof, priv] = await withTimeout(
            Promise.all([getMyProfile(user.uid), getMyPrivateInfo(user.uid)]),
            6500,
            'Cloud profile sync timed out.'
          );
        } catch (firstErr) {
          const code =
            typeof firstErr === 'object' && firstErr !== null && 'code' in firstErr
              ? String((firstErr as { code?: unknown }).code || '').toLowerCase()
              : '';
          const msg = (firstErr instanceof Error ? firstErr.message : String(firstErr)).toLowerCase();
          const isPermDenied =
            code === 'permission-denied' || msg.includes('missing or insufficient permissions');
          if (!isPermDenied) throw firstErr;
          // Token claims may lag briefly right after custom-token or email-verified sign-in; refresh once before failing
          await withTimeout(user.getIdToken(true), 4500, 'Token refresh timed out.').catch(() => {});
          [prof, priv] = await withTimeout(
            Promise.all([getMyProfile(user.uid), getMyPrivateInfo(user.uid)]),
            6500,
            'Cloud profile sync timed out.'
          );
        }
        setMyProfile(prof);
        setPrivateInfo(priv);
        setLastSignedInUidHint(user.uid, true);
        if (prof) {
          localStorage.setItem(`waqas_cached_profile_${user.uid}`, JSON.stringify(prof));
        }
        saveCachedAccount({
          uid: user.uid,
          profile: prof,
          privateInfo: priv,
          isVerified: true,
          updatedAtMs: Date.now(),
        }).catch(() => {});

        if (priv?.language) setLanguage(priv.language);
        if (priv?.theme) setTheme(priv.theme);
        if (prof) {
          evaluateInitialLockState(user.uid, priv, { preserveIfUnlocked: opts?.silent });
        }
        setSyncStatusPatch({
          mode: 'online-synced',
          isOnline: true,
          lastSyncedAtMs: Date.now(),
          lastError: '',
        });

        if (prof) {
          try {
            const pubJwk = await ensureIdentityKeyPair(user.uid);
            if (pubJwk && pubJwk !== prof.publicKeyJwk) {
              await withTimeout(
                updateUserProfile(prof, { publicKeyJwk: pubJwk }, priv),
                5000,
                'Key sync timed out.'
              );
            }
          } catch (syncErr) {
            console.warn('Non-critical key sync skipped:', syncErr);
          }
        }
      } catch (err) {
        const isConnErr = isConnectivityOrOfflineError(err);
        if (isConnErr) {
          const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
          setSyncStatusPatch({
            mode: isOnline ? 'sync-error' : 'offline',
            isOnline,
            lastError: isOnline ? 'Could not reach Firebase right now. Using saved local data.' : '',
          });
        }
        if (opts?.silent) return;
        const localProf = await hydrateLocalAccount(user.uid);
        if (isConnErr && localProf) {
          return;
        }
        setProfileLoadError(formatAppError(err, 'firestore'));
      } finally {
        if (!opts?.silent) {
          setLoadingProfile(false);
        }
      }
    },
    [evaluateInitialLockState, hydrateLocalAccount]
  );

  const handleSafeSignOut = useCallback(async (notice?: AuthNotice | null) => {
    const currentUid = myProfile?.uid || auth.currentUser?.uid || cachedVerifiedUid || null;
    stopOfflineSyncEngine();
    if (currentUid && navigator.onLine) {
      await updateUserPresenceTimestamp(currentUid, false).catch(() => {});
    }
    await presenceService.stop(true).catch(() => {});
    clearCachedSessionOnSignOut(currentUid);
    setAuthVerified(false);
    setCachedVerifiedUid(null);
    setMyProfile(null);
    setPrivateInfo(null);
    setInbox([]);
    setContacts([]);
    setFriends([]);
    setFriendRequests([]);
    setPinUnlocked(false);
    setLockedDrawerUnlocked(false);
    setViewingLockedDrawer(false);
    setProfileLoadError('');
    setAuthNotice(notice ?? null);
    setSelectedConvId(null);
    setPeerProfiles({});
    setPeerAllowedMap({});
    await signOut(auth).catch(() => {});
  }, [myProfile?.uid, cachedVerifiedUid]);

  useEffect(() => {
    handleSafeSignOutRef.current = handleSafeSignOut;
  }, [handleSafeSignOut]);

  // Phase 1: Instant local IndexedDB boot — never blocked by Firebase or network
  useEffect(() => {
    let active = true;
    const hintUid = getLastSignedInUidHint();
    const safetyTimer = window.setTimeout(() => {
      if (active) setLocalBootReady(true);
    }, 800);

    (async () => {
      if (hintUid) {
        await hydrateLocalAccount(hintUid);
      }
      if (active) {
        window.clearTimeout(safetyTimer);
        setLocalBootReady(true);
      }
    })();

    return () => {
      active = false;
      window.clearTimeout(safetyTimer);
    };
  }, [hydrateLocalAccount]);

  // Phase 2: Firebase Auth + online sync listener (runs independently of local render)
  useEffect(() => {
    let active = true;
    let unsub: (() => void) | null = null;
    // Give slower mobile WebViews/IndexedDB persistence enough time to restore Auth before showing Login
    const authFallbackTimer = window.setTimeout(() => {
      if (active) setAuthReady(true);
    }, 6000);

    (async () => {
      await authPersistenceReady;
      if (!active) return;

      unsub = onAuthStateChanged(auth, async (user) => {
        window.clearTimeout(authFallbackTimer);
        if (!active) return;
        setFirebaseUser(user);

        if (user) {
          const verification = await resolveVerifiedUserSession(user, 5000);
          if (!active) return;
          const verified =
            verification.verified ||
            (verification.transientError && Boolean(cachedVerifiedUidRef.current === user.uid));
          setAuthVerified(verified);
          setAuthReady(true);

          if (verified) {
            setAuthNotice(null);
            setLastSignedInUidHint(user.uid, true);
            setCachedVerifiedUid(user.uid);
            presenceService.start(user.uid);
            presenceService.notifyAuthReady();
            const localProf = await hydrateLocalAccount(user.uid);
            if (!active) return;
            await loadAccountDocs(user, { silent: Boolean(localProf) });
          } else if (!verification.transientError) {
            // User is signed in with Firebase Auth but genuinely unverified (e.g. pending email link)
            stopOfflineSyncEngine();
            await presenceService.stop(false).catch(() => {});
          }
        } else {
          setAuthVerified(false);
          setAuthReady(true);
          // Only clear cached session if Firebase Auth truly has no current user
          if (!auth.currentUser) {
            stopOfflineSyncEngine();
            clearCachedSessionOnSignOut(getLastSignedInUidHint());
            setCachedVerifiedUid(null);
            setMyProfile(null);
            setPrivateInfo(null);
            setPinUnlocked(false);
            setLockedDrawerUnlocked(false);
            setViewingLockedDrawer(false);
            setProfileLoadError('');
            await presenceService.stop(false).catch(() => {});
          }
        }
      });
    })();

    return () => {
      active = false;
      window.clearTimeout(authFallbackTimer);
      unsub?.();
    };
  }, [hydrateLocalAccount, loadAccountDocs]);

  // Live subscription to own profile document so name, photo, and ID stay synchronized everywhere
  useEffect(() => {
    const uid = myProfile?.uid;
    if (!uid) return;
    return subscribeUserProfile(uid, (fresh) => {
      if (fresh) {
        setMyProfile(fresh);
        updateSyncEngineProfile(fresh);
        try {
          localStorage.setItem(`waqas_cached_profile_${uid}`, JSON.stringify(fresh));
        } catch {
          // ignore
        }
        saveCachedAccount({
          uid,
          profile: fresh,
          privateInfo: privateInfoRef.current,
          isVerified: true,
          updatedAtMs: Date.now(),
        }).catch(() => {});
      }
    });
  }, [myProfile?.uid]);

  // Start background offline-to-online outbox sync engine once profile is active
  useEffect(() => {
    if (!myProfile) return;
    startOfflineSyncEngine(myProfile.uid, myProfile);
    return () => {
      stopOfflineSyncEngine();
    };
  }, [myProfile?.uid]);

  // Configurable auto-lock timeout monitor (never locks on tab/chat navigation)
  useEffect(() => {
    if (!myProfile?.uid || !privateInfo?.pinHash || !pinUnlocked) return;
    const uid = myProfile.uid;
    const timeoutMs =
      typeof privateInfo.autoLockTimeoutMs === 'number'
        ? privateInfo.autoLockTimeoutMs
        : 300_000;

    const recordActivity = () => {
      lastActivityRef.current = Date.now();
      try {
        localStorage.setItem(`waqas_unlocked_at_${uid}`, String(lastActivityRef.current));
      } catch {
        // ignore
      }
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        backgroundedAtRef.current = Date.now();
        return;
      }
      const hiddenAt = backgroundedAtRef.current;
      backgroundedAtRef.current = null;
      if (!hiddenAt) return;
      const elapsed = Date.now() - hiddenAt;
      // Avoid locking during brief OS file-picker / biometric / camera sheets (< 15s)
      const threshold = timeoutMs === 0 ? 15_000 : timeoutMs;
      if (elapsed > threshold) {
        handleLockNow();
      } else {
        recordActivity();
      }
    };

    window.addEventListener('pointerdown', recordActivity, { passive: true });
    window.addEventListener('keydown', recordActivity, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);

    const idleTimer =
      timeoutMs > 0
        ? window.setInterval(() => {
            if (Date.now() - lastActivityRef.current > timeoutMs) {
              handleLockNow();
            }
          }, 15_000)
        : null;

    return () => {
      window.removeEventListener('pointerdown', recordActivity);
      window.removeEventListener('keydown', recordActivity);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (idleTimer) window.clearInterval(idleTimer);
    };
  }, [myProfile?.uid, privateInfo?.pinHash, privateInfo?.autoLockTimeoutMs, pinUnlocked, handleLockNow]);

  // Sync push preferences & silent FCM registration when profile & private prefs load
  useEffect(() => {
    if (!myProfile) return;
    const prefs = {
      notifySound: privateInfo?.notifySound !== false,
      notifyVibrate: privateInfo?.notifyVibrate !== false,
      hideLockedPreviews: privateInfo?.hideLockedPreviews !== false,
    };
    syncPushPrefsToServiceWorker(prefs);
    registerWebPushNotifications(myProfile.uid, prefs, false).catch(() => {});
  }, [
    myProfile?.uid,
    privateInfo?.notifySound,
    privateInfo?.notifyVibrate,
    privateInfo?.hideLockedPreviews,
  ]);

  // Parse notification query parameters on initial launch / notification click
  useEffect(() => {
    if (!myProfile) return;
    const params = new URLSearchParams(window.location.search);
    const openConv = params.get('openConv');
    const channelInvite = params.get('channel');
    const incomingCall = params.get('incomingCall');
    const callAction = params.get('callAction');
    const callerId = params.get('callerId');

    if (openConv) {
      setActiveTab('chats');
      setPendingOpenConvId(openConv);
    }

    if (channelInvite) {
      setActiveTab('channels');
      setPendingChannelInvite(channelInvite);
    }

    if (incomingCall) {
      if (callAction === 'decline') {
        pendingCallActionRef.current = { callId: incomingCall, action: 'decline' };
        if (callerId) {
          wsClient.send({
            type: 'call:reject',
            callId: incomingCall,
            targetUid: callerId,
          });
        }
        updateCallRecordStatus(incomingCall, 'rejected', 0).catch(() => {});
      } else if (callAction === 'answer') {
        pendingCallActionRef.current = { callId: incomingCall, action: 'answer' };
      }
    }

    if (openConv || channelInvite || incomingCall) {
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [myProfile?.uid]);

  // Handle Service Worker notification actions while app is open
  useEffect(() => {
    if (!myProfile || !('serviceWorker' in navigator)) return;
    const handler = (event: MessageEvent) => {
      const data = event.data as
        | {
            type?: string;
            action?: string;
            convId?: string;
            callId?: string;
            callerId?: string;
          }
        | undefined;
      if (!data || data.type !== 'WAQAS_NOTIFICATION_ACTION') return;

      if (data.convId && data.action !== 'decline') {
        setActiveTab('chats');
        setPendingOpenConvId(data.convId);
      }

      if (data.callId) {
        const current = activeCallRef.current;
        if (data.action === 'decline') {
          if (current && current.callId === data.callId) {
            wsClient.send({
              type: 'call:reject',
              callId: current.callId,
              targetUid: current.peerUid,
            });
            updateCallRecordStatus(current.callId, 'rejected', 0).catch(() => {});
            setActiveCall(null);
          } else {
            pendingCallActionRef.current = { callId: data.callId, action: 'decline' };
            if (data.callerId) {
              wsClient.send({
                type: 'call:reject',
                callId: data.callId,
                targetUid: data.callerId,
              });
            }
            updateCallRecordStatus(data.callId, 'rejected', 0).catch(() => {});
          }
        } else if (data.action === 'answer') {
          if (current && current.callId === data.callId) {
            setActiveCall({ ...current, autoAnswer: true });
          } else {
            pendingCallActionRef.current = { callId: data.callId, action: 'answer' };
          }
        }
      }
    };
    navigator.serviceWorker.addEventListener('message', handler);
    return () => {
      navigator.serviceWorker.removeEventListener('message', handler);
    };
  }, [myProfile?.uid]);

  // Open pending conversation from notification click, respecting Chat Lock
  useEffect(() => {
    if (!pendingOpenConvId || inbox.length === 0) return;
    const entry = inbox.find((e) => e.convId === pendingOpenConvId);
    if (!entry) return;
    setPendingOpenConvId(null);
    if (entry.locked && !lockedDrawerUnlocked) {
      setVerifyPinModal({
        title: t(language, 'lockedChats'),
        description: 'Enter your App PIN or biometrics to open this locked conversation.',
        onVerified: () => {
          setLockedDrawerUnlocked(true);
          setViewingLockedDrawer(true);
          setSelectedConvId(entry.convId);
          setVerifyPinModal(null);
        },
      });
    } else {
      setSelectedConvId(entry.convId);
    }
  }, [pendingOpenConvId, inbox, lockedDrawerUnlocked, language]);

  // Connect real-time Presence Service, Device Tracking, WebSocket, Inbox, and Contacts once profile is ready
  useEffect(() => {
    if (!myProfile) return;
    presenceService.start(myProfile.uid);

    let cancelled = false;
    let wasRegisteredOnThisDevice = false;
    const deviceMeta = getCurrentDeviceMeta();

    const revokedNotice: AuthNotice = {
      type: 'error',
      message:
        language === 'ur'
          ? 'اس ڈیوائس کی رسائی مرکزی فون سے ختم (Revoke / Unlink) کر دی گئی ہے۔ دوبارہ جوڑنے کے لیے نیا QR کوڈ اسکین کر کے منظوری لیں۔'
          : 'This device was unlinked or revoked from your main phone. Generate a new QR code below to request approval again.',
    };

    registerOrTouchCurrentDevice(myProfile.uid, deviceMeta, MAX_LINKED_DEVICES).then((res) => {
      if (cancelled) return;
      if (res.status === 'revoked') {
        handleSafeSignOutRef.current(revokedNotice).catch(() => {});
        return;
      }
      if (res.status === 'limit_reached') {
        handleSafeSignOutRef.current({
          type: 'error',
          message:
            language === 'ur'
              ? `زیادہ سے زیادہ ${MAX_LINKED_DEVICES} منسلک ڈیوائسز کی حد پوری ہو چکی ہے۔ مرکزی فون پر Settings → Linked Devices سے پرانی ڈیوائس ہٹائیں اور دوبارہ کوشش کریں۔`
              : `Maximum ${MAX_LINKED_DEVICES} linked devices active on this account. Remove an older device from Settings → Linked Devices on your main phone before linking this device.`,
        }).catch(() => {});
        return;
      }
      if (res.status === 'error') {
        console.warn('[WAQAS DEVICES] Device registration deferred:', res.error);
        return;
      }
      wasRegisteredOnThisDevice = true;
    });

    const unsubDevices = subscribeLinkedDevices(myProfile.uid, (devices, meta) => {
      // Never revoke/sign out based on a stale local IndexedDB cache snapshot
      if (meta?.fromCache) return;
      const mine = devices.find((d) => d.deviceId === deviceMeta.deviceId);
      if (mine?.status === 'revoked' || (wasRegisteredOnThisDevice && !mine)) {
        handleSafeSignOutRef.current(revokedNotice).catch(() => {});
      }
    });

    let lastSyncedConnected = false;
    const touchOnlinePresence = () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      updateUserPresenceTimestamp(myProfile.uid, true).catch(() => {});
    };

    if (typeof navigator === 'undefined' || navigator.onLine) {
      updateUserPresenceTimestamp(myProfile.uid, true).catch(() => {});
    }
    const firestorePresenceTimer = window.setInterval(touchOnlinePresence, 90_000);
    const onVisibilityTouch = () => {
      if (document.visibilityState === 'visible') {
        touchOnlinePresence();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityTouch);

    const unsubPresence = presenceService.subscribe(() => {
      setPresenceTick((n) => n + 1);
      const isConnected = presenceService.getConnectionState() === 'connected';
      if (isConnected && !lastSyncedConnected) {
        lastSyncedConnected = true;
        updateUserPresenceTimestamp(myProfile.uid, true).catch(() => {});
      } else if (!isConnected && lastSyncedConnected) {
        lastSyncedConnected = false;
      }
    });

    const deliveredTracker = new Set<string>();
    const unsubInbox = subscribeInbox(myProfile.uid, (entries) => {
      setInbox(entries);
      saveCachedInbox(myProfile.uid, entries).catch(() => {});
      entries.forEach((entry) => {
        if (entry.unreadCount > 0 && entry.lastMessageSenderId !== myProfile.uid) {
          const sig = `${entry.convId}:${entry.unreadCount}`;
          if (!deliveredTracker.has(sig)) {
            deliveredTracker.add(sig);
            if (navigator.onLine) {
              markConversationMessagesDelivered(entry.convId, myProfile.uid).catch(() => {});
            }
          }
        }
      });
    });

    const unsubContacts = subscribeContacts(myProfile.uid, (list) => {
      setContacts(list);
      saveCachedContacts(myProfile.uid, list).catch(() => {});
      if (navigator.onLine) {
        syncBlockedUsersFromContacts(myProfile.uid, list).catch(() => {});
        syncBlockedPeersToServer(list.filter((c) => c.blocked).map((c) => c.contactUid)).catch(() => {});
      }
    });

    const unsubFriends = subscribeFriends(myProfile.uid, (list) => {
      setFriends(list);
    });

    const unsubFriendRequests = subscribeFriendRequests(myProfile.uid, (list) => {
      setFriendRequests(list);
    });

    const unsubWs = wsClient.subscribe((evt) => {
      if (evt.type === 'device:revoked' && (!evt.deviceId || evt.deviceId === deviceMeta.deviceId)) {
        handleSafeSignOutRef.current(revokedNotice).catch(() => {});
        return;
      }
      if (evt.type === 'notify:event' && typeof evt.convId === 'string') {
        markConversationMessagesDelivered(evt.convId, myProfile.uid).catch(() => {});
      }
      const soundOn = privateInfo?.notifySound !== false;
      const vibrateOn = privateInfo?.notifyVibrate !== false;
      const hideLocked = privateInfo?.hideLockedPreviews !== false;

      if (evt.type === 'call:invite' && typeof evt.callId === 'string') {
        const pendingAction = pendingCallActionRef.current;
        if (pendingAction && pendingAction.callId === evt.callId) {
          pendingCallActionRef.current = null;
          if (pendingAction.action === 'decline') {
            wsClient.send({
              type: 'call:reject',
              callId: evt.callId,
              targetUid: String(evt.callerId),
            });
            updateCallRecordStatus(evt.callId, 'rejected', 0).catch(() => {});
            return;
          }
        }

        setActiveCall({
          callId: evt.callId,
          direction: 'incoming',
          callType: evt.callType === 'video' ? 'video' : 'voice',
          peerUid: String(evt.callerId),
          peerName: String(evt.callerName || 'Incoming Call'),
          peerPhoto: String(evt.callerPhoto || ''),
          remoteOffer: evt.offer as RTCSessionDescriptionInit,
          autoAnswer: pendingAction?.callId === evt.callId && pendingAction.action === 'answer',
        });

        playNotificationTone('call', soundOn);
        triggerNotificationVibration('call', vibrateOn);

        if (document.hidden && privateInfo?.notifyCalls !== false) {
          showServiceWorkerNotification({
            kind: 'call',
            callId: evt.callId,
            callType: evt.callType === 'video' ? 'video' : 'voice',
            callerId: String(evt.callerId || ''),
            callerName: String(evt.callerName || 'Incoming Call'),
            callerPhoto: String(evt.callerPhoto || ''),
            title: `Incoming ${evt.callType === 'video' ? 'video' : 'voice'} call`,
            body: String(evt.callerName || 'WAQAS CHAT'),
            notifySound: soundOn,
            notifyVibrate: vibrateOn,
          });
        }
      } else if (evt.type === 'notify:event') {
        if (evt.kind === 'device_linked') {
          setSecurityAlert(String(evt.body || 'A new device was linked to your WAQAS CHAT account.'));
        } else if (privateInfo?.notifyMessages !== false) {
          playNotificationTone('message', soundOn);
          triggerNotificationVibration('message', vibrateOn);
        }

        if (document.hidden && privateInfo?.notifyMessages !== false) {
          const matchedEntry = typeof evt.convId === 'string'
            ? inboxRef.current.find((e) => e.convId === evt.convId)
            : undefined;
          const isLocked = Boolean(matchedEntry?.locked);
          showServiceWorkerNotification({
            kind: evt.kind === 'device_linked'
              ? 'device_linked'
              : evt.kind === 'group'
                ? 'group'
                : 'message',
            convId: typeof evt.convId === 'string' ? evt.convId : undefined,
            title: String(evt.title || 'WAQAS CHAT'),
            body: String(evt.body || 'New message'),
            lockedChat: isLocked && hideLocked,
            notifySound: soundOn,
            notifyVibrate: vibrateOn,
          });
        }
      } else if (evt.type === 'whatsapp:incoming' || evt.type === 'whatsapp:status') {
        setWaRefreshTick((t) => t + 1);
      }
    });

    return () => {
      cancelled = true;
      window.clearInterval(firestorePresenceTimer);
      document.removeEventListener('visibilitychange', onVisibilityTouch);
      unsubDevices();
      unsubPresence();
      unsubInbox();
      unsubContacts();
      unsubFriends();
      unsubFriendRequests();
      unsubWs();
    };
  }, [
    myProfile?.uid,
    privateInfo?.notifyCalls,
    privateInfo?.notifyMessages,
    privateInfo?.notifySound,
    privateInfo?.notifyVibrate,
    privateInfo?.hideLockedPreviews,
  ]);

  const directPeerUids = useMemo(() => {
    if (!myProfile?.uid) return [];
    const set = new Set<string>();
    inbox.forEach((entry) => {
      const peerUid = parseDirectPeerUid(entry, myProfile.uid);
      if (peerUid) {
        set.add(peerUid);
      }
    });
    return Array.from(set).sort();
  }, [inbox, myProfile?.uid]);

  const directPeerKey = directPeerUids.join(',');

  // Sync allowedViewers & active status visibleTo audience strictly from accepted mutual friends
  useEffect(() => {
    if (!myProfile?.uid) return;
    const contactBlockedUids = contacts.filter((c) => c.blocked).map((c) => c.contactUid);
    if (contacts.length > 0 || directPeerUids.length > 0) {
      syncAllowedViewersFromContacts(myProfile.uid, contacts, directPeerUids).catch(() => {});
    }
    syncMyActiveStatusesAudience(myProfile.uid, [], contactBlockedUids).catch(() => {});
  }, [myProfile?.uid, contacts, friends, directPeerKey]);

  // Live onSnapshot subscriptions for active direct chat peers (up to 100)
  useEffect(() => {
    if (!myProfile || directPeerUids.length === 0) return;
    const boundedUids = directPeerUids.slice(0, 100);
    const unsubs = boundedUids.map((uid) =>
      subscribeUserProfile(uid, (prof) => {
        if (prof) {
          setPeerProfiles((prev) => ({ ...prev, [uid]: prof }));
          saveCachedPeerProfiles([prof]).catch(() => {});
        }
      })
    );
    if (navigator.onLine) {
      fetchAllowedContactViewerMap(myProfile.uid, boundedUids).then((map) => {
        setPeerAllowedMap((prev) => ({ ...prev, ...map }));
      });
    }
    return () => {
      unsubs.forEach((u) => u());
    };
  }, [myProfile?.uid, directPeerKey]);

  const handleRefreshVerification = async () => {
    if (!auth.currentUser) return;
    await auth.currentUser.reload();
    await ensureFreshVerifiedToken(auth.currentUser);
    const verification = await resolveVerifiedUserSession(auth.currentUser);
    if (verification.verified) {
      setAuthVerified(true);
      await loadAccountDocs(auth.currentUser);
    } else {
      throw new Error('Your email is not verified yet. Please click the verification link in your email first.');
    }
  };

  const handleStartChatWithPeer = async (peer: UserProfile) => {
    if (!myProfile) return;
    setPeerProfiles((prev) => ({ ...prev, [peer.uid]: peer }));
    const convId = await startDirectConversation(myProfile, peer);
    setSelectedConvId(convId);
    setActiveTab('chats');
  };

  const handleStartCallWithPeer = async (peer: UserProfile, callType: 'voice' | 'video') => {
    if (!myProfile) return;
    const blockedLocally = contacts.find((c) => c.contactUid === peer.uid)?.blocked;
    if (blockedLocally || (await isBlockedBetweenUsers(myProfile.uid, peer.uid))) {
      setActionAlert(`Cannot call ${peer.fullName} because one of you has blocked the other.`);
      return;
    }

    const callId = `call_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    await createCallRecord({
      callId,
      caller: myProfile,
      callee: peer,
      type: callType,
    });
    setActiveCall({
      callId,
      direction: 'outgoing',
      callType,
      peerUid: peer.uid,
      peerName: peer.fullName,
      peerPhoto: peer.photoUrl,
    });
  };

  const handleToggleBlockPeer = async (peer: UserProfile) => {
    if (!myProfile) return;
    const existing = contacts.find((c) => c.contactUid === peer.uid);
    await addOrUpdateContact(
      myProfile.uid,
      peer.uid,
      existing?.displayName || peer.fullName,
      !existing?.blocked
    );
  };

  const handleToggleLockChat = (entry: InboxEntry) => {
    if (!myProfile) return;
    if (entry.locked) {
      setVerifyPinModal({
        title: t(language, 'unlockChat'),
        description: `Enter your App PIN or biometrics to unlock "${entry.title}".`,
        onVerified: async () => {
          await updateInboxFlags(myProfile.uid, entry.convId, { locked: false });
          setVerifyPinModal(null);
        },
      });
      return;
    }

    if (!privateInfo?.pinHash && !privateInfo?.biometricEnabled) {
      setCreatePinForLock({ convId: entry.convId, title: entry.title });
      return;
    }

    updateInboxFlags(myProfile.uid, entry.convId, { locked: true })
      .then(() => {
        if (selectedConvId === entry.convId && !viewingLockedDrawer) {
          setSelectedConvId(null);
        }
      })
      .catch((err) => setActionAlert(formatAppError(err, 'firestore')));
  };

  const handleOpenLockedDrawer = () => {
    if (lockedDrawerUnlocked) {
      setViewingLockedDrawer(true);
      return;
    }
    if (!privateInfo?.pinHash && !privateInfo?.biometricEnabled) {
      setLockedDrawerUnlocked(true);
      setViewingLockedDrawer(true);
      return;
    }
    setVerifyPinModal({
      title: t(language, 'lockedChats'),
      description: 'Verify with your App PIN or device biometrics to view Locked Chats.',
      onVerified: () => {
        setLockedDrawerUnlocked(true);
        setViewingLockedDrawer(true);
        setVerifyPinModal(null);
      },
    });
  };

  const handleLanguageChange = async (lang: Language) => {
    setLanguage(lang);
    if (myProfile) {
      await updatePrivatePreferences(myProfile.uid, { language: lang }).catch(() => {});
    }
  };

  const handleThemeChange = async (nextTheme: ThemeMode) => {
    setTheme(nextTheme);
    if (myProfile) {
      await updatePrivatePreferences(myProfile.uid, { theme: nextTheme }).catch(() => {});
    }
  };

  const lockedInboxEntries = useMemo(
    () => inbox.filter((e) => Boolean(e.locked) && !e.archived),
    [inbox]
  );

  const filteredInbox = useMemo(() => {
    const q = chatSearch.trim().toLowerCase();
    const base = viewingLockedDrawer
      ? lockedInboxEntries
      : inbox.filter((entry) => {
          if (chatFilter === 'archived') return entry.archived;
          if (chatFilter === 'unread') return !entry.archived && !entry.locked && entry.unreadCount > 0;
          return !entry.archived && !entry.locked;
        });

    return base
      .filter((entry) => !q || entry.title.toLowerCase().includes(q))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return 0;
      });
  }, [inbox, lockedInboxEntries, viewingLockedDrawer, chatSearch, chatFilter]);

  useEffect(() => {
    if (!myProfile?.uid) {
      setWaConversations([]);
      return;
    }
    let active = true;
    fetchWhatsAppConversations()
      .then((list) => {
        if (active) setWaConversations(list);
      })
      .catch(() => {
        // Gateway may not be configured yet; keep WAQAS CHAT direct chats unaffected
      });
    return () => {
      active = false;
    };
  }, [myProfile?.uid, waRefreshTick]);

  // Subscribe to caller's strictly private WAQAS AI conversation history
  useEffect(() => {
    if (!myProfile?.uid) {
      setAiConversations([]);
      setSelectedAiChat(false);
      setAiUnreadCount(0);
      return;
    }
    const unsub = subscribeAiConversations(
      myProfile.uid,
      (list) => setAiConversations(list),
      () => {
        // Keep normal chats unaffected if AI rules are syncing
      }
    );
    return () => unsub();
  }, [myProfile?.uid]);

  const latestAiConv = aiConversations[0] || null;
  const showWaqasAiRow = useMemo(() => {
    if (viewingLockedDrawer || chatFilter === 'archived') return false;
    if (chatFilter === 'unread' && aiUnreadCount <= 0) return false;
    const q = chatSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      WAQAS_AI_NAME.toLowerCase().includes(q) ||
      WAQAS_AI_SUBTITLE_EN.toLowerCase().includes(q) ||
      (latestAiConv?.lastMessagePreview || '').toLowerCase().includes(q) ||
      q.includes('ai') ||
      q.includes('assistant') ||
      q.includes('waqas')
    );
  }, [viewingLockedDrawer, chatFilter, aiUnreadCount, chatSearch, latestAiConv]);

  const waTotalUnread = useMemo(
    () => waConversations.reduce((acc, item) => acc + item.unreadCount, 0),
    [waConversations]
  );

  const selectedWaConv = useMemo(
    () => waConversations.find((c) => c.waId === selectedWaId) || null,
    [waConversations, selectedWaId]
  );

  const filteredWaConversations = useMemo(() => {
    if (viewingLockedDrawer || chatFilter === 'archived') return [];
    const q = chatSearch.trim().toLowerCase();
    return waConversations.filter((c) => {
      if (chatFilter === 'unread' && c.unreadCount <= 0) return false;
      if (!q) return true;
      return (
        c.displayName.toLowerCase().includes(q) ||
        c.phoneNumber.toLowerCase().includes(q) ||
        c.lastMessagePreview.toLowerCase().includes(q)
      );
    });
  }, [waConversations, viewingLockedDrawer, chatFilter, chatSearch]);

  const searchPhoneCandidate = useMemo(() => {
    if (viewingLockedDrawer) return null;
    const raw = chatSearch.trim();
    if (!raw || !/^[\s+()\-.\d]+$/.test(raw)) return null;
    const digitCount = raw.replace(/\D/g, '').length;
    if (digitCount < 7) return null;
    const normalized = normalizeWhatsAppPhone(raw);
    if (!normalized.valid) return null;
    if (waConversations.some((c) => c.waId === normalized.digits)) return null;
    return normalized;
  }, [chatSearch, viewingLockedDrawer, waConversations]);

  type UnifiedChatRow =
    | { kind: 'waqas'; sortTimeMs: number; pinned: boolean; entry: InboxEntry }
    | { kind: 'whatsapp'; sortTimeMs: number; pinned: boolean; waConv: WhatsAppConversation };

  const unifiedChatRows = useMemo<UnifiedChatRow[]>(() => {
    const rows: UnifiedChatRow[] = [
      ...filteredInbox.map((entry) => ({
        kind: 'waqas' as const,
        sortTimeMs: toTimestampMs(entry.lastMessageAt),
        pinned: Boolean(entry.pinned),
        entry,
      })),
      ...filteredWaConversations.map((waConv) => ({
        kind: 'whatsapp' as const,
        sortTimeMs: waConv.lastMessageAtMs || 0,
        pinned: false,
        waConv,
      })),
    ];
    rows.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.sortTimeMs - a.sortTimeMs;
    });
    return rows;
  }, [filteredInbox, filteredWaConversations]);

  const handleStartWhatsAppChat = async (phoneInput: string, displayNameInput?: string) => {
    const normalized = normalizeWhatsAppPhone(phoneInput);
    if (!normalized.valid) {
      setNewWaError(normalized.error || 'Please enter a valid international phone number.');
      return;
    }
    setNewWaBusy(true);
    setNewWaError('');
    try {
      const res = await linkExternalWhatsAppContact({
        phone: normalized.e164,
        displayName: displayNameInput?.trim() || undefined,
      });
      if (!res.ok || !res.conversation) {
        setNewWaError(
          res.error ||
            (language === 'ur'
              ? 'WhatsApp رابطہ شامل نہیں ہو سکا۔'
              : 'Could not start WhatsApp conversation.')
        );
        return;
      }
      const nextConv = res.conversation;
      setWaConversations((prev) => {
        const rest = prev.filter((c) => c.waId !== nextConv.waId);
        return [nextConv, ...rest];
      });
      setSelectedConvId(null);
      setSelectedWaId(nextConv.waId);
      setShowNewWaChat(false);
      setNewWaPhone('');
      setNewWaName('');
      setChatSearch('');
      setWaRefreshTick((t) => t + 1);
    } catch (err) {
      setNewWaError(err instanceof Error ? err.message : 'Unable to start WhatsApp conversation.');
    } finally {
      setNewWaBusy(false);
    }
  };

  const handleWaConversationUpdated = useCallback(() => {
    setWaRefreshTick((t) => t + 1);
  }, []);

  const handleWaUnlinked = useCallback(() => {
    setSelectedWaId(null);
    setWaRefreshTick((t) => t + 1);
  }, []);

  const handleOpenWaSettings = useCallback(() => {
    setSettingsInitialSection('whatsapp');
    setActiveTab('settings');
  }, []);

  const selectedEntry = useMemo(
    () => inbox.find((e) => e.convId === selectedConvId) || null,
    [inbox, selectedConvId]
  );

  const selectedPeer =
    selectedEntry?.type === 'direct' && selectedEntry.peerUid
      ? peerProfiles[selectedEntry.peerUid] || null
      : null;

  const isSelectedBlocked = Boolean(
    selectedPeer && contacts.find((c) => c.contactUid === selectedPeer.uid)?.blocked
  );

  const hasLocalSession = Boolean(myProfile && (cachedVerifiedUid || firebaseUser));
  const isBooting =
    !localBootReady || (!authReady && !hasLocalSession) || (loadingProfile && !myProfile);

  useEffect(() => {
    if (!isBooting) {
      setBootSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setBootSlow(true), 7000);
    return () => window.clearTimeout(timer);
  }, [isBooting]);

  if (isBooting) {
    return (
      <div className="min-h-screen bg-white dark:bg-[#0B141A] flex items-center justify-center p-6">
        <div className="text-center space-y-3 max-w-xs w-full">
          <div className="w-14 h-14 rounded-2xl bg-emerald-600 text-white font-display font-bold text-2xl flex items-center justify-center mx-auto shadow-lg overflow-hidden">
            <img
              src="/pwa-192x192.png"
              alt="WAQAS CHAT"
              className="w-full h-full object-cover"
              onError={(e) => {
                e.currentTarget.style.display = 'none';
              }}
            />
          </div>
          <p className="font-display font-bold text-sm text-slate-900 dark:text-white">
            WAQAS CHAT
          </p>
          <p className="text-xs text-slate-500">
            {navigator.onLine ? 'Opening local workspace...' : 'Starting Offline Mode...'}
          </p>
          {bootSlow && (
            <div className="pt-2 space-y-2">
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="w-full py-2 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
              >
                Reload App
              </button>
              <button
                type="button"
                onClick={async () => {
                  try {
                    if ('serviceWorker' in navigator) {
                      const regs = await navigator.serviceWorker.getRegistrations();
                      await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
                    }
                    if (typeof caches !== 'undefined') {
                      const keys = await caches.keys();
                      await Promise.all(keys.map((k) => caches.delete(k).catch(() => false)));
                    }
                  } catch {
                    // ignore cleanup failures
                  }
                  window.location.reload();
                }}
                className="w-full py-2 px-4 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-medium"
              >
                Clear Cache &amp; Reload
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const isVerified =
    authVerified ||
    isUserIdentityVerified(firebaseUser) ||
    Boolean(cachedVerifiedUid && myProfile);

  if ((!firebaseUser && !cachedVerifiedUid) || !isVerified) {
    return (
      <ErrorBoundary>
        <AuthView
          language={language}
          theme={theme}
          onToggleLanguage={() => handleLanguageChange(language === 'en' ? 'ur' : 'en')}
          onToggleTheme={() => handleThemeChange(theme === 'light' ? 'dark' : 'light')}
          pendingVerificationUser={Boolean(firebaseUser && !isVerified)}
          onRefreshVerification={handleRefreshVerification}
          initialNotice={authNotice}
          onClearNotice={() => setAuthNotice(null)}
        />
      </ErrorBoundary>
    );
  }

  if (profileLoadError && !myProfile) {
    return (
      <div className="min-h-screen bg-white dark:bg-[#0B141A] text-slate-900 dark:text-slate-100 flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-rose-200 dark:border-rose-900 bg-rose-50/70 dark:bg-[#111B21] p-6 space-y-4">
          <h1 className="font-display text-lg font-bold text-rose-700 dark:text-rose-400">
            Could Not Load WAQAS CHAT Profile
          </h1>
          <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
            {profileLoadError}
          </p>
          <div className="flex gap-3">
            {firebaseUser && (
              <button
                type="button"
                onClick={() => loadAccountDocs(firebaseUser)}
                className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
              >
                Retry
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleSafeSignOut()}
              className="py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!myProfile) {
    if (!firebaseUser) {
      return (
        <ErrorBoundary>
          <AuthView
            language={language}
            theme={theme}
            onToggleLanguage={() => handleLanguageChange(language === 'en' ? 'ur' : 'en')}
            onToggleTheme={() => handleThemeChange(theme === 'light' ? 'dark' : 'light')}
            pendingVerificationUser={false}
            onRefreshVerification={handleRefreshVerification}
            initialNotice={authNotice}
            onClearNotice={() => setAuthNotice(null)}
          />
        </ErrorBoundary>
      );
    }
    return (
      <ErrorBoundary>
        <ProfileSetupView
          user={firebaseUser}
          language={language}
          theme={theme}
          onCompleted={(prof, priv) => {
            setMyProfile(prof);
            setPrivateInfo(priv);
            setPinUnlocked(true);
          }}
        />
      </ErrorBoundary>
    );
  }

  const navItems: Array<{ id: MainTab; label: string; icon: React.ReactNode; badge?: number }> = [
    {
      id: 'chats',
      label: t(language, 'chats'),
      icon: <MessageSquare className="w-5 h-5" />,
      badge:
        inbox.reduce((acc, item) => acc + (item.archived ? 0 : item.unreadCount), 0) +
        waTotalUnread,
    },
    { id: 'online', label: t(language, 'onlineTab'), icon: <Activity className="w-5 h-5" /> },
    { id: 'nearby', label: t(language, 'nearby'), icon: <Wifi className="w-5 h-5" /> },
    { id: 'share', label: t(language, 'shareNav'), icon: <Share2 className="w-5 h-5" /> },
    { id: 'updates', label: t(language, 'updates'), icon: <Radio className="w-5 h-5" /> },
    { id: 'channels', label: t(language, 'channelsNav'), icon: <Megaphone className="w-5 h-5" /> },
    { id: 'calls', label: t(language, 'calls'), icon: <Phone className="w-5 h-5" /> },
    { id: 'contacts', label: t(language, 'contacts'), icon: <Users className="w-5 h-5" /> },
    { id: 'videos', label: t(language, 'videoPlayerNav'), icon: <Film className="w-5 h-5" /> },
    { id: 'socialVideo', label: t(language, 'socialVideoNav'), icon: <Clapperboard className="w-5 h-5" /> },
    { id: 'downloader', label: t(language, 'videoDownloaderNav'), icon: <Download className="w-5 h-5" /> },
    { id: 'photos', label: t(language, 'photoGalleryNav'), icon: <ImageIcon className="w-5 h-5" /> },
    { id: 'audio', label: t(language, 'audioPlayerNav'), icon: <Headphones className="w-5 h-5" /> },
    { id: 'settings', label: t(language, 'settings'), icon: <Settings className="w-5 h-5" /> },
  ];

  const isMobileChatOpen = activeTab === 'chats' && Boolean(selectedEntry || selectedWaConv || selectedAiChat);

  const infoModalEntry = infoModal
    ? inbox.find((e) => e.convId === infoModal.conv.convId) || null
    : null;
  const infoModalPeerUid =
    infoModal?.conv.type === 'direct'
      ? infoModal.members.find((m) => m.uid !== myProfile.uid)?.uid
      : undefined;
  const infoModalBlocked = Boolean(
    infoModalPeerUid && contacts.find((c) => c.contactUid === infoModalPeerUid)?.blocked
  );

  return (
    <ErrorBoundary>
      <SocialVideoPlayerProvider
        uid={myProfile.uid}
        language={language}
        activeTab={activeTab}
        onNavigateToSocialVideo={() => setActiveTab('socialVideo')}
      >
      <div className="h-[100dvh] w-full overflow-hidden bg-white dark:bg-[#0B141A] text-slate-900 dark:text-slate-100 flex flex-col md:flex-row">
        {privateInfo?.pinHash && !pinUnlocked && (
          <PinLockOverlay
            uid={myProfile.uid}
            pinHash={privateInfo.pinHash}
            biometricEnabled={privateInfo.biometricEnabled}
            biometricCredentialId={privateInfo.biometricCredentialId}
            onUnlock={() => markAppUnlocked(myProfile.uid)}
            onSignOut={handleSafeSignOut}
          />
        )}

        {/* Desktop Left Navigation Rail */}
        <aside className="hidden md:flex flex-col items-center justify-between w-[80px] py-4 border-e border-slate-200 dark:border-slate-800 bg-emerald-50/40 dark:bg-[#111B21] shrink-0">
          <div className="space-y-4 flex flex-col items-center w-full min-h-0 flex-1 overflow-y-auto no-scrollbar">
            <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white font-display font-bold text-lg flex items-center justify-center shrink-0">
              W
            </div>
            <nav className="space-y-1.5 flex flex-col items-center w-full px-1.5">
              {navItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    if (item.id === 'settings') setSettingsInitialSection('profile');
                    setActiveTab(item.id);
                  }}
                  className={`relative w-full py-2.5 rounded-xl flex flex-col items-center gap-1 transition-colors ${
                    activeTab === item.id
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-emerald-100/70 dark:hover:bg-slate-800'
                  }`}
                  title={item.label}
                >
                  {item.icon}
                  <span className="text-[10px] font-medium truncate max-w-full px-1">{item.label}</span>
                  {item.badge ? (
                    <span className="absolute top-1.5 right-2.5 px-1 min-w-[16px] h-4 rounded-full bg-emerald-500 text-white text-[10px] font-bold flex items-center justify-center tabular-nums">
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              ))}
            </nav>
          </div>

          <div className="flex flex-col items-center gap-2">
            {privateInfo?.pinHash && (
              <button
                type="button"
                onClick={handleLockNow}
                className="w-9 h-9 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-emerald-100/60 dark:hover:bg-slate-800 flex items-center justify-center"
                title="Lock WAQAS CHAT"
                aria-label="Lock app"
              >
                <Lock className="w-4 h-4" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 border border-emerald-200 dark:border-emerald-800 overflow-hidden flex items-center justify-center font-semibold text-emerald-700"
              title={`${myProfile.fullName} (${myProfile.waqasId})`}
            >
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
            </button>
          </div>
        </aside>

        {/* Main Content Region */}
        <div className={`flex-1 flex min-w-0 min-h-0 overflow-hidden ${isMobileChatOpen ? 'pb-0' : 'pb-16 md:pb-0'}`}>
          {activeTab === 'chats' && (
            <>
              {/* Conversation List Pane */}
              <section
                className={`${
                  selectedConvId || selectedWaId || selectedAiChat ? 'hidden md:flex' : 'flex'
                } flex-col w-full md:w-[340px] lg:w-[370px] border-e border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] shrink-0`}
              >
                <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3">
                  {viewingLockedDrawer ? (
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setViewingLockedDrawer(false)}
                          className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800"
                          title="Back to chats"
                        >
                          <ArrowLeft className="w-4 h-4" />
                        </button>
                        <div>
                          <h1 className="font-display font-bold text-base text-slate-900 dark:text-white flex items-center gap-1.5">
                            <Lock className="w-4 h-4 text-emerald-600" />
                            <span>{t(language, 'lockedChats')}</span>
                          </h1>
                          <p className="text-[11px] text-slate-500">
                            {lockedInboxEntries.length} locked conversation(s)
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setLockedDrawerUnlocked(false);
                          setViewingLockedDrawer(false);
                          if (selectedEntry?.locked) setSelectedConvId(null);
                        }}
                        className="px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-[11px] font-medium flex items-center gap-1"
                        title="Relock Locked Chats drawer"
                      >
                        <Lock className="w-3.5 h-3.5 text-emerald-600" />
                        <span>Relock</span>
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h1 className="font-display font-bold text-lg text-slate-900 dark:text-white">
                          {t(language, 'appName')}
                        </h1>
                        <p className="text-[11px] text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5">
                          {!syncStatus.isOnline || syncStatus.mode === 'offline' ? (
                            <>
                              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 inline-block" />
                              <span className="text-amber-600 dark:text-amber-400 font-medium">
                                {t(language, 'offlineMode')}
                                {syncStatus.pendingCount > 0 ? ` (${syncStatus.pendingCount})` : ''}
                              </span>
                            </>
                          ) : syncStatus.mode === 'syncing' ? (
                            <>
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse inline-block" />
                              <span>{t(language, 'syncingStatus')}</span>
                            </>
                          ) : syncStatus.mode === 'sync-error' ? (
                            <button
                              type="button"
                              onClick={() => {
                                if (firebaseUser) loadAccountDocs(firebaseUser, { silent: true });
                                flushOfflineOutbox(true).catch(() => {});
                              }}
                              className="text-rose-600 dark:text-rose-400 font-medium hover:underline"
                            >
                              {t(language, 'retrySync')}
                            </button>
                          ) : (
                            <span>{t(language, 'tagline')}</span>
                          )}
                        </p>
                      </div>
                      <div className="flex items-center gap-1">
                        <PWAInstallButton compact />
                        <button
                          type="button"
                          onClick={() => setShowJoinGroup(true)}
                          className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-slate-800"
                          title={t(language, 'joinGroup')}
                        >
                          <Link2 className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowNewGroup(true)}
                          className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-slate-800"
                          title={t(language, 'newGroup')}
                        >
                          <Users className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setNewWaError('');
                            setShowNewWaChat(true);
                          }}
                          className="p-2 rounded-xl border border-[#00A884]/40 text-[#00A884] hover:bg-emerald-50 dark:hover:bg-emerald-950/30"
                          title={language === 'ur' ? 'نئی WhatsApp چیٹ' : 'New WhatsApp Chat'}
                          aria-label="New WhatsApp Chat"
                        >
                          <MessageCircle className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveTab('contacts')}
                          className="p-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white"
                          title={t(language, 'newChat')}
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="relative">
                    <Search className="w-4 h-4 text-slate-400 absolute top-2.5 left-3" />
                    <input
                      type="text"
                      value={chatSearch}
                      onChange={(e) => setChatSearch(e.target.value)}
                      placeholder={t(language, 'search')}
                      className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  </div>

                  {!viewingLockedDrawer && (
                    <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-emerald-50/70 dark:bg-[#0B141A]">
                      {(['all', 'unread', 'archived'] as const).map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => setChatFilter(f)}
                          className={`py-1.5 rounded-lg text-xs font-medium ${
                            chatFilter === f
                              ? 'bg-white dark:bg-emerald-700 text-emerald-700 dark:text-white shadow-sm'
                              : 'text-slate-600 dark:text-slate-400'
                          }`}
                        >
                          {f === 'all'
                            ? t(language, 'allFilter')
                            : f === 'unread'
                              ? t(language, 'unreadFilter')
                              : t(language, 'archivedChats')}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Chat list */}
                <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                  {/* Pinned WAQAS AI Contact inside existing Chats list */}
                  {showWaqasAiRow && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedConvId(null);
                        setSelectedWaId(null);
                        setSelectedAiChat(true);
                        setAiUnreadCount(0);
                      }}
                      className={`w-full p-3.5 text-left flex items-center gap-3 transition-colors border-b border-emerald-100/80 dark:border-emerald-950/60 ${
                        selectedAiChat
                          ? 'bg-emerald-50 dark:bg-emerald-950/50'
                          : 'bg-emerald-50/35 dark:bg-emerald-950/15 hover:bg-emerald-50/80 dark:hover:bg-emerald-950/35'
                      }`}
                    >
                      <div className="relative w-11 h-11 rounded-full overflow-hidden shrink-0 ring-2 ring-emerald-500/35 bg-emerald-700">
                        <img
                          src={WAQAS_AI_CONTACT_AVATAR}
                          alt={WAQAS_AI_NAME}
                          className="w-full h-full object-cover"
                        />
                        <span
                          className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#111B21]"
                          title="Online"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1 min-w-0">
                            <p className="text-sm font-bold text-slate-900 dark:text-white truncate">
                              {WAQAS_AI_NAME}
                            </p>
                            <BadgeCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                          </div>
                          <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                            {latestAiConv ? formatInboxTime(latestAiConv.lastMessageAtMs) : ''}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2 mt-0.5">
                          <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                            {latestAiConv?.lastMessagePreview
                              ? latestAiConv.lastMessagePreview
                              : language === 'ur'
                                ? WAQAS_AI_SUBTITLE_UR
                                : WAQAS_AI_SUBTITLE_EN}
                          </p>
                          <div className="flex items-center gap-1 shrink-0">
                            <Pin className="w-3 h-3 text-emerald-600" />
                            {aiUnreadCount > 0 && (
                              <span className="px-1.5 min-w-[18px] h-[18px] rounded-full bg-emerald-600 text-white text-[10px] font-bold flex items-center justify-center tabular-nums">
                                {aiUnreadCount}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    </button>
                  )}

                  {!viewingLockedDrawer &&
                    chatFilter === 'all' &&
                    !chatSearch.trim() &&
                    lockedInboxEntries.length > 0 && (
                      <button
                        type="button"
                        onClick={handleOpenLockedDrawer}
                        className="w-full px-4 py-3 flex items-center justify-between gap-3 bg-emerald-50/50 dark:bg-emerald-950/20 hover:bg-emerald-100/60 dark:hover:bg-emerald-950/40 transition-colors text-left"
                      >
                        <div className="flex items-center gap-3">
                          <div className="w-9 h-9 rounded-full bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 flex items-center justify-center">
                            {lockedDrawerUnlocked ? (
                              <Unlock className="w-4 h-4" />
                            ) : (
                              <Lock className="w-4 h-4" />
                            )}
                          </div>
                          <div>
                            <p className="text-xs font-bold text-slate-900 dark:text-white">
                              {t(language, 'lockedChats')}
                            </p>
                            <p className="text-[11px] text-slate-500">
                              {lockedDrawerUnlocked ? 'Unlocked — tap to open' : 'Protected with App PIN / Biometrics'}
                            </p>
                          </div>
                        </div>
                        <span className="px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[11px] font-bold tabular-nums">
                          {lockedInboxEntries.length}
                        </span>
                      </button>
                    )}

                  {searchPhoneCandidate && (
                    <button
                      type="button"
                      disabled={newWaBusy}
                      onClick={() => void handleStartWhatsAppChat(searchPhoneCandidate.e164)}
                      className="w-full p-3.5 text-left flex items-center gap-3 bg-emerald-50/70 dark:bg-emerald-950/30 hover:bg-emerald-100/70 dark:hover:bg-emerald-950/50 transition-colors"
                    >
                      <div className="w-11 h-11 rounded-full bg-[#00A884] text-white flex items-center justify-center shrink-0">
                        <MessageCircle className="w-5 h-5" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-emerald-800 dark:text-emerald-300 truncate">
                          {language === 'ur'
                            ? `${formatWhatsAppPhone(searchPhoneCandidate.digits)} پر WhatsApp چیٹ شروع کریں`
                            : `Chat with ${formatWhatsAppPhone(searchPhoneCandidate.digits)} on WhatsApp`}
                        </p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          {language === 'ur'
                            ? 'آفیشل Meta Business API کے ذریعے اسی چیٹ اسکرین میں'
                            : 'Official Meta Business API · Opens in this chat view'}
                        </p>
                      </div>
                    </button>
                  )}

                  {unifiedChatRows.length === 0 && !searchPhoneCandidate && !showWaqasAiRow ? (
                    <div className="p-8 text-center space-y-3">
                      <p className="text-sm font-semibold">
                        {viewingLockedDrawer ? 'No locked chats' : t(language, 'noChatsTitle')}
                      </p>
                      <p className="text-xs text-slate-500">
                        {viewingLockedDrawer
                          ? 'Use Lock Chat from any conversation menu to protect sensitive chats.'
                          : t(language, 'noChatsHint')}
                      </p>
                      {!viewingLockedDrawer && (
                        <div className="flex flex-wrap items-center justify-center gap-2">
                          <button
                            type="button"
                            onClick={() => setActiveTab('contacts')}
                            className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
                          >
                            {t(language, 'newChat')}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setNewWaError('');
                              setShowNewWaChat(true);
                            }}
                            className="px-4 py-2 rounded-xl border border-[#00A884]/50 text-[#00A884] text-xs font-semibold inline-flex items-center gap-1.5"
                          >
                            <MessageCircle className="w-3.5 h-3.5" />
                            <span>{language === 'ur' ? 'WhatsApp نمبر' : 'WhatsApp Number'}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    unifiedChatRows.map((row) => {
                      if (row.kind === 'whatsapp') {
                        const waConv = row.waConv;
                        const isWaActive = selectedWaId === waConv.waId && !selectedConvId;
                        return (
                          <button
                            key={`wa:${waConv.waId}`}
                            type="button"
                            onClick={() => {
                              setSelectedAiChat(false);
                              setSelectedConvId(null);
                              setSelectedWaId(waConv.waId);
                            }}
                            className={`w-full p-3.5 text-left flex items-center gap-3 transition-colors ${
                              isWaActive
                                ? 'bg-emerald-50 dark:bg-emerald-950/40'
                                : 'hover:bg-slate-50 dark:hover:bg-slate-900'
                            }`}
                          >
                            <div className="relative w-11 h-11 rounded-full bg-[#00A884] text-white font-semibold flex items-center justify-center shrink-0">
                              {waConv.displayName.slice(0, 1).toUpperCase()}
                              <span className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full bg-white dark:bg-[#111B21] flex items-center justify-center">
                                <MessageCircle className="w-3 h-3 text-[#00A884]" />
                              </span>
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <p className="text-sm font-semibold truncate">{waConv.displayName}</p>
                                  <span className="px-1.5 py-0.5 rounded-full bg-[#00A884]/15 text-[#00A884] text-[9px] font-bold shrink-0">
                                    WhatsApp
                                  </span>
                                </div>
                                <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                                  {formatInboxTime(waConv.lastMessageAtMs)}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-2 mt-0.5">
                                <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                                  {waConv.lastMessagePreview || waConv.phoneNumber}
                                </p>
                                {waConv.unreadCount > 0 && (
                                  <span className="px-1.5 min-w-[18px] h-[18px] rounded-full bg-[#00A884] text-white text-[10px] font-bold flex items-center justify-center tabular-nums shrink-0">
                                    {waConv.unreadCount}
                                  </span>
                                )}
                              </div>
                            </div>
                          </button>
                        );
                      }

                      const entry = row.entry;
                      const active = entry.convId === selectedConvId;
                      const peerProf =
                        entry.type === 'direct' && entry.peerUid
                          ? peerProfiles[entry.peerUid]
                          : undefined;
                      const allowsPeerContact = Boolean(
                        entry.peerUid && peerAllowedMap[entry.peerUid]
                      );
                      const peerPresence = peerProf
                        ? resolveVisiblePresence({
                            viewerUid: myProfile.uid,
                            targetProfile: peerProf,
                            realtimePresence: presenceService.getUserPresence(peerProf.uid),
                            targetAllowsViewerAsContact: allowsPeerContact,
                            viewerConnectionState: presenceService.getConnectionState(),
                            language,
                            nowMs: presenceService.getServerNowMs(),
                          })
                        : null;
                      const showSidebarPhoto = peerProf
                        ? canSeeUserProfilePhoto(myProfile.uid, peerProf, allowsPeerContact)
                        : Boolean(entry.photoUrl);

                      const hidePreview =
                        Boolean(entry.locked) && privateInfo?.hideLockedPreviews !== false;

                      return (
                        <button
                          key={entry.convId}
                          type="button"
                          onClick={() => {
                            setSelectedAiChat(false);
                            setSelectedWaId(null);
                            if (entry.locked && !lockedDrawerUnlocked) {
                              setVerifyPinModal({
                                title: t(language, 'lockedChats'),
                                description: 'Verify with App PIN or biometrics to open this locked chat.',
                                onVerified: () => {
                                  setLockedDrawerUnlocked(true);
                                  setSelectedConvId(entry.convId);
                                  setVerifyPinModal(null);
                                },
                              });
                            } else {
                              setSelectedConvId(entry.convId);
                            }
                          }}
                          className={`w-full p-3.5 text-left flex items-center gap-3 transition-colors ${
                            active
                              ? 'bg-emerald-50 dark:bg-emerald-950/40'
                              : 'hover:bg-slate-50 dark:hover:bg-slate-900'
                          }`}
                        >
                          <div className="relative w-11 h-11 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
                            {showSidebarPhoto && (peerProf ? peerProf.photoUrl : entry.photoUrl) ? (
                              <img src={peerProf ? peerProf.photoUrl : entry.photoUrl} alt={peerProf?.fullName || entry.title} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                            ) : (
                              (peerProf?.fullName || entry.title).slice(0, 1).toUpperCase()
                            )}
                            {peerPresence?.showOnlineIndicator && (
                              <span
                                className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#111B21]"
                                title={peerPresence.statusLabel}
                              />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <p className="text-sm font-semibold truncate">{peerProf?.fullName || entry.title}</p>
                              <span className="text-[11px] text-slate-400 tabular-nums shrink-0">
                                {formatInboxTime(entry.lastMessageAt)}
                              </span>
                            </div>
                            <div className="flex items-center justify-between gap-2 mt-0.5">
                              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                                {hidePreview ? 'Locked chat message' : entry.lastMessagePreview}
                              </p>
                              <div className="flex items-center gap-1 shrink-0">
                                {entry.locked && <Lock className="w-3 h-3 text-emerald-600" />}
                                {entry.pinned && <Pin className="w-3 h-3 text-emerald-600" />}
                                {entry.archived && <Archive className="w-3 h-3 text-slate-400" />}
                                {entry.unreadCount > 0 && (
                                  <span className="px-1.5 min-w-[18px] h-[18px] rounded-full bg-emerald-600 text-white text-[10px] font-bold flex items-center justify-center tabular-nums">
                                    {entry.unreadCount}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </section>

              {/* Active Chat Thread */}
              {selectedAiChat ? (
                <WaqasAiThread
                  myProfile={myProfile}
                  conversations={aiConversations}
                  allInboxEntries={inbox}
                  language={language}
                  onBack={() => setSelectedAiChat(false)}
                  onClearUnread={() => setAiUnreadCount(0)}
                  onOpenExistingChat={(convId) => {
                    setSelectedAiChat(false);
                    setSelectedWaId(null);
                    setSelectedConvId(convId);
                  }}
                />
              ) : selectedWaConv ? (
                <WhatsAppExternalThread
                  conversation={selectedWaConv}
                  language={language}
                  refreshTrigger={waRefreshTick}
                  onBack={() => setSelectedWaId(null)}
                  onConversationUpdated={handleWaConversationUpdated}
                  onUnlinked={handleWaUnlinked}
                  onOpenSettings={handleOpenWaSettings}
                />
              ) : selectedEntry ? (
                <ChatThread
                  myProfile={myProfile}
                  inboxEntry={selectedEntry}
                  peerProfile={selectedPeer}
                  isBlocked={isSelectedBlocked}
                  language={language}
                  theme={theme}
                  allInboxEntries={inbox}
                  onBack={() => setSelectedConvId(null)}
                  onStartCall={handleStartCallWithPeer}
                  onOpenInfo={(conv, members) => setInfoModal({ conv, members })}
                  onToggleBlockPeer={handleToggleBlockPeer}
                  onToggleLockChat={handleToggleLockChat}
                  onOpenInVideoPlayer={(req) => {
                    setInitialVideoRequest(req);
                    setActiveTab('videos');
                  }}
                />
              ) : (
                <div className="hidden md:flex flex-1 flex-col items-center justify-center p-8 text-center bg-[#F7FBF8] dark:bg-[#0B141A]">
                  <div className="max-w-md space-y-4">
                    <img
                      src="/src/assets/images/waqas_chat_welcome_1797189977566.jpg"
                      alt="WAQAS CHAT"
                      referrerPolicy="no-referrer"
                      className="w-56 h-40 object-cover rounded-2xl mx-auto border border-emerald-200 dark:border-emerald-900"
                    />
                    <h2 className="font-display text-2xl font-bold">{t(language, 'appName')}</h2>
                    <p className="text-sm text-slate-500 dark:text-slate-400">
                      {t(language, 'selectChatPrompt')}
                    </p>
                    <p className="text-xs text-emerald-700 dark:text-emerald-400">
                      {t(language, 'developer')} · {t(language, 'tagline')}
                    </p>
                  </div>
                </div>
              )}
            </>
          )}

          {activeTab === 'online' && (
            <OnlineStatusPanel
              myProfile={myProfile}
              contacts={contacts}
              friends={friends}
              friendRequests={friendRequests}
              peerProfiles={peerProfiles}
              language={language}
              onStartChat={handleStartChatWithPeer}
              onOpenPrivacySettings={() => {
                setSettingsInitialSection('statusPrivacy');
                setActiveTab('settings');
              }}
            />
          )}

          {activeTab === 'nearby' && (
            <NearbyChatPanel myProfile={myProfile} language={language} />
          )}

          {activeTab === 'share' && (
            <WaqasSharePanel
              myProfile={myProfile}
              language={language}
              onOpenPhotoGallery={() => setActiveTab('photos')}
              onOpenVideoPlayer={() => setActiveTab('videos')}
              onOpenAudioPlayer={() => setActiveTab('audio')}
            />
          )}

          {activeTab === 'updates' && (
            <UpdatesPanel
              myProfile={myProfile}
              contacts={contacts}
              friends={friends}
              peerProfiles={peerProfiles}
              directPeerUids={directPeerUids}
              language={language}
              onOpenChatConv={(convId) => {
                setPendingOpenConvId(convId);
                setActiveTab('chats');
              }}
              onProfileUpdated={async () => {
                if (firebaseUser) await loadAccountDocs(firebaseUser, { silent: true });
              }}
            />
          )}

          {activeTab === 'channels' && (
            <ChannelsPanel
              myProfile={myProfile}
              language={language}
              initialInviteCode={pendingChannelInvite}
              onConsumedInviteCode={() => setPendingChannelInvite(null)}
            />
          )}

          {activeTab === 'calls' && (
            <CallsPanel
              myProfile={myProfile}
              language={language}
              onRedial={handleStartCallWithPeer}
            />
          )}

          {activeTab === 'contacts' && (
            <ContactsPanel
              myProfile={myProfile}
              contacts={contacts}
              language={language}
              onStartChat={handleStartChatWithPeer}
              onStartCall={handleStartCallWithPeer}
            />
          )}

          {activeTab === 'videos' && (
            <VideoPlayerPage
              myProfile={myProfile}
              language={language}
              theme={theme}
              onThemeChange={handleThemeChange}
              onLanguageChange={handleLanguageChange}
              onOpenNearbyShare={() => setActiveTab('nearby')}
              initialVideoUrlRequest={initialVideoRequest}
              onConsumedInitialVideoRequest={() => setInitialVideoRequest(null)}
            />
          )}

          {activeTab === 'socialVideo' && (
            <SocialVideoPlayerPage language={language} />
          )}

          {activeTab === 'downloader' && (
            <AllVideoDownloaderPage language={language} />
          )}

          {activeTab === 'photos' && (
            <PhotoGalleryPage
              myProfile={myProfile}
              language={language}
              onOpenNearbyShare={() => setActiveTab('nearby')}
            />
          )}

          {activeTab === 'audio' && (
            <AudioPlayerPage
              myProfile={myProfile}
              language={language}
              onOpenNearbyShare={() => setActiveTab('nearby')}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsPanel
              myProfile={myProfile}
              privateInfo={privateInfo}
              contacts={contacts}
              friends={friends}
              language={language}
              theme={theme}
              initialSection={settingsInitialSection}
              onLanguageChange={handleLanguageChange}
              onThemeChange={handleThemeChange}
              onProfileUpdated={async () => {
                if (firebaseUser) await loadAccountDocs(firebaseUser, { silent: true });
              }}
              onLockNow={handleLockNow}
              onSignOut={handleSafeSignOut}
            />
          )}
        </div>

        {/* Mobile Bottom Tab Navigation (hidden inside active chat) */}
        {!isMobileChatOpen && (
          <nav className="md:hidden fixed bottom-0 left-0 right-0 z-40 h-16 bg-white/95 dark:bg-[#111B21]/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 flex items-center overflow-x-auto no-scrollbar px-1">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (item.id === 'settings') setSettingsInitialSection('profile');
                  setActiveTab(item.id);
                  if (item.id !== 'chats') setSelectedConvId(null);
                }}
                className={`min-h-[44px] min-w-[66px] flex-1 shrink-0 flex flex-col items-center justify-center gap-0.5 px-1 ${
                  activeTab === item.id
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {item.icon}
                <span className="text-[10px] font-medium truncate max-w-full px-0.5">{item.label}</span>
              </button>
            ))}
          </nav>
        )}

        {/* Modals & Call Overlay */}
        {showNewGroup && (
          <NewGroupModal
            myProfile={myProfile}
            contacts={contacts}
            onClose={() => setShowNewGroup(false)}
            onCreated={(convId) => {
              setShowNewGroup(false);
              setSelectedConvId(convId);
              setActiveTab('chats');
            }}
          />
        )}

        {showJoinGroup && (
          <JoinGroupModal
            myProfile={myProfile}
            onClose={() => setShowJoinGroup(false)}
            onJoined={(convId) => {
              setShowJoinGroup(false);
              setSelectedConvId(convId);
              setActiveTab('chats');
            }}
          />
        )}

        {infoModal && (
          <ConversationInfoModal
            myProfile={myProfile}
            conversation={infoModal.conv}
            members={infoModal.members}
            contacts={contacts}
            isBlocked={infoModalBlocked}
            isLocked={Boolean(infoModalEntry?.locked)}
            onToggleBlockPeer={handleToggleBlockPeer}
            onToggleLockChat={
              infoModalEntry ? () => handleToggleLockChat(infoModalEntry) : undefined
            }
            onClose={() => setInfoModal(null)}
            onLeftGroup={() => {
              setInfoModal(null);
              setSelectedConvId(null);
            }}
          />
        )}

        {verifyPinModal && (
          <VerifyPinModal
            uid={myProfile.uid}
            pinHash={privateInfo?.pinHash}
            biometricEnabled={privateInfo?.biometricEnabled}
            biometricCredentialId={privateInfo?.biometricCredentialId}
            title={verifyPinModal.title}
            description={verifyPinModal.description}
            onSuccess={verifyPinModal.onVerified}
            onCancel={() => setVerifyPinModal(null)}
          />
        )}

        {createPinForLock && (
          <CreatePinModal
            uid={myProfile.uid}
            description={`Set a 4–6 digit App PIN to lock "${createPinForLock.title}".`}
            onCreated={async () => {
              const targetConvId = createPinForLock.convId;
              setCreatePinForLock(null);
              if (firebaseUser) await loadAccountDocs(firebaseUser, { silent: true });
              await updateInboxFlags(myProfile.uid, targetConvId, { locked: true });
              if (selectedConvId === targetConvId && !viewingLockedDrawer) {
                setSelectedConvId(null);
              }
            }}
            onCancel={() => setCreatePinForLock(null)}
          />
        )}

        {activeCall && (
          <CallOverlay
            session={activeCall}
            language={language}
            onClose={() => setActiveCall(null)}
          />
        )}

        {showNewWaChat && (
          <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleStartWhatsAppChat(newWaPhone, newWaName);
              }}
              className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 space-y-4 shadow-2xl"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-lg bg-[#00A884]/15 text-[#00A884] flex items-center justify-center">
                    <MessageCircle className="w-4 h-4" />
                  </div>
                  <h3 className="text-sm font-semibold">
                    {language === 'ur' ? 'نئی WhatsApp چیٹ' : 'New WhatsApp Chat'}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setShowNewWaChat(false)}
                  aria-label="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {language === 'ur'
                  ? 'WhatsApp صارف کا نمبر لکھیں۔ چیٹ اسی WAQAS CHAT اسکرین میں کھل جائے گی (آفیشل Meta Business API کے ذریعے)۔'
                  : 'Enter a WhatsApp phone number. It opens right here inside the existing WAQAS CHAT conversation screen via official Meta Business API.'}
              </p>
              <div className="space-y-3 text-xs">
                <div>
                  <label className="font-medium block mb-1">
                    {language === 'ur' ? 'فون نمبر (Country Code کے ساتھ)' : 'Phone Number (with country code)'}
                  </label>
                  <input
                    type="tel"
                    required
                    dir="ltr"
                    value={newWaPhone}
                    onChange={(e) => setNewWaPhone(e.target.value)}
                    placeholder="+923001234567"
                    className="w-full px-3 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
                <div>
                  <label className="font-medium block mb-1">
                    {language === 'ur' ? 'نام (اختیاری)' : 'Display Name (optional)'}
                  </label>
                  <input
                    type="text"
                    value={newWaName}
                    onChange={(e) => setNewWaName(e.target.value)}
                    placeholder="Ali Khan"
                    className="w-full px-3 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
                {newWaError && (
                  <p className="text-[11px] text-rose-600 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 rounded-lg">
                    {newWaError}
                  </p>
                )}
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowNewWaChat(false)}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs"
                >
                  {language === 'ur' ? 'منسوخ' : 'Cancel'}
                </button>
                <button
                  type="submit"
                  disabled={newWaBusy}
                  className="px-4 py-2 rounded-xl bg-[#00A884] hover:bg-[#008f72] disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1.5"
                >
                  {newWaBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <MessageCircle className="w-3.5 h-3.5" />
                  )}
                  <span>{language === 'ur' ? 'چیٹ کھولیں' : 'Open Chat'}</span>
                </button>
              </div>
            </form>
          </div>
        )}

        {actionAlert && (
          <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 max-w-sm rounded-2xl bg-rose-50 dark:bg-[#111B21] border border-rose-300 dark:border-rose-800 px-4 py-3 shadow-xl flex items-center gap-2.5 text-xs">
            <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0" />
            <span className="text-rose-800 dark:text-rose-300 flex-1">{actionAlert}</span>
            <button
              type="button"
              onClick={() => setActionAlert('')}
              className="p-1 text-slate-400 hover:text-slate-600"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {securityAlert && (
          <div className="fixed top-4 right-4 z-50 max-w-sm rounded-2xl bg-amber-50 dark:bg-[#111B21] border border-amber-300 dark:border-amber-800 p-3.5 shadow-xl flex items-start gap-2.5 text-xs">
            <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div className="flex-1 space-y-1">
              <p className="font-semibold text-amber-900 dark:text-amber-300">Security Notice</p>
              <p className="text-slate-700 dark:text-slate-300">{securityAlert}</p>
              <button
                type="button"
                onClick={() => {
                  setSecurityAlert('');
                  setSettingsInitialSection('linkedDevices');
                  setActiveTab('settings');
                }}
                className="text-emerald-700 dark:text-emerald-400 font-semibold underline"
              >
                Review Linked Devices
              </button>
            </div>
            <button
              type="button"
              onClick={() => setSecurityAlert('')}
              aria-label="Dismiss security alert"
              className="p-1 text-slate-400 hover:text-slate-600"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <OfflineIndicator
          onRetrySync={() => {
            if (firebaseUser) {
              loadAccountDocs(firebaseUser, { silent: true });
            }
            flushOfflineOutbox(true).catch(() => {});
          }}
        />
      </div>
      </SocialVideoPlayerProvider>
    </ErrorBoundary>
  );
}
