import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signOut, User } from 'firebase/auth';
import {
  Activity,
  Archive,
  Link2,
  MessageSquare,
  Phone,
  Pin,
  Plus,
  Radio,
  Search,
  Settings,
  ShieldAlert,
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
import { PinLockOverlay } from './components/PinLockOverlay';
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
  registerOrTouchCurrentDevice,
  startDirectConversation,
  subscribeContacts,
  subscribeInbox,
  subscribeLinkedDevices,
  subscribeUserProfile,
  syncAllowedViewersFromContacts,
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

  // Modals & Call state
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [showJoinGroup, setShowJoinGroup] = useState(false);
  const [infoModal, setInfoModal] = useState<{
    conv: Conversation;
    members: ConversationMember[];
  } | null>(null);
  const [activeCall, setActiveCall] = useState<ActiveCallSession | null>(null);
  const [securityAlert, setSecurityAlert] = useState('');
  const handleSafeSignOutRef = useRef<() => Promise<void>>(async () => {});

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
      if (!navigator.onLine && cachedRaw) {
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
        setProfileLoadError('');
        await presenceService.stop(false).catch(() => {});
      }
    });
    return unsub;
  }, [loadAccountDocs]);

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

    const unsubInbox = subscribeInbox(myProfile.uid, setInbox);
    const unsubContacts = subscribeContacts(myProfile.uid, (list) => {
      setContacts(list);
      syncAllowedViewersFromContacts(myProfile.uid, list).catch(() => {});
    });

    const unsubWs = wsClient.subscribe((evt) => {
      if (evt.type === 'device:revoked' && (!evt.deviceId || evt.deviceId === deviceMeta.deviceId)) {
        handleSafeSignOutRef.current().catch(() => {});
        return;
      }
      if (evt.type === 'call:invite' && typeof evt.callId === 'string') {
        setActiveCall({
          callId: evt.callId,
          direction: 'incoming',
          callType: evt.callType === 'video' ? 'video' : 'voice',
          peerUid: String(evt.callerId),
          peerName: String(evt.callerName || 'Incoming Call'),
          peerPhoto: String(evt.callerPhoto || ''),
          remoteOffer: evt.offer as RTCSessionDescriptionInit,
        });
        if (
          'Notification' in window &&
          Notification.permission === 'granted' &&
          document.hidden &&
          privateInfo?.notifyCalls !== false
        ) {
          new Notification(`Incoming ${evt.callType} call`, {
            body: String(evt.callerName || 'WAQAS CHAT'),
          });
        }
      } else if (evt.type === 'notify:event') {
        if (evt.kind === 'device_linked') {
          setSecurityAlert(String(evt.body || 'A new device was linked to your WAQAS CHAT account.'));
        }
        if (
          'Notification' in window &&
          Notification.permission === 'granted' &&
          document.hidden &&
          privateInfo?.notifyMessages !== false
        ) {
          new Notification(String(evt.title || 'WAQAS CHAT'), {
            body: String(evt.body || 'New message'),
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
  }, [myProfile?.uid, privateInfo?.notifyCalls, privateInfo?.notifyMessages]);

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

  // Live onSnapshot subscriptions for active direct chat peers (privacy, photo, lastSeen updates reflect live)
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

  const filteredInbox = useMemo(() => {
    const q = chatSearch.trim().toLowerCase();
    return inbox
      .filter((entry) => {
        if (chatFilter === 'archived') return entry.archived;
        if (chatFilter === 'unread') return !entry.archived && entry.unreadCount > 0;
        return !entry.archived;
      })
      .filter((entry) => !q || entry.title.toLowerCase().includes(q))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return 0;
      });
  }, [inbox, chatSearch, chatFilter]);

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

  return (
    <ErrorBoundary>
      <div className="h-screen w-screen overflow-hidden bg-white dark:bg-[#0B141A] text-slate-900 dark:text-slate-100 flex flex-col md:flex-row">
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
        <div className="flex-1 flex min-w-0 overflow-hidden pb-16 md:pb-0">
          {activeTab === 'chats' && (
            <>
              {/* Conversation List Pane */}
              <section
                className={`${
                  selectedConvId ? 'hidden md:flex' : 'flex'
                } flex-col w-full md:w-[340px] lg:w-[370px] border-e border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] shrink-0`}
              >
                <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3">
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
                </div>

                {/* Chat list */}
                <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredInbox.length === 0 ? (
                    <div className="p-8 text-center space-y-3">
                      <p className="text-sm font-semibold">{t(language, 'noChatsTitle')}</p>
                      <p className="text-xs text-slate-500">{t(language, 'noChatsHint')}</p>
                      <button
                        type="button"
                        onClick={() => setActiveTab('contacts')}
                        className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
                      >
                        {t(language, 'newChat')}
                      </button>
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

                      return (
                        <button
                          key={entry.convId}
                          type="button"
                          onClick={() => setSelectedConvId(entry.convId)}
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
                                {entry.lastMessagePreview}
                              </p>
                              <div className="flex items-center gap-1 shrink-0">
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
                  allInboxEntries={inbox}
                  onBack={() => setSelectedConvId(null)}
                  onStartCall={handleStartCallWithPeer}
                  onOpenInfo={(conv, members) => setInfoModal({ conv, members })}
                  onToggleBlockPeer={handleToggleBlockPeer}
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
                setSelectedConvId(convId);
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

        {/* Mobile Bottom Tab Navigation (<= 15% sticky height, >= 44px touch targets) */}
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
            onClose={() => setInfoModal(null)}
            onLeftGroup={() => {
              setInfoModal(null);
              setSelectedConvId(null);
            }}
          />
        )}

        {activeCall && (
          <CallOverlay
            session={activeCall}
            language={language}
            onClose={() => setActiveCall(null)}
          />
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
