import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Ban,
  Check,
  Clock,
  Copy,
  Loader2,
  Mail,
  MessageSquare,
  Search,
  Share2,
  Shield,
  ShieldCheck,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import {
  acceptFriendRequest,
  blockUserStrict,
  cancelFriendRequest,
  fetchAllowedContactViewerMap,
  findUserByExactGmail,
  getFriendRelationshipSnapshot,
  rejectFriendRequest,
  removeFriend,
  sendFriendRequest,
  subscribeUserProfile,
  unblockUserStrict,
} from '../lib/chatService';
import { formatAppError } from '../lib/firebase';
import { normalizeExactEmail, RelationshipState, resolveRelationshipState } from '../lib/friendUtils';
import { saveCachedPeerProfiles } from '../lib/offlineStore';
import { presenceService } from '../lib/presenceService';
import { canSeeUserProfilePhoto, resolveVisiblePresence } from '../lib/presenceUtils';
import {
  ContactRecord,
  FriendRecord,
  FriendRequestRecord,
  Language,
  UserProfile,
} from '../types/chat';

interface OnlineStatusPanelProps {
  myProfile: UserProfile;
  contacts: ContactRecord[];
  friends: FriendRecord[];
  friendRequests: FriendRequestRecord[];
  peerProfiles: Record<string, UserProfile>;
  language: Language;
  onStartChat: (peer: UserProfile) => void;
  onOpenPrivacySettings: () => void;
}

interface SearchOutcome {
  status: 'idle' | 'found' | 'not_found' | 'invalid' | 'self' | 'discovery_disabled' | 'error';
  searchedEmail: string;
  profile: UserProfile | null;
  relationship: RelationshipState;
  request: FriendRequestRecord | null;
  message: string;
}

const INITIAL_SEARCH: SearchOutcome = {
  status: 'idle',
  searchedEmail: '',
  profile: null,
  relationship: 'none',
  request: null,
  message: '',
};

