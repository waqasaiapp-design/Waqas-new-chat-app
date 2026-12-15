import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signOut, User } from 'firebase/auth';
import {
  Activity,
  Archive,
  ArrowLeft,
  Link2,
  Lock,
  MessageSquare,
  Phone,
  Pin,
  Plus,
  Radio,
  Search,
  Settings,
  ShieldAlert,
  Unlock,
  Users,
  Wifi,
  X,
} from 'lucide-react';
import { AuthView } from './components/AuthView';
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
import { OfflineIndicator, PWAInstallButton } from './components/PWAControls';
import { SettingsPanel, SettingsSection } from './components/SettingsPanel';
import { UpdatesPanel } from './components/UpdatesPanel';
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
  subscribeInbox,
  subscribeLinkedDevices,
  subscribeUserProfile,
  syncAllowedViewersFromContacts,
  syncBlockedUsersFromContacts,
  updateCallRecordStatus,
  updateInboxFlags,
  updatePrivatePreferences,
  updateUserPresenceTimestamp,
  updateUserProfile,
} from './lib/chatService';
import { ensureIdentityKeyPair } from './lib/crypto';
import { getCurrentDeviceMeta, MAX_LINKED_DEVICES } from './lib/deviceService';
import {
  auth,
  ensureFreshVerifiedToken,
  formatAppError,
  isUserIdentityVerified,
} from './lib/firebase';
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
  InboxEntry,
  Language,
  MainTab,
  ThemeMode,
  UserPrivateInfo,
  UserProfile,
} from './types/chat';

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
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [myProfile, setMyProfile] = useState<UserProfile | null>(null);
  const [privateInfo, setPrivateInfo] = useState<UserPrivateInfo | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [profileLoadError, setProfileLoadError] = useState('');

  const [language, setLanguage] = useState<Language>(() => {
    const saved = localStorage.getItem('waqas_lang');
    return saved === 'ur' ? 'ur' : 'en';
  });
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('waqas_theme');
    return saved === 'dark' ? 'dark' : 'light';
  });
  const [pinUnlocked, setPinUnlocked] = useState(false);

  // Navigation & data
  const [activeTab, setActiveTab] = useState<MainTab>('chats');
  const [settingsInitialSection, setSettingsInitialSection] = useState<SettingsSection>('profile');
  const [inbox, setInbox] = useState<InboxEntry[]>([]);
  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [chatSearch, setChatSearch] = useState('');
  const [chatFilter, setChatFilter] = useState<'all' | 'unread' | 'archived'>('all');
  const [selectedConvId, setSelectedConvId] = useState<string | null>(null);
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

  const handleSafeSignOutRef = useRef<() => Promise<void>>(async () => {});
  const inboxRef = useRef<InboxEntry[]>([]);
  const activeCallRef = useRef<ActiveCallSession | null>(null);
  const pendingCallActionRef = useRef<{ callId: string; action: 'answer' | 'decline' } | null>(null);

  useEffect(() => {
    inboxRef.current = inbox;
  }, [inbox]);

  useEffect(() => {
    activeCallRef.current = activeCall;
  }, [activeCall]);

  // Sync HTML dir/lang and dark class
  useEffect(() => {
    document.documentElement.lang = language;
    document.documentElement.dir = language === 'ur' ? 'rtl' : 'ltr';
    localStorage.setItem('waqas_lang', language);
  }, [language]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    localStorage.setItem('waqas_theme', theme);
  }, [theme]);

  const loadAccountDocs = useCallback(async (user: User) => {
    setLoadingProfile(true);
    setProfileLoadError('');
    try {
      await ensureFreshVerifiedToken(user);
      const [prof, priv] = await Promise.all([
        getMyProfile(user.uid),
        getMyPrivateInfo(user.uid),
      ]);
      setMyProfile(prof);
      setPrivateInfo(priv);
      if (prof) {
        localStorage.setItem(`waqas_cached_profile_${user.uid}`, JSON.stringify(prof));
      }
      if (priv?.language) setLanguage(priv.language);
      if (priv?.theme) setTheme(priv.theme);
      if (prof && !priv?.pinHash) setPinUnlocked(true);
      if (prof) {
        try {
          const pubJwk = await ensureIdentityKeyPair(user.uid);
          if (pubJwk && pubJwk !== prof.publicKeyJwk) {
            await updateUserProfile(prof, { publicKeyJwk: pubJwk }, priv);
          }
        } catch (syncErr) {
          console.warn('Non-critical key sync skipped:', syncErr);
        }
      }
    } catch (err) {
      const cachedRaw = localStorage.getItem(`waqas_cached_profile_${user.uid}`);
      const errText = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      const isConnectivityError =
        !navigator.onLine ||
        errText.includes('unavailable') ||
        errText.includes('offline') ||
        errText.includes('could not reach cloud firestore');
      if (isConnectivityError && cachedRaw) {
        try {
          const cachedProf = JSON.parse(cachedRaw) as UserProfile;
          setMyProfile(cachedProf);
          setPinUnlocked(true);
          setActiveTab('nearby');
          return;
        } catch {
          // fall through to error state
        }
      }
      setProfileLoadError(formatAppError(err, 'firestore'));
    } finally {
      setLoadingProfile(false);
    }
  }, []);

  const handleSafeSignOut = useCallback(async () => {
    const currentUid = myProfile?.uid || auth.currentUser?.uid || null;
    if (currentUid) {
      await updateUserPresenceTimestamp(currentUid, false).catch(() => {});
    }
    await presenceService.stop(true).catch(() => {});
    setMyProfile(null);
    setPrivateInfo(null);
    setPinUnlocked(false);
    setLockedDrawerUnlocked(false);
    setViewingLockedDrawer(false);
    setProfileLoadError('');
    setSelectedConvId(null);
    setPeerProfiles({});
    setPeerAllowedMap({});
    await signOut(auth);
  }, [myProfile?.uid]);

  useEffect(() => {
    handleSafeSignOutRef.current = handleSafeSignOut;
  }, [handleSafeSignOut]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      setAuthReady(true);
      if (user && isUserIdentityVerified(user)) {
        await loadAccountDocs(user);
      } else {
        setMyProfile(null);
        setPrivateInfo(null);
        setPinUnlocked(false);
        setLockedDrawerUnlocked(false);
        setViewingLockedDrawer(false);
        setProfileLoadError('');
        await presenceService.stop(false).catch(() => {});
      }
    });
    return unsub;
  }, [loadAccountDocs]);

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
    const incomingCall = params.get('incomingCall');
    const callAction = params.get('callAction');
    const callerId = params.get('callerId');

    if (openConv) {
      setActiveTab('chats');
      setPendingOpenConvId(openConv);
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

    if (openConv || incomingCall) {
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

    registerOrTouchCurrentDevice(myProfile.uid, deviceMeta, MAX_LINKED_DEVICES).then((res) => {
      if (cancelled) return;
      if (res.status === 'revoked') {
        handleSafeSignOutRef.current().catch(() => {});
        return;
      }
      if (res.status === 'limit_reached') {
        setProfileLoadError(
          `Maximum ${MAX_LINKED_DEVICES} linked devices active on this account. Remove an older device from Settings → Linked Devices on your main phone before signing in on this browser.`
        );
        return;
      }
      wasRegisteredOnThisDevice = true;
    });

    const unsubDevices = subscribeLinkedDevices(myProfile.uid, (devices) => {
      const mine = devices.find((d) => d.deviceId === deviceMeta.deviceId);
      if (mine?.status === 'revoked' || (wasRegisteredOnThisDevice && !mine)) {
        handleSafeSignOutRef.current().catch(() => {});
      }
    });

    let lastSyncedConnected = false;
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
      entries.forEach((entry) => {
        if (entry.unreadCount > 0 && entry.lastMessageSenderId !== myProfile.uid) {
          const sig = `${entry.convId}:${entry.unreadCount}`;
          if (!deliveredTracker.has(sig)) {
            deliveredTracker.add(sig);
            markConversationMessagesDelivered(entry.convId, myProfile.uid).catch(() => {});
          }
        }
      });
    });

    const unsubContacts = subscribeContacts(myProfile.uid, (list) => {
      setContacts(list);
      syncAllowedViewersFromContacts(myProfile.uid, list).catch(() => {});
      syncBlockedUsersFromContacts(myProfile.uid, list).catch(() => {});
      syncBlockedPeersToServer(list.filter((c) => c.blocked).map((c) => c.contactUid)).catch(() => {});
    });

    const unsubWs = wsClient.subscribe((evt) => {
      if (evt.type === 'device:revoked' && (!evt.deviceId || evt.deviceId === deviceMeta.deviceId)) {
        handleSafeSignOutRef.current().catch(() => {});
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
      }
    });

    return () => {
      cancelled = true;
      unsubDevices();
      unsubPresence();
      unsubInbox();
      unsubContacts();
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
    const set = new Set<string>();
    inbox.forEach((entry) => {
      if (entry.type === 'direct' && entry.peerUid) {
        set.add(entry.peerUid);
      }
    });
    return Array.from(set).sort();
  }, [inbox]);

  const directPeerKey = directPeerUids.join(',');

  // Live onSnapshot subscriptions for active direct chat peers
  useEffect(() => {
    if (!myProfile || directPeerUids.length === 0) return;
    const boundedUids = directPeerUids.slice(0, 25);
    const unsubs = boundedUids.map((uid) =>
      subscribeUserProfile(uid, (prof) => {
        if (prof) {
          setPeerProfiles((prev) => ({ ...prev, [uid]: prof }));
        }
      })
    );
    fetchAllowedContactViewerMap(myProfile.uid, boundedUids).then((map) => {
      setPeerAllowedMap((prev) => ({ ...prev, ...map }));
    });
    return () => {
      unsubs.forEach((u) => u());
    };
  }, [myProfile?.uid, directPeerKey]);

  const handleRefreshVerification = async () => {
    if (!auth.currentUser) return;
    await auth.currentUser.reload();
    await ensureFreshVerifiedToken(auth.currentUser);
    if (isUserIdentityVerified(auth.currentUser)) {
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

  if (!authReady || loadingProfile) {
    return (
      <div className="min-h-screen bg-white dark:bg-[#0B141A] flex items-center justify-center">
        <div className="text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-emerald-600 text-white font-display font-bold text-2xl flex items-center justify-center mx-auto">
            W
          </div>
          <p className="text-xs text-slate-500">Loading WAQAS CHAT...</p>
        </div>
      </div>
    );
  }

  const isVerified = isUserIdentityVerified(firebaseUser);

  if (!firebaseUser || !isVerified) {
    return (
      <ErrorBoundary>
        <AuthView
          language={language}
          theme={theme}
          onToggleLanguage={() => handleLanguageChange(language === 'en' ? 'ur' : 'en')}
          onToggleTheme={() => handleThemeChange(theme === 'light' ? 'dark' : 'light')}
          pendingVerificationUser={Boolean(firebaseUser && !isVerified)}
          onRefreshVerification={handleRefreshVerification}
        />
      </ErrorBoundary>
    );
  }

  if (profileLoadError) {
    const cachedRaw = localStorage.getItem(`waqas_cached_profile_${firebaseUser.uid}`);
    return (
      <div className="min-h-screen bg-white dark:bg-[#0B141A] text-slate-900 dark:text-slate-100 flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-rose-200 dark:border-rose-900 bg-rose-50/70 dark:bg-[#111B21] p-6 space-y-4">
          <h1 className="font-display text-lg font-bold text-rose-700 dark:text-rose-400">
            Could Not Load WAQAS CHAT Profile
          </h1>
          <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
            {profileLoadError}
          </p>
          <div className="flex flex-col gap-2">
            {cachedRaw && (
              <button
                type="button"
                onClick={() => {
                  try {
                    const cachedProf = JSON.parse(cachedRaw) as UserProfile;
                    setMyProfile(cachedProf);
                    setProfileLoadError('');
                    setPinUnlocked(true);
                    setActiveTab('nearby');
                  } catch {
                    // ignore invalid cache
                  }
                }}
                className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
              >
                Open WAQAS NEARBY CHAT (Offline Mode)
              </button>
            )}
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => loadAccountDocs(firebaseUser)}
                className="flex-1 py-2.5 px-4 rounded-xl border border-emerald-600 text-emerald-700 dark:text-emerald-400 text-xs font-semibold"
              >
                Retry
              </button>
              <button
                type="button"
                onClick={handleSafeSignOut}
                className="py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
              >
                Sign Out
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!myProfile) {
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
      badge: inbox.reduce((acc, item) => acc + (item.archived ? 0 : item.unreadCount), 0),
    },
    { id: 'online', label: t(language, 'onlineTab'), icon: <Activity className="w-5 h-5" /> },
    { id: 'nearby', label: t(language, 'nearby'), icon: <Wifi className="w-5 h-5" /> },
    { id: 'updates', label: t(language, 'updates'), icon: <Radio className="w-5 h-5" /> },
    { id: 'calls', label: t(language, 'calls'), icon: <Phone className="w-5 h-5" /> },
    { id: 'contacts', label: t(language, 'contacts'), icon: <Users className="w-5 h-5" /> },
    { id: 'settings', label: t(language, 'settings'), icon: <Settings className="w-5 h-5" /> },
  ];

  const isMobileChatOpen = activeTab === 'chats' && Boolean(selectedEntry);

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
      <div className="h-[100dvh] w-full overflow-hidden bg-white dark:bg-[#0B141A] text-slate-900 dark:text-slate-100 flex flex-col md:flex-row">
        {privateInfo?.pinHash && !pinUnlocked && (
          <PinLockOverlay
            uid={myProfile.uid}
            pinHash={privateInfo.pinHash}
            biometricEnabled={privateInfo.biometricEnabled}
            onUnlock={() => setPinUnlocked(true)}
            onSignOut={handleSafeSignOut}
          />
        )}

        {/* Desktop Left Navigation Rail */}
        <aside className="hidden md:flex flex-col items-center justify-between w-[72px] py-4 border-e border-slate-200 dark:border-slate-800 bg-emerald-50/40 dark:bg-[#111B21] shrink-0">
          <div className="space-y-6 flex flex-col items-center w-full">
            <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white font-display font-bold text-lg flex items-center justify-center">
              W
            </div>
            <nav className="space-y-2 flex flex-col items-center w-full px-2">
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

          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 border border-emerald-200 dark:border-emerald-800 overflow-hidden flex items-center justify-center font-semibold text-emerald-700"
            title={myProfile.fullName}
          >
            {myProfile.photoUrl ? (
              <img src={myProfile.photoUrl} alt={myProfile.fullName} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
            ) : (
              myProfile.fullName.slice(0, 1).toUpperCase()
            )}
          </button>
        </aside>

        {/* Main Content Region */}
        <div className={`flex-1 flex min-w-0 min-h-0 overflow-hidden ${isMobileChatOpen ? 'pb-0' : 'pb-16 md:pb-0'}`}>
          {activeTab === 'chats' && (
            <>
              {/* Conversation List Pane */}
              <section
                className={`${
                  selectedConvId ? 'hidden md:flex' : 'flex'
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
                        <p className="text-[11px] text-emerald-600 dark:text-emerald-400">
                          {t(language, 'tagline')}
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

                  {filteredInbox.length === 0 ? (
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
                        <button
                          type="button"
                          onClick={() => setActiveTab('contacts')}
                          className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
                        >
                          {t(language, 'newChat')}
                        </button>
                      )}
                    </div>
                  ) : (
                    filteredInbox.map((entry) => {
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
                            {showSidebarPhoto && (peerProf?.photoUrl || entry.photoUrl) ? (
                              <img src={peerProf?.photoUrl || entry.photoUrl} alt={entry.title} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                            ) : (
                              entry.title.slice(0, 1).toUpperCase()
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
                              <p className="text-sm font-semibold truncate">{entry.title}</p>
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
              {selectedEntry ? (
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
              language={language}
              onStartChat={handleStartChatWithPeer}
              onOpenPrivacySettings={() => {
                setSettingsInitialSection('privacy');
                setActiveTab('settings');
              }}
            />
          )}

          {activeTab === 'nearby' && (
            <NearbyChatPanel myProfile={myProfile} language={language} />
          )}

          {activeTab === 'updates' && (
            <UpdatesPanel
              myProfile={myProfile}
              contacts={contacts}
              language={language}
              onOpenChatConv={(convId) => {
                setPendingOpenConvId(convId);
                setActiveTab('chats');
              }}
              onProfileUpdated={async () => {
                if (firebaseUser) await loadAccountDocs(firebaseUser);
              }}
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

          {activeTab === 'settings' && (
            <SettingsPanel
              myProfile={myProfile}
              privateInfo={privateInfo}
              contacts={contacts}
              language={language}
              theme={theme}
              initialSection={settingsInitialSection}
              onLanguageChange={handleLanguageChange}
              onThemeChange={handleThemeChange}
              onProfileUpdated={async () => {
                if (firebaseUser) await loadAccountDocs(firebaseUser);
              }}
              onSignOut={handleSafeSignOut}
            />
          )}
        </div>

        {/* Mobile Bottom Tab Navigation (hidden inside active chat) */}
        {!isMobileChatOpen && (
          <nav className="md:hidden fixed bottom-0 left-0 right-0 z-40 h-16 bg-white/95 dark:bg-[#111B21]/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 grid grid-cols-7 items-center">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (item.id === 'settings') setSettingsInitialSection('profile');
                  setActiveTab(item.id);
                  if (item.id !== 'chats') setSelectedConvId(null);
                }}
                className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 ${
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
              if (firebaseUser) await loadAccountDocs(firebaseUser);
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

        <OfflineIndicator />
      </div>
    </ErrorBoundary>
  );
}
