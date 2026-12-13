import React, { useEffect, useState } from 'react';
import {
  MessageSquare,
  Phone,
  Search,
  ShieldAlert,
  UserCheck,
  UserPlus,
  Users,
  Video,
} from 'lucide-react';
import { t } from '../i18n/translations';
import {
  addOrUpdateContact,
  fetchAllowedContactViewerMap,
  searchRegisteredUsers,
  submitAbuseReport,
  subscribeUserProfile,
} from '../lib/chatService';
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
    const unsubs: Array<() => void> = [];
    for (const c of contacts.slice(0, 25)) {
      unsubs.push(
        subscribeUserProfile(c.contactUid, (prof) => {
          if (prof) {
            setSavedProfiles((prev) => ({ ...prev, [c.contactUid]: prof }));
          }
        })
      );
    }
    return () => {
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
    let active = true;
    fetchAllowedContactViewerMap(myProfile.uid, uids).then((map) => {
      if (active) setAllowedViewersMap((prev) => ({ ...prev, ...map }));
    });
    return () => {
      active = false;
    };
  }, [contacts, searchResults, myProfile.uid]);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!queryText.trim()) return;
    setSearching(true);
    try {
      const list = await searchRegisteredUsers(queryText, myProfile.uid);
      setSearchResults(list);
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
                  <div className="flex items-center gap-3 min-w-0">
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
                      <p className="text-sm font-semibold truncate">{user.fullName}</p>
                      <p className="text-xs text-slate-500 truncate">
                        @{user.username} ·{' '}
                        <span className={resolved.showOnlineIndicator ? 'text-emerald-600 dark:text-emerald-400 font-medium' : ''}>
                          {resolved.statusLabel}
                        </span>
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => addOrUpdateContact(myProfile.uid, user.uid, user.fullName, false)}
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
                  <div className="flex items-center gap-3 min-w-0">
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
                        ) : (
                          'Loading profile...'
                        )}
                      </p>
                    </div>
                  </div>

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
                        onClick={() => addOrUpdateContact(myProfile.uid, c.contactUid, c.displayName, !c.blocked)}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs"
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
    </div>
  );
};
