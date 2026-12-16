import React, { useEffect, useState } from 'react';
import {
  Ban,
  MessageSquare,
  Phone,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  UserPlus,
  Users,
  Video,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import {
  addOrUpdateContact,
  fetchAllowedContactViewerMap,
  searchRegisteredUsers,
  submitAbuseReport,
  subscribeUserProfile,
} from '../lib/chatService';
import { loadCachedPeerProfiles, saveCachedPeerProfiles } from '../lib/offlineStore';
import { presenceService } from '../lib/presenceService';
import { canSeeUserProfilePhoto, resolveVisiblePresence } from '../lib/presenceUtils';
import { ContactRecord, Language, UserProfile } from '../types/chat';

interface ContactsPanelProps {
  myProfile: UserProfile;
  contacts: ContactRecord[];
  language: Language;
  onStartChat: (peer: UserProfile) => void;
  onStartCall: (peer: UserProfile, type: 'voice' | 'video') => void;
}

export const ContactsPanel: React.FC<ContactsPanelProps> = ({
  myProfile,
  contacts,
  language,
  onStartChat,
  onStartCall,
}) => {
  const [queryText, setQueryText] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<UserProfile[]>([]);
  const [savedProfiles, setSavedProfiles] = useState<Record<string, UserProfile>>({});
  const [allowedViewersMap, setAllowedViewersMap] = useState<Record<string, boolean>>({});
  const [syncMessage, setSyncMessage] = useState('');
  const [profileModalUser, setProfileModalUser] = useState<UserProfile | null>(null);
  const [busyUid, setBusyUid] = useState<string | null>(null);
  const [, setPresenceTick] = useState(0);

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

  useEffect(() => {
    let active = true;
    loadCachedPeerProfiles().then((cached) => {
      if (active && Object.keys(cached).length > 0) {
        setSavedProfiles((prev) => ({ ...cached, ...prev }));
      }
    });
    const unsubs: Array<() => void> = [];
    for (const c of contacts.slice(0, 100)) {
      unsubs.push(
        subscribeUserProfile(c.contactUid, (prof) => {
          if (prof) {
            setSavedProfiles((prev) => ({ ...prev, [c.contactUid]: prof }));
            saveCachedPeerProfiles([prof]).catch(() => {});
          }
        })
      );
    }
    return () => {
      active = false;
      unsubs.forEach((u) => u());
    };
  }, [contacts]);

  useEffect(() => {
    const uids = Array.from(
      new Set([
        ...contacts.map((c) => c.contactUid),
        ...searchResults.map((u) => u.uid),
      ])
    );
    if (uids.length === 0) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    let active = true;
    fetchAllowedContactViewerMap(myProfile.uid, uids)
      .then((map) => {
        if (active) setAllowedViewersMap((prev) => ({ ...prev, ...map }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [contacts, searchResults, myProfile.uid]);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = queryText.trim();
    if (!raw) return;
    setSyncMessage('');

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const q = raw.toLowerCase().replace(/^@/, '');
      const localMatches = (Object.values(savedProfiles) as UserProfile[]).filter(
        (u) =>
          u.uid !== myProfile.uid &&
          (u.fullName.toLowerCase().includes(q) ||
            u.usernameLower?.includes(q) ||
            u.waqasId?.toLowerCase().includes(q))
      );
      setSearchResults(localMatches);
      setSyncMessage(
        localMatches.length > 0
          ? 'Offline Mode: showing matching cached contacts only. Connect to the internet to discover new users.'
          : 'Offline Mode: cannot search uncached users without internet.'
      );
      return;
    }

    setSearching(true);
    try {
      const list = await searchRegisteredUsers(raw, myProfile.uid);
      setSearchResults(list);
      if (list.length > 0) {
        saveCachedPeerProfiles(list).catch(() => {});
      }
    } catch {
      setSyncMessage('Could not reach the user directory right now. Check your connection.');
    } finally {
      setSearching(false);
    }
  };

  const handleSyncDeviceContacts = async () => {
    setSyncMessage('');
    const nav = navigator as Navigator & {
      contacts?: {
        select: (
          props: string[],
          opts?: { multiple?: boolean }
        ) => Promise<Array<{ name?: string[]; tel?: string[]; email?: string[] }>>;
      };
    };

    if (!nav.contacts?.select) {
      setSyncMessage(
        'Device Contact Picker API is only available in supported mobile browsers (e.g. Chrome on Android). Use the search bar above to discover users by username, phone, or permitted email.'
      );
      return;
    }

    try {
      const picked = await nav.contacts.select(['name', 'tel', 'email'], { multiple: true });
      let matchedCount = 0;
      for (const item of picked) {
        const candidates = [...(item.tel || []), ...(item.email || [])];
        for (const c of candidates) {
          const matches = await searchRegisteredUsers(c, myProfile.uid);
          for (const m of matches) {
            await addOrUpdateContact(myProfile.uid, m.uid, m.fullName, false);
            matchedCount += 1;
          }
        }
      }
      setSyncMessage(`Synced ${picked.length} device contact(s); matched ${matchedCount} WAQAS CHAT user(s).`);
    } catch {
      setSyncMessage('Contact permission was declined or canceled.');
    }
  };

  const contactByUid = new Map(contacts.map((c) => [c.contactUid, c]));

  const handleToggleBlockUser = async (peer: UserProfile) => {
    const existing = contactByUid.get(peer.uid);
    const nextBlocked = !existing?.blocked;
    setBusyUid(peer.uid);
    try {
      await addOrUpdateContact(
        myProfile.uid,
        peer.uid,
        existing?.displayName || peer.fullName,
        nextBlocked
      );
      setSyncMessage(
        nextBlocked
          ? `${peer.fullName} has been blocked. They can no longer send you messages or call you.`
          : `${peer.fullName} has been unblocked.`
      );
    } finally {
      setBusyUid(null);
    }
  };

  const modalContact = profileModalUser ? contactByUid.get(profileModalUser.uid) : undefined;
  const modalIsBlocked = Boolean(modalContact?.blocked);
  const modalAllowsContact = profileModalUser
    ? Boolean(allowedViewersMap[profileModalUser.uid])
    : false;
  const modalShowPhoto = profileModalUser
    ? canSeeUserProfilePhoto(myProfile.uid, profileModalUser, modalAllowsContact)
    : false;
  const modalPresence = profileModalUser
    ? resolveVisiblePresence({
        viewerUid: myProfile.uid,
        targetProfile: profileModalUser,
        realtimePresence: presenceService.getUserPresence(profileModalUser.uid),
        targetAllowsViewerAsContact: modalAllowsContact,
        viewerConnectionState: presenceService.getConnectionState(),
        language,
        nowMs: presenceService.getServerNowMs(),
      })
    : null;

  return (
    <div className="flex-1 overflow-y-auto p-6 max-w-3xl mx-auto w-full space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold">{t(language, 'contacts')}</h2>
          <p className="text-xs text-slate-500">
            Find registered WAQAS CHAT users by @username, mobile number, or permitted email
          </p>
        </div>
        <button
          type="button"
          onClick={handleSyncDeviceContacts}
          className="px-3.5 py-2 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 text-xs font-medium flex items-center gap-1.5 hover:bg-emerald-50 dark:hover:bg-emerald-950/30"
        >
          <Users className="w-4 h-4" />
          <span>Sync Device Contacts</span>
        </button>
      </div>

      {syncMessage && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-300">
          {syncMessage}
        </div>
      )}

      {/* Search Bar */}
      <form onSubmit={handleSearch} className="flex gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute top-3 left-3" />
          <input
            type="text"
            value={queryText}
            onChange={(e) => setQueryText(e.target.value)}
            placeholder="Search @username, +92300..., or email"
            className="w-full pl-10 pr-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
        </div>
        <button
          type="submit"
          disabled={searching}
          className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold"
        >
          {searching ? 'Searching...' : t(language, 'search')}
        </button>
      </form>

      {/* Search Results */}
      {searchResults.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-500">Discovered Users</h3>
          <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-2xl bg-white dark:bg-[#111B21]">
            {searchResults.map((user) => {
              const saved = contactByUid.get(user.uid);
              const allowsContact = Boolean(allowedViewersMap[user.uid]);
              const showPhoto = canSeeUserProfilePhoto(myProfile.uid, user, allowsContact);
              const resolved = resolveVisiblePresence({
                viewerUid: myProfile.uid,
                targetProfile: user,
                realtimePresence: presenceService.getUserPresence(user.uid),
                targetAllowsViewerAsContact: allowsContact,
                viewerConnectionState: presenceService.getConnectionState(),
                language,
                nowMs: presenceService.getServerNowMs(),
              });
              return (
                <div key={user.uid} className="p-4 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setProfileModalUser(user)}
                    className="flex items-center gap-3 min-w-0 text-left flex-1"
                  >
                    <div className="relative w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
                      {showPhoto ? (
                        <img src={user.photoUrl} alt={user.fullName} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                      ) : (
                        user.fullName.slice(0, 1).toUpperCase()
                      )}
                      {resolved.showOnlineIndicator && (
                        <span
                          className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#111B21]"
                          title={resolved.statusLabel}
                        />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold truncate">
                        {user.fullName}{' '}
                        {saved?.blocked && <span className="text-rose-500 text-xs">(Blocked)</span>}
                      </p>
                      <p className="text-xs text-slate-500 truncate">
                        @{user.username} ·{' '}
                        <span className={resolved.showOnlineIndicator ? 'text-emerald-600 dark:text-emerald-400 font-medium' : ''}>
                          {resolved.statusLabel}
                        </span>
                      </p>
                    </div>
                  </button>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => addOrUpdateContact(myProfile.uid, user.uid, user.fullName, Boolean(saved?.blocked))}
                      className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-slate-800"
                      title={saved ? 'Saved contact' : 'Add to contacts'}
                    >
                      {saved ? <UserCheck className="w-4 h-4 text-emerald-600" /> : <UserPlus className="w-4 h-4" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => onStartChat(user)}
                      className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium flex items-center gap-1"
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>Chat</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Saved Contacts */}
      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-slate-500">Saved Contacts ({contacts.length})</h3>
        {contacts.length === 0 ? (
          <div className="p-6 rounded-2xl border border-slate-200 dark:border-slate-800 text-center text-xs text-slate-500">
            No saved contacts yet. Search for a registered user above to add them.
          </div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-2xl bg-white dark:bg-[#111B21]">
            {contacts.map((c) => {
              const peer = savedProfiles[c.contactUid];
              const allowsContact = Boolean(allowedViewersMap[c.contactUid]);
              const showPhoto = peer
                ? canSeeUserProfilePhoto(myProfile.uid, peer, allowsContact)
                : false;
              const resolved = peer
                ? resolveVisiblePresence({
                    viewerUid: myProfile.uid,
                    targetProfile: peer,
                    realtimePresence: presenceService.getUserPresence(peer.uid),
                    targetAllowsViewerAsContact: allowsContact,
                    viewerConnectionState: presenceService.getConnectionState(),
                    language,
                    nowMs: presenceService.getServerNowMs(),
                  })
                : null;
              return (
                <div key={c.contactUid} className="p-4 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    disabled={!peer}
                    onClick={() => peer && setProfileModalUser(peer)}
                    className="flex items-center gap-3 min-w-0 text-left flex-1 disabled:cursor-default"
                  >
                    <div className="relative w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
                      {showPhoto && peer ? (
                        <img src={peer.photoUrl} alt={c.displayName} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                      ) : (
                        c.displayName.slice(0, 1).toUpperCase()
                      )}
                      {resolved?.showOnlineIndicator && (
                        <span
                          className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#111B21]"
                          title={resolved.statusLabel}
                        />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold truncate">
                        {c.displayName} {c.blocked && <span className="text-rose-500 text-xs">(Blocked)</span>}
                      </p>
                      <p className="text-xs text-slate-500 truncate">
                        {peer ? (
                          <>
                            @{peer.username} ·{' '}
                            <span className={resolved?.showOnlineIndicator ? 'text-emerald-600 dark:text-emerald-400 font-medium' : ''}>
                              {resolved?.statusLabel || 'Offline'}
                            </span>
                          </>
                        ) : typeof navigator !== 'undefined' && !navigator.onLine ? (
                          'Offline (cached contact)'
                        ) : (
                          'Loading profile...'
                        )}
                      </p>
                    </div>
                  </button>

                  {peer && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => onStartChat(peer)}
                        className="p-2 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 text-emerald-600"
                        title="Message"
                      >
                        <MessageSquare className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        disabled={c.blocked}
                        onClick={() => onStartCall(peer, 'voice')}
                        className="p-2 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 disabled:opacity-40"
                        title="Voice Call"
                      >
                        <Phone className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        disabled={c.blocked}
                        onClick={() => onStartCall(peer, 'video')}
                        className="p-2 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 disabled:opacity-40"
                        title="Video Call"
                      >
                        <Video className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        disabled={busyUid === peer.uid}
                        onClick={() => handleToggleBlockUser(peer)}
                        className={`px-2.5 py-1.5 rounded-lg border text-xs font-medium ${
                          c.blocked
                            ? 'border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400'
                            : 'border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {c.blocked ? 'Unblock' : 'Block'}
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await submitAbuseReport({
                            reporterId: myProfile.uid,
                            targetType: 'user',
                            targetId: c.contactUid,
                            reason: 'Abuse / spam',
                            details: `Reported contact ${c.displayName}`,
                          });
                          setSyncMessage('User reported.');
                        }}
                        className="p-2 rounded-xl text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                        title="Report user"
                      >
                        <ShieldAlert className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Contact / User Profile Modal */}
      {profileModalUser && (
        <div
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
          onClick={() => setProfileModalUser(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-sm w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-6 space-y-5"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display font-bold text-base">Contact Profile</h3>
              <button
                type="button"
                onClick={() => setProfileModalUser(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-col items-center text-center space-y-2">
              <div className="w-20 h-20 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold text-2xl flex items-center justify-center overflow-hidden">
                {modalShowPhoto ? (
                  <img
                    src={profileModalUser.photoUrl}
                    alt={profileModalUser.fullName}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  profileModalUser.fullName.slice(0, 1).toUpperCase()
                )}
              </div>
              <div>
                <h4 className="text-lg font-bold">{profileModalUser.fullName}</h4>
                <p className="text-xs text-slate-500">
                  @{profileModalUser.username} · {modalPresence?.statusLabel || 'Offline'}
                </p>
                {profileModalUser.waqasId && (
                  <p className="text-[11px] font-mono text-emerald-600 dark:text-emerald-400 mt-0.5">
                    ID: {profileModalUser.waqasId}
                  </p>
                )}
              </div>
            </div>

            {profileModalUser.about && (
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-[#0B141A] text-xs text-slate-600 dark:text-slate-300">
                <span className="block text-[10px] uppercase tracking-wide text-slate-400 mb-0.5">
                  About
                </span>
                {profileModalUser.about}
              </div>
            )}

            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => {
                  const target = profileModalUser;
                  setProfileModalUser(null);
                  onStartChat(target);
                }}
                className="py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex flex-col items-center gap-1"
              >
                <MessageSquare className="w-4 h-4" />
                <span>Message</span>
              </button>
              <button
                type="button"
                disabled={modalIsBlocked}
                onClick={() => {
                  const target = profileModalUser;
                  setProfileModalUser(null);
                  onStartCall(target, 'voice');
                }}
                className="py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-medium flex flex-col items-center gap-1"
              >
                <Phone className="w-4 h-4 text-emerald-600" />
                <span>Voice</span>
              </button>
              <button
                type="button"
                disabled={modalIsBlocked}
                onClick={() => {
                  const target = profileModalUser;
                  setProfileModalUser(null);
                  onStartCall(target, 'video');
                }}
                className="py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 text-xs font-medium flex flex-col items-center gap-1"
              >
                <Video className="w-4 h-4 text-emerald-600" />
                <span>Video</span>
              </button>
            </div>

            <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              <button
                type="button"
                disabled={busyUid === profileModalUser.uid}
                onClick={() => handleToggleBlockUser(profileModalUser)}
                className={`w-full py-2.5 px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 ${
                  modalIsBlocked
                    ? 'border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30'
                    : 'border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30'
                }`}
              >
                {modalIsBlocked ? (
                  <>
                    <ShieldCheck className="w-4 h-4" />
                    <span>Unblock {profileModalUser.fullName}</span>
                  </>
                ) : (
                  <>
                    <Ban className="w-4 h-4" />
                    <span>Block {profileModalUser.fullName}</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={async () => {
                  await submitAbuseReport({
                    reporterId: myProfile.uid,
                    targetType: 'user',
                    targetId: profileModalUser.uid,
                    reason: 'Abuse / spam',
                    details: `Reported user ${profileModalUser.fullName}`,
                  });
                  setSyncMessage(`${profileModalUser.fullName} reported.`);
                  setProfileModalUser(null);
                }}
                className="w-full py-2 px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-rose-600 dark:text-rose-400 text-xs font-medium flex items-center justify-center gap-2 hover:bg-rose-50 dark:hover:bg-rose-950/20"
              >
                <ShieldAlert className="w-4 h-4" />
                <span>Report User</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