export const OnlineStatusPanel: React.FC<OnlineStatusPanelProps> = ({
  myProfile,
  contacts,
  friends,
  friendRequests,
  peerProfiles,
  language,
  onStartChat,
  onOpenPrivacySettings,
}) => {
  const [gmailInput, setGmailInput] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchOutcome, setSearchOutcome] = useState<SearchOutcome>(INITIAL_SEARCH);
  const [friendProfiles, setFriendProfiles] = useState<Record<string, UserProfile>>({});
  const [allowedViewersMap, setAllowedViewersMap] = useState<Record<string, boolean>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [noticeBanner, setNoticeBanner] = useState('');
  const [errorBanner, setErrorBanner] = useState('');
  const [inviteCopied, setInviteCopied] = useState(false);
  const [, setPresenceTick] = useState(0);

  // Subscribe to real-time presence updates for accepted friends only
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

  // Load live profiles for accepted friends only (never lists all users)
  useEffect(() => {
    const unsubs: Array<() => void> = [];
    for (const f of friends.slice(0, 100)) {
      unsubs.push(
        subscribeUserProfile(f.friendUid, (prof) => {
          if (prof) {
            setFriendProfiles((prev) => ({ ...prev, [f.friendUid]: prof }));
            saveCachedPeerProfiles([prof]).catch(() => {});
          }
        })
      );
    }
    return () => {
      unsubs.forEach((u) => u());
    };
  }, [friends]);

  useEffect(() => {
    const targetUids = friends.map((f) => f.friendUid);
    if (targetUids.length === 0) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    let active = true;
    fetchAllowedContactViewerMap(myProfile.uid, targetUids)
      .then((map) => {
        if (active) setAllowedViewersMap((prev) => ({ ...prev, ...map }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [friends, myProfile.uid]);

  const incomingRequests = useMemo(
    () => friendRequests.filter((r) => r.status === 'pending' && r.toUid === myProfile.uid),
    [friendRequests, myProfile.uid]
  );

  const sentRequests = useMemo(
    () => friendRequests.filter((r) => r.status === 'pending' && r.fromUid === myProfile.uid),
    [friendRequests, myProfile.uid]
  );

  const blockedContacts = useMemo(
    () => contacts.filter((c) => c.blocked),
    [contacts]
  );

  const friendUidSet = useMemo(() => new Set(friends.map((f) => f.friendUid)), [friends]);
  const blockedUidSet = useMemo(
    () => new Set(blockedContacts.map((c) => c.contactUid)),
    [blockedContacts]
  );

  // Keep search result button state synchronized with real-time requests/friends/blocks
  const liveSearchRelationship = useMemo<RelationshipState>(() => {
    if (searchOutcome.status !== 'found' || !searchOutcome.profile) return 'none';
    const targetUid = searchOutcome.profile.uid;
    const matchedReq =
      friendRequests.find(
        (r) =>
          (r.fromUid === myProfile.uid && r.toUid === targetUid) ||
          (r.fromUid === targetUid && r.toUid === myProfile.uid)
      ) || searchOutcome.request;
    return resolveRelationshipState({
      myUid: myProfile.uid,
      targetUid,
      isFriend: friendUidSet.has(targetUid),
      blockedByMe: blockedUidSet.has(targetUid),
      blockedByThem: searchOutcome.relationship === 'blocked_by_them',
      request: matchedReq,
    });
  }, [
    searchOutcome,
    friendRequests,
    myProfile.uid,
    friendUidSet,
    blockedUidSet,
  ]);

  const handleSearchGmail = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      setNoticeBanner('');
      setErrorBanner('');
      setInviteCopied(false);

      const raw = gmailInput.trim();
      const normalized = normalizeExactEmail(raw);
      if (!normalized) {
        setSearchOutcome({
          status: 'invalid',
          searchedEmail: raw,
          profile: null,
          relationship: 'none',
          request: null,
          message: 'Please enter a valid complete Gmail address (e.g. name@gmail.com).',
        });
        return;
      }

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setSearchOutcome({
          status: 'error',
          searchedEmail: normalized,
          profile: null,
          relationship: 'none',
          request: null,
          message: 'You are offline. Connect to the internet to find friends by Gmail.',
        });
        return;
      }

      setSearching(true);
      try {
        const res = await findUserByExactGmail(normalized, myProfile.uid);
        if (res.isSelf) {
          setSearchOutcome({
            status: 'self',
            searchedEmail: normalized,
            profile: null,
            relationship: 'none',
            request: null,
            message: 'That is your own WAQAS CHAT Gmail address.',
          });
          return;
        }
        if (res.discoveryDisabled) {
          setSearchOutcome({
            status: 'discovery_disabled',
            searchedEmail: normalized,
            profile: null,
            relationship: 'none',
            request: null,
            message: t(language, 'discoveryDisabledMsg'),
          });
          return;
        }
        if (res.error) {
          setSearchOutcome({
            status: 'error',
            searchedEmail: normalized,
            profile: null,
            relationship: 'none',
            request: null,
            message: res.error,
          });
          return;
        }
        if (!res.found || !res.profile) {
          setSearchOutcome({
            status: 'not_found',
            searchedEmail: normalized,
            profile: null,
            relationship: 'none',
            request: null,
            message: t(language, 'gmailNotFound'),
          });
          return;
        }

        const relSnap = await getFriendRelationshipSnapshot(myProfile.uid, res.profile.uid);
        const rel = resolveRelationshipState({
          myUid: myProfile.uid,
          targetUid: res.profile.uid,
          isFriend: relSnap.isFriend,
          blockedByMe: relSnap.blockedByMe,
          blockedByThem: relSnap.blockedByThem,
          request: relSnap.request,
        });

        setSearchOutcome({
          status: 'found',
          searchedEmail: normalized,
          profile: res.profile,
          relationship: rel,
          request: relSnap.request,
          message: '',
        });
      } catch (err) {
        setSearchOutcome({
          status: 'error',
          searchedEmail: normalized,
          profile: null,
          relationship: 'none',
          request: null,
          message: formatAppError(err, 'firestore'),
        });
      } finally {
        setSearching(false);
      }
    },
    [gmailInput, myProfile.uid, language]
  );

  const handleInviteFriend = async () => {
    const inviteText = `Join me on WAQAS CHAT! Download/open the app and create your account with your Gmail so we can connect privately: ${window.location.origin}`;
    try {
      if (navigator.share) {
        await navigator.share({
          title: 'Join WAQAS CHAT',
          text: inviteText,
          url: window.location.origin,
        });
      } else {
        await navigator.clipboard.writeText(inviteText);
        setInviteCopied(true);
        setNoticeBanner(t(language, 'inviteCopied'));
      }
    } catch {
      try {
        await navigator.clipboard.writeText(inviteText);
        setInviteCopied(true);
        setNoticeBanner(t(language, 'inviteCopied'));
      } catch {
        setNoticeBanner(inviteText);
      }
    }
  };

  const runAction = async (key: string, fn: () => Promise<void>, successMessage: string) => {
    setBusyKey(key);
    setErrorBanner('');
    setNoticeBanner('');
    try {
      await fn();
      setNoticeBanner(successMessage);
    } catch (err) {
      setErrorBanner(formatAppError(err, 'firestore'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSendRequest = async (peer: UserProfile) => {
    await runAction(
      `send_${peer.uid}`,
      async () => {
        const created = await sendFriendRequest(myProfile, peer);
        setSearchOutcome((prev) =>
          prev.profile?.uid === peer.uid
            ? { ...prev, relationship: 'request_sent', request: created }
            : prev
        );
      },
      `Friend request sent to ${peer.fullName}.`
    );
  };

  const handleAccept = async (req: FriendRequestRecord) => {
    await runAction(
      `accept_${req.requestId}`,
      async () => {
        await acceptFriendRequest(req, myProfile);
      },
      `${req.senderName} is now your friend on WAQAS CHAT.`
    );
  };

  const handleReject = async (req: FriendRequestRecord) => {
    await runAction(
      `reject_${req.requestId}`,
      async () => {
        await rejectFriendRequest(req, myProfile.uid);
      },
      `Declined request from ${req.senderName}.`
    );
  };

  const handleCancel = async (req: FriendRequestRecord) => {
    await runAction(
      `cancel_${req.requestId}`,
      async () => {
        await cancelFriendRequest(req, myProfile.uid);
      },
      `Cancelled request to ${req.recipientName}.`
    );
  };

  const handleRemoveFriend = async (f: FriendRecord) => {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`Remove ${f.displayName} from your friends? They will also lose access to your private statuses.`)
    ) {
      return;
    }
    await runAction(
      `remove_${f.friendUid}`,
      async () => {
        await removeFriend(myProfile, f.friendUid);
      },
      `Removed ${f.displayName} from your friends.`
    );
  };

  const handleBlock = async (target: { uid: string; fullName: string }) => {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`Block ${target.fullName}? They will not be able to send friend requests, messages, or view your statuses.`)
    ) {
      return;
    }
    await runAction(
      `block_${target.uid}`,
      async () => {
        await blockUserStrict(myProfile, target);
      },
      `${target.fullName} has been blocked.`
    );
  };

  const handleUnblock = async (uid: string, name: string) => {
    await runAction(
      `unblock_${uid}`,
      async () => {
        await unblockUserStrict(myProfile.uid, uid);
      },
      `${name} has been unblocked.`
    );
  };

  const renderFriendProfile = (f: FriendRecord): UserProfile => {
    const live = friendProfiles[f.friendUid] || peerProfiles[f.friendUid];
    if (live) return live;
    return {
      uid: f.friendUid,
      waqasId: 'WC-000000',
      fullName: f.displayName,
      username: f.username,
      usernameLower: f.username.toLowerCase(),
      about: '',
      photoUrl: f.photoUrl || '',
      isOnline: false,
      privacyProfilePhoto: 'contacts',
      privacyAbout: 'contacts',
      privacyLastSeen: 'contacts',
      privacyOnline: 'contacts',
      privacyReadReceipts: true,
      privacyStatus: 'contacts',
      allowEmailLookup: true,
      allowPhoneLookup: false,
      createdAt: f.createdAt,
      updatedAt: f.updatedAt,
    };
  };

  const myConnectionState = presenceService.getConnectionState();
  const serverNowMs = presenceService.getServerNowMs();

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-6 max-w-3xl mx-auto w-full space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Mail className="w-5 h-5 text-emerald-600" />
            <span>{t(language, 'findFriendsByGmail')}</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {t(language, 'findFriendsSubtitle')}
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenPrivacySettings}
          className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs font-medium flex items-center gap-1.5 hover:bg-emerald-50 dark:hover:bg-slate-800"
        >
          <Shield className="w-3.5 h-3.5 text-emerald-600" />
          <span>{t(language, 'privacySettingsBtn')}</span>
        </button>
      </div>

      {noticeBanner && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-300">
          {noticeBanner}
        </div>
      )}
      {errorBanner && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
          {errorBanner}
        </div>
      )}

      {/* Private Exact Gmail Search Card */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 sm:p-5 space-y-4">
        <form onSubmit={handleSearchGmail} className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute top-3 left-3" />
            <input
              type="email"
              value={gmailInput}
              onChange={(e) => setGmailInput(e.target.value)}
              placeholder={t(language, 'exactGmailPlaceholder')}
              autoComplete="off"
              className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>
          <button
            type="submit"
            disabled={searching || !gmailInput.trim()}
            className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold flex items-center justify-center gap-2 shrink-0"
          >
            {searching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
            <span>{t(language, 'search')}</span>
          </button>
        </form>

        {/* Search Result Area */}
        {searchOutcome.status === 'not_found' && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B141A] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="text-xs font-medium text-slate-700 dark:text-slate-200">
              {t(language, 'gmailNotFound')}
            </p>
            <button
              type="button"
              onClick={handleInviteFriend}
              className="px-3.5 py-2 rounded-xl border border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300 text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 shrink-0"
            >
              {inviteCopied ? <Copy className="w-3.5 h-3.5" /> : <Share2 className="w-3.5 h-3.5" />}
              <span>{t(language, 'inviteFriend')}</span>
            </button>
          </div>
        )}

        {(searchOutcome.status === 'invalid' ||
          searchOutcome.status === 'self' ||
          searchOutcome.status === 'discovery_disabled' ||
          searchOutcome.status === 'error') && (
          <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 p-3 text-xs text-amber-800 dark:text-amber-300">
            {searchOutcome.message}
          </div>
        )}

        {searchOutcome.status === 'found' && searchOutcome.profile && (
          <div className="rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-[#0B141A] p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-12 h-12 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center overflow-hidden shrink-0">
                {searchOutcome.profile.photoUrl ? (
                  <img
                    src={searchOutcome.profile.photoUrl}
                    alt={searchOutcome.profile.fullName}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  searchOutcome.profile.fullName.slice(0, 1).toUpperCase()
                )}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-bold text-slate-900 dark:text-white truncate">
                  {searchOutcome.profile.fullName}
                </p>
                <p className="text-xs text-slate-500 truncate">@{searchOutcome.profile.username}</p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              {liveSearchRelationship === 'none' && (
                <button
                  type="button"
                  disabled={busyKey === `send_${searchOutcome.profile.uid}`}
                  onClick={() => handleSendRequest(searchOutcome.profile!)}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-semibold flex items-center gap-1.5"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>{t(language, 'addFriend')}</span>
                </button>
              )}

              {liveSearchRelationship === 'request_sent' && (
                <div className="flex items-center gap-1.5">
                  <span className="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-semibold flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-amber-500" />
                    <span>{t(language, 'requestSent')}</span>
                  </span>
                  {searchOutcome.request && (
                    <button
                      type="button"
                      disabled={busyKey === `cancel_${searchOutcome.request.requestId}`}
                      onClick={() => handleCancel(searchOutcome.request!)}
                      className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      {t(language, 'cancelRequest')}
                    </button>
                  )}
                </div>
              )}

              {liveSearchRelationship === 'request_received' && searchOutcome.request && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busyKey === `accept_${searchOutcome.request.requestId}`}
                    onClick={() => handleAccept(searchOutcome.request!)}
                    className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>{t(language, 'acceptRequest')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyKey === `reject_${searchOutcome.request.requestId}`}
                    onClick={() => handleReject(searchOutcome.request!)}
                    className="px-3 py-2 rounded-xl border border-rose-200 dark:border-rose-800 text-rose-600 text-xs font-semibold"
                  >
                    {t(language, 'rejectRequest')}
                  </button>
                </div>
              )}

              {liveSearchRelationship === 'friends' && (
                <>
                  <span className="px-3 py-1.5 rounded-xl bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 text-xs font-semibold flex items-center gap-1">
                    <UserCheck className="w-3.5 h-3.5" />
                    <span>{t(language, 'friends')}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => onStartChat(searchOutcome.profile!)}
                    className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5"
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>{t(language, 'openChat')}</span>
                  </button>
                </>
              )}

              {liveSearchRelationship === 'blocked_by_me' && (
                <button
                  type="button"
                  disabled={busyKey === `unblock_${searchOutcome.profile.uid}`}
                  onClick={() =>
                    handleUnblock(searchOutcome.profile!.uid, searchOutcome.profile!.fullName)
                  }
                  className="px-3.5 py-2 rounded-xl border border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-300 text-xs font-semibold flex items-center gap-1.5"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>{t(language, 'blocked')} · {t(language, 'unblockUser')}</span>
                </button>
              )}

              {liveSearchRelationship === 'blocked_by_them' && (
                <span className="px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 text-xs font-semibold flex items-center gap-1.5">
                  <Ban className="w-3.5 h-3.5" />
                  <span>{t(language, 'blocked')}</span>
                </span>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Incoming Friend Requests */}
      {incomingRequests.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 px-1">
            {t(language, 'incomingRequests')} ({incomingRequests.length})
          </h3>
          <div className="rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-white dark:bg-[#111B21] divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
            {incomingRequests.map((req) => (
              <div key={req.requestId} className="p-4 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
                    {req.senderPhoto ? (
                      <img src={req.senderPhoto} alt={req.senderName} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                    ) : (
                      req.senderName.slice(0, 1).toUpperCase()
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold truncate">{req.senderName}</p>
                    <p className="text-xs text-slate-500 truncate">@{req.senderUsername}</p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={busyKey === `accept_${req.requestId}`}
                    onClick={() => handleAccept(req)}
                    className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>{t(language, 'acceptRequest')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyKey === `reject_${req.requestId}`}
                    onClick={() => handleReject(req)}
                    className="px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-rose-600 text-xs font-medium flex items-center gap-1"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>{t(language, 'rejectRequest')}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Sent Friend Requests */}
      {sentRequests.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 px-1">
            {t(language, 'sentRequests')} ({sentRequests.length})
          </h3>
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
            {sentRequests.map((req) => (
              <div key={req.requestId} className="p-4 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
                    {req.recipientPhoto ? (
                      <img src={req.recipientPhoto} alt={req.recipientName} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                    ) : (
                      req.recipientName.slice(0, 1).toUpperCase()
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold truncate">{req.recipientName}</p>
                    <p className="text-xs text-slate-500 truncate">
                      @{req.recipientUsername} · {t(language, 'requestSent')}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busyKey === `cancel_${req.requestId}`}
                  onClick={() => handleCancel(req)}
                  className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
                >
                  {t(language, 'cancelRequest')}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Accepted Friends List (NEVER exposes Gmail or non-friends) */}
      <section className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 px-1">
          {t(language, 'friends')} ({friends.length})
        </h3>
        {friends.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-8 text-center space-y-2">
            <Users className="w-7 h-7 text-slate-400 mx-auto" />
            <p className="text-xs text-slate-500">
              You have no accepted friends yet. Search by exact Gmail above to send a friend request.
            </p>
          </div>
        ) : (
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
            {friends.map((f) => {
              const profile = renderFriendProfile(f);
              const allowsViewer = Boolean(allowedViewersMap[f.friendUid]);
              const resolved = resolveVisiblePresence({
                viewerUid: myProfile.uid,
                targetProfile: profile,
                realtimePresence: presenceService.getUserPresence(f.friendUid),
                targetAllowsViewerAsContact: allowsViewer,
                viewerConnectionState: myConnectionState,
                language,
                nowMs: serverNowMs,
              });
              const showPhoto = canSeeUserProfilePhoto(myProfile.uid, profile, allowsViewer);
              return (
                <div
                  key={f.friendUid}
                  className="p-4 flex flex-wrap items-center justify-between gap-3 hover:bg-emerald-50/30 dark:hover:bg-slate-900/50 transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="relative w-11 h-11 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
                      {showPhoto && profile.photoUrl ? (
                        <img
                          src={profile.photoUrl}
                          alt={profile.fullName}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        profile.fullName.slice(0, 1).toUpperCase()
                      )}
                      {resolved.showOnlineIndicator && (
                        <span
                          className="absolute bottom-0 right-0 w-3 h-3 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#111B21]"
                          title={resolved.statusLabel}
                        />
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                        {profile.fullName}
                      </p>
                      <p className="text-xs text-slate-500 truncate">
                        @{profile.username} ·{' '}
                        <span
                          className={
                            resolved.showOnlineIndicator
                              ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                              : ''
                          }
                        >
                          {resolved.statusLabel}
                        </span>
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => onStartChat(profile)}
                      className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5"
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>{t(language, 'openChat')}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busyKey === `remove_${f.friendUid}`}
                      onClick={() => handleRemoveFriend(f)}
                      className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                      title={t(language, 'removeFriend')}
                    >
                      <UserMinus className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      disabled={busyKey === `block_${f.friendUid}`}
                      onClick={() =>
                        handleBlock({ uid: f.friendUid, fullName: profile.fullName })
                      }
                      className="p-2 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                      title={t(language, 'blockUser')}
                    >
                      <Ban className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Blocked Users */}
      {blockedContacts.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 px-1">
            {t(language, 'blockedUsers')} ({blockedContacts.length})
          </h3>
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
            {blockedContacts.map((c) => (
              <div key={c.contactUid} className="p-3.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-medium truncate">{c.displayName}</p>
                  <p className="text-xs text-rose-500">{t(language, 'blocked')}</p>
                </div>
                <button
                  type="button"
                  disabled={busyKey === `unblock_${c.contactUid}`}
                  onClick={() => handleUnblock(c.contactUid, c.displayName)}
                  className="px-3 py-1.5 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 text-xs font-semibold"
                >
                  {t(language, 'unblockUser')}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
};
