import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  MessageSquare,
  RefreshCw,
  Search,
  Shield,
  Users,
} from 'lucide-react';
import { t } from '../i18n/translations';
import {
  fetchAllowedContactViewerMap,
  searchRegisteredUsers,
  subscribeRegisteredUsersDirectory,
} from '../lib/chatService';
import { loadCachedPeerProfiles, saveCachedPeerProfiles } from '../lib/offlineStore';
import { presenceService } from '../lib/presenceService';
import {
  canSeeUserProfilePhoto,
  resolveVisiblePresence,
  sortUsersByPresence,
} from '../lib/presenceUtils';
import {
  ContactRecord,
  Language,
  PrivacyScope,
  UserProfile,
} from '../types/chat';

interface OnlineStatusPanelProps {
  myProfile: UserProfile;
  contacts: ContactRecord[];
  language: Language;
  onStartChat: (peer: UserProfile) => void;
  onOpenPrivacySettings: () => void;
}

function formatScopeLabel(scope: PrivacyScope | undefined, language: Language): string {
  if (scope === 'contacts') return t(language, 'myContacts');
  if (scope === 'nobody') return t(language, 'nobody');
  return t(language, 'everyone');
}

export const OnlineStatusPanel: React.FC<OnlineStatusPanelProps> = ({
  myProfile,
  contacts,
  language,
  onStartChat,
  onOpenPrivacySettings,
}) => {
  const [directoryUsers, setDirectoryUsers] = useState<UserProfile[]>([]);
  const [extraSearchUsers, setExtraSearchUsers] = useState<UserProfile[]>([]);
  const [allowedViewersMap, setAllowedViewersMap] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'online'>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [loadingDirectory, setLoadingDirectory] = useState(true);
  const [, setPresenceTick] = useState(0);

  // Subscribe to real-time presence engine updates & keep relative "last seen" labels fresh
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

  // Real-time bounded Firestore user directory listener + immediate IndexedDB cache hydration
  useEffect(() => {
    let active = true;
    loadCachedPeerProfiles().then((cached) => {
      if (!active) return;
      const cachedList = (Object.values(cached) as UserProfile[]).filter(
        (u) => u.uid !== myProfile.uid
      );
      if (cachedList.length > 0) {
        setDirectoryUsers((prev) => (prev.length > 0 ? prev : cachedList));
        setLoadingDirectory(false);
      } else if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setLoadingDirectory(false);
      }
    });

    const safetyTimer = window.setTimeout(() => {
      if (active) setLoadingDirectory(false);
    }, 3500);

    const unsub = subscribeRegisteredUsersDirectory(myProfile.uid, (users) => {
      if (!active) return;
      setDirectoryUsers(users);
      setLoadingDirectory(false);
      saveCachedPeerProfiles(users).catch(() => {});
    });
    return () => {
      active = false;
      window.clearTimeout(safetyTimer);
      unsub();
    };
  }, [myProfile.uid]);

  const loadAllowedContactMap = useCallback(
    async (users: UserProfile[]) => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      const targetUids = users
        .filter(
          (u) =>
            u.privacyOnline === 'contacts' ||
            u.privacyLastSeen === 'contacts' ||
            u.privacyProfilePhoto === 'contacts'
        )
        .map((u) => u.uid);
      if (targetUids.length === 0) return;
      try {
        const map = await fetchAllowedContactViewerMap(myProfile.uid, targetUids);
        setAllowedViewersMap((prev) => ({ ...prev, ...map }));
      } catch {
        // ignore offline/transient errors
      }
    },
    [myProfile.uid]
  );

  // Merge directory + search results cleanly without duplicates
  const allUsers = useMemo(() => {
    const map = new Map<string, UserProfile>();
    directoryUsers.forEach((u) => map.set(u.uid, u));
    extraSearchUsers.forEach((u) => map.set(u.uid, u));
    return Array.from(map.values());
  }, [directoryUsers, extraSearchUsers]);

  // Fetch non-PII contact permission flags for users using "My contacts" privacy scope
  useEffect(() => {
    loadAllowedContactMap(allUsers);
  }, [allUsers, loadAllowedContactMap]);

  // Trigger extra server query if search term isn't only matched locally
  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2 || (typeof navigator !== 'undefined' && !navigator.onLine)) {
      setExtraSearchUsers([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      try {
        const list = await searchRegisteredUsers(q, myProfile.uid);
        setExtraSearchUsers(list);
      } catch {
        // ignore transient search error
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchQuery, myProfile.uid]);

  const handleRefresh = async () => {
    setRefreshing(true);
    presenceService.refresh();
    await loadAllowedContactMap(allUsers);
    setPresenceTick((n) => n + 1);
    window.setTimeout(() => setRefreshing(false), 350);
  };

  const myConnectionState = presenceService.getConnectionState();
  const serverNowMs = presenceService.getServerNowMs();

  const mySelfResolved = resolveVisiblePresence({
    viewerUid: myProfile.uid,
    targetProfile: myProfile,
    realtimePresence: presenceService.getUserPresence(myProfile.uid),
    targetAllowsViewerAsContact: true,
    viewerConnectionState: myConnectionState,
    language,
    nowMs: serverNowMs,
  });

  const savedNameByUid = useMemo(() => {
    const map = new Map<string, string>();
    contacts.forEach((c) => {
      if (c.displayName) map.set(c.contactUid, c.displayName);
    });
    return map;
  }, [contacts]);

  const resolvedRows = useMemo(() => {
    const entries = allUsers.map((profile) => {
      const targetAllowsViewer = Boolean(allowedViewersMap[profile.uid]);
      const realtimePresence = presenceService.getUserPresence(profile.uid);
      const resolved = resolveVisiblePresence({
        viewerUid: myProfile.uid,
        targetProfile: profile,
        realtimePresence,
        targetAllowsViewerAsContact: targetAllowsViewer,
        viewerConnectionState: myConnectionState,
        language,
        nowMs: serverNowMs,
      });
      const showPhoto = canSeeUserProfilePhoto(
        myProfile.uid,
        profile,
        targetAllowsViewer
      );
      return {
        profile,
        displayName: savedNameByUid.get(profile.uid) || profile.fullName,
        resolved,
        showPhoto,
      };
    });

    const sorted = sortUsersByPresence(entries);

    const q = searchQuery.trim().toLowerCase().replace(/^@/, '');
    return sorted.filter((row) => {
      if (filterMode === 'online' && !row.resolved.showOnlineIndicator) {
        return false;
      }
      if (!q) return true;
      return (
        row.displayName.toLowerCase().includes(q) ||
        row.profile.fullName.toLowerCase().includes(q) ||
        row.profile.usernameLower.includes(q) ||
        row.profile.waqasId.toLowerCase().includes(q)
      );
    });
  }, [
    allUsers,
    allowedViewersMap,
    myProfile.uid,
    myConnectionState,
    language,
    serverNowMs,
    savedNameByUid,
    searchQuery,
    filterMode,
  ]);

  const visibleOnlineCount = useMemo(() => {
    return allUsers.filter((profile) => {
      const resolved = resolveVisiblePresence({
        viewerUid: myProfile.uid,
        targetProfile: profile,
        realtimePresence: presenceService.getUserPresence(profile.uid),
        targetAllowsViewerAsContact: Boolean(allowedViewersMap[profile.uid]),
        viewerConnectionState: myConnectionState,
        language,
        nowMs: serverNowMs,
      });
      return resolved.showOnlineIndicator;
    }).length;
  }, [allUsers, allowedViewersMap, myProfile.uid, myConnectionState, language, serverNowMs]);

  return (
    <div className="flex-1 overflow-y-auto p-6 max-w-4xl mx-auto w-full space-y-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Activity className="w-5 h-5 text-emerald-600" />
            <span>{t(language, 'onlineStatusTitle')}</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t(language, 'onlineStatusSubtitle')}
          </p>
        </div>

        <button
          type="button"
          onClick={handleRefresh}
          disabled={refreshing}
          className="px-3.5 py-2 rounded-xl border border-emerald-200 dark:border-emerald-800 bg-white dark:bg-[#111B21] text-emerald-700 dark:text-emerald-400 text-xs font-semibold flex items-center gap-1.5 hover:bg-emerald-50 dark:hover:bg-slate-800 disabled:opacity-60"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          <span>{t(language, 'refreshStatus')}</span>
        </button>
      </div>

      {/* Current User Presence Summary Card */}
      <section className="rounded-2xl border border-emerald-200 dark:border-emerald-900/70 bg-emerald-50/60 dark:bg-[#111B21] p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="relative w-11 h-11 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center overflow-hidden shrink-0">
            {myProfile.photoUrl ? (
              <img
                src={myProfile.photoUrl}
                alt={myProfile.fullName}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              myProfile.fullName.slice(0, 1).toUpperCase()
            )}
            {mySelfResolved.showOnlineIndicator && (
              <span
                className="absolute bottom-0 right-0 w-3 h-3 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#111B21]"
                aria-hidden="true"
              />
            )}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <p className="text-sm font-semibold truncate">{myProfile.fullName}</p>
              <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                {mySelfResolved.statusLabel}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
              @{myProfile.username} · {t(language, 'online')}:{' '}
              {formatScopeLabel(myProfile.privacyOnline, language)} ·{' '}
              {t(language, 'lastSeen')}:{' '}
              {formatScopeLabel(myProfile.privacyLastSeen, language)}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onOpenPrivacySettings}
          className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-xs font-medium flex items-center gap-1.5 hover:bg-emerald-50 dark:hover:bg-slate-800"
        >
          <Shield className="w-3.5 h-3.5 text-emerald-600" />
          <span>{t(language, 'privacySettingsBtn')}</span>
        </button>
      </section>

      {/* Search & Filter Controls */}
      <div className="flex flex-col sm:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute top-3 left-3" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t(language, 'searchUsersPlaceholder')}
            className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
        </div>

        <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-emerald-50/70 dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 shrink-0">
          <button
            type="button"
            onClick={() => setFilterMode('all')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
              filterMode === 'all'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            {t(language, 'allUsers')} ({allUsers.length})
          </button>
          <button
            type="button"
            onClick={() => setFilterMode('online')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
              filterMode === 'online'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            {t(language, 'onlineOnly')} ({visibleOnlineCount})
          </button>
        </div>
      </div>

      {/* Sorted Users List (Currently Active & Online first, then Offline) */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
        {loadingDirectory && allUsers.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            Loading WAQAS CHAT users...
          </div>
        ) : resolvedRows.length === 0 ? (
          <div className="p-8 text-center space-y-2">
            <Users className="w-7 h-7 text-slate-400 mx-auto" />
            <p className="text-xs text-slate-500">{t(language, 'noUsersMatched')}</p>
          </div>
        ) : (
          resolvedRows.map(({ profile, displayName, resolved, showPhoto }) => (
            <div
              key={profile.uid}
              className="p-4 flex items-center justify-between gap-3 hover:bg-emerald-50/40 dark:hover:bg-slate-900/50 transition-colors"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="relative w-11 h-11 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
                  {showPhoto ? (
                    <img
                      src={profile.photoUrl}
                      alt={displayName}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    displayName.slice(0, 1).toUpperCase()
                  )}
                  {resolved.showOnlineIndicator && (
                    <span
                      className="absolute bottom-0 right-0 w-3 h-3 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#111B21]"
                      title={resolved.statusLabel}
                    />
                  )}
                </div>

                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                      {displayName}
                    </p>
                    <span className="text-xs text-slate-400 truncate">@{profile.username}</span>
                  </div>

                  <div className="flex items-center gap-1.5 mt-0.5">
                    {resolved.showOnlineIndicator ? (
                      <>
                        <span
                          className="w-2 h-2 rounded-full bg-emerald-500 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400 truncate">
                          {resolved.statusLabel}
                        </span>
                      </>
                    ) : (
                      <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {resolved.statusLabel}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => onStartChat(profile)}
                className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5 shrink-0"
              >
                <MessageSquare className="w-3.5 h-3.5" />
                <span>{t(language, 'openChat')}</span>
              </button>
            </div>
          ))
        )}
      </section>
    </div>
  );
};
