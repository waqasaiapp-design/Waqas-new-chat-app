import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { DocumentSnapshot } from 'firebase/firestore';
import {
  BadgeCheck,
  BellOff,
  Globe,
  Link2,
  Loader2,
  Lock,
  Megaphone,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  CHANNEL_CATEGORIES,
  Channel,
  ChannelCategory,
  ChannelInvite,
  FollowedChannelEntry,
} from '../types/channel';
import { Language, UserProfile } from '../types/chat';
import {
  fetchPublicChannelsPage,
  followChannel,
  getChannelInvite,
  subscribeFollowedChannels,
  syncMutedChannelsToServer,
} from '../lib/channelService';
import {
  CHANNEL_PAGE_SIZE,
  extractChannelInviteCode,
  filterChannelsByQueryAndCategory,
  formatChannelTime,
  formatFollowerCount,
  getChannelCategoryLabel,
} from '../lib/channelUtils';
import { formatAppError } from '../lib/firebase';
import { ChannelCreateModal } from './ChannelCreateModal';
import { ChannelView } from './ChannelView';

interface ChannelsPanelProps {
  myProfile: UserProfile;
  language: Language;
  initialInviteCode?: string | null;
  onConsumedInviteCode?: () => void;
}

export const ChannelsPanel: React.FC<ChannelsPanelProps> = ({
  myProfile,
  language,
  initialInviteCode,
  onConsumedInviteCode,
}) => {
  const isUr = language === 'ur';
  const [followed, setFollowed] = useState<FollowedChannelEntry[]>([]);
  const [publicChannels, setPublicChannels] = useState<Channel[]>([]);
  const [cursor, setCursor] = useState<DocumentSnapshot | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<ChannelCategory | 'all'>('all');
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [selectedChannelObj, setSelectedChannelObj] = useState<Channel | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [inviteInput, setInviteInput] = useState('');
  const [invitePreview, setInvitePreview] = useState<ChannelInvite | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState('');

  const followedIds = useMemo(() => new Set(followed.map((f) => f.channelId)), [followed]);
  const mutedIds = useMemo(
    () => followed.filter((f) => f.muted).map((f) => f.channelId),
    [followed]
  );

  // Sync muted channels to Express server for notification filtering
  useEffect(() => {
    syncMutedChannelsToServer(mutedIds).catch(() => {});
  }, [mutedIds.join(',')]);

  // Subscribe to user's followed channels
  useEffect(() => {
    const unsub = subscribeFollowedChannels(
      myProfile.uid,
      (items) => setFollowed(items),
      (err) => setError(formatAppError(err, 'firestore'))
    );
    return () => unsub();
  }, [myProfile.uid]);

  const loadPublicPage = useCallback(async (reset = true) => {
    if (reset) {
      setLoadingList(true);
      setError('');
    } else {
      setLoadingMore(true);
    }
    try {
      const page = await fetchPublicChannelsPage(reset ? null : cursor, CHANNEL_PAGE_SIZE);
      setPublicChannels((prev) => {
        if (reset) return page.items;
        const map = new Map(prev.map((c) => [c.channelId, c]));
        for (const item of page.items) map.set(item.channelId, item);
        return Array.from(map.values());
      });
      setCursor(page.lastDoc);
      setHasMore(page.hasMore);
    } catch (err) {
      setError(formatAppError(err, 'firestore'));
    } finally {
      setLoadingList(false);
      setLoadingMore(false);
    }
  }, [cursor]);

  useEffect(() => {
    loadPublicPage(true);
  }, []);

  const lookupInvite = useCallback(
    async (raw: string) => {
      const code = extractChannelInviteCode(raw);
      setInviteError('');
      setInvitePreview(null);
      if (!code) {
        setInviteError(
          isUr ? 'درست چینل لنک یا انوائٹ کوڈ درج کریں۔' : 'Enter a valid channel link or invite code.'
        );
        return;
      }
      setInviteBusy(true);
      try {
        const inv = await getChannelInvite(code);
        if (!inv) {
          setInviteError(
            isUr
              ? 'یہ انوائٹ لنک غلط یا بند کر دیا گیا ہے۔'
              : 'This channel invite link is invalid or disabled.'
          );
          return;
        }
        setInvitePreview(inv);
      } catch (err) {
        setInviteError(formatAppError(err, 'firestore'));
      } finally {
        setInviteBusy(false);
      }
    },
    [isUr]
  );

  // Handle deep-link ?channel=<code> from App.tsx
  useEffect(() => {
    if (!initialInviteCode) return;
    setShowInviteModal(true);
    setInviteInput(initialInviteCode);
    lookupInvite(initialInviteCode);
    onConsumedInviteCode?.();
  }, [initialInviteCode, lookupInvite, onConsumedInviteCode]);

  const handleFollowFromPreview = async (inv: ChannelInvite) => {
    setInviteBusy(true);
    setInviteError('');
    try {
      await followChannel({
        channel: {
          channelId: inv.channelId,
          name: inv.name,
          photoUrl: inv.photoUrl,
          category: inv.category,
          visibility: inv.visibility,
          inviteCode: inv.inviteCode,
          ownerUid: inv.ownerUid,
          lastPostPreview: inv.description.slice(0, 120) || 'Joined channel',
          lastPostAt: new Date(),
        },
        uid: myProfile.uid,
      });
      setShowInviteModal(false);
      setInvitePreview(null);
      setInviteInput('');
      setSelectedChannelObj(null);
      setSelectedChannelId(inv.channelId);
    } catch (err) {
      setInviteError(formatAppError(err, 'firestore'));
    } finally {
      setInviteBusy(false);
    }
  };

  const handleQuickFollow = async (ch: Channel) => {
    setError('');
    try {
      await followChannel({ channel: ch, uid: myProfile.uid });
      setPublicChannels((prev) =>
        prev.map((c) =>
          c.channelId === ch.channelId ? { ...c, followerCount: c.followerCount + 1 } : c
        )
      );
    } catch (err) {
      setError(formatAppError(err, 'firestore'));
    }
  };

  const filteredFollowed = useMemo(() => {
    const q = search.trim().toLowerCase();
    return followed.filter((f) => {
      if (category !== 'all' && f.category !== category) return false;
      if (!q) return true;
      return f.name.toLowerCase().includes(q) || f.category.toLowerCase().includes(q);
    });
  }, [followed, search, category]);

  const suggestedChannels = useMemo(
    () =>
      filterChannelsByQueryAndCategory(publicChannels, search, category).filter(
        (ch) => !followedIds.has(ch.channelId)
      ),
    [publicChannels, search, category, followedIds]
  );

  return (
    <div className="flex-1 flex min-w-0 min-h-0 overflow-hidden bg-white dark:bg-[#0B141A]">
      {/* Left pane: Channels directory */}
      <section
        className={`${
          selectedChannelId ? 'hidden md:flex' : 'flex'
        } flex-col w-full md:w-[360px] lg:w-[390px] border-e border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] shrink-0`}
      >
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h1 className="font-display font-bold text-lg text-slate-900 dark:text-white flex items-center gap-2">
                <Megaphone className="w-5 h-5 text-[#00A884]" />
                <span>{isUr ? 'چینلز' : 'Channels'}</span>
              </h1>
              <p className="text-[11px] text-slate-500">
                {isUr ? 'ایک طرفہ اپ ڈیٹس اور کمیونٹیز' : 'One-way updates & broadcasts'}
              </p>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => loadPublicPage(true)}
                className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                title={isUr ? 'ریفریش کریں' : 'Refresh channels'}
              >
                <RefreshCw className={`w-4 h-4 ${loadingList ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setInviteError('');
                  setInvitePreview(null);
                  setShowInviteModal(true);
                }}
                className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800"
                title={isUr ? 'لنک سے چینل کھولیں' : 'Open channel invite link'}
              >
                <Link2 className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setShowCreate(true)}
                className="p-2 rounded-xl bg-[#00A884] hover:bg-emerald-700 text-white"
                title={isUr ? 'نیا چینل بنائیں' : 'Create Channel'}
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute top-2.5 left-3" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={isUr ? 'نام یا کیٹیگری سے تلاش کریں...' : 'Search channels by name or topic...'}
              className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          {/* Category chips */}
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
            <button
              type="button"
              onClick={() => setCategory('all')}
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold shrink-0 ${
                category === 'all'
                  ? 'bg-[#00A884] text-white'
                  : 'bg-slate-100 dark:bg-[#0B141A] text-slate-600 dark:text-slate-300'
              }`}
            >
              {isUr ? 'سب' : 'All'}
            </button>
            {CHANNEL_CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCategory(c.id)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-semibold shrink-0 ${
                  category === c.id
                    ? 'bg-[#00A884] text-white'
                    : 'bg-slate-100 dark:bg-[#0B141A] text-slate-600 dark:text-slate-300'
                }`}
              >
                {isUr ? c.labelUr : c.labelEn}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
          {error && (
            <div className="m-3 p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs">
              {error}
            </div>
          )}

          {/* Followed Channels */}
          <div className="px-4 py-2 bg-slate-50/70 dark:bg-[#0B141A]/50 text-[11px] font-bold uppercase tracking-wide text-slate-500">
            {isUr ? 'فالو کردہ چینلز' : 'Followed Channels'} ({filteredFollowed.length})
          </div>
          {filteredFollowed.length === 0 ? (
            <div className="px-4 py-5 text-xs text-slate-500 text-center">
              {isUr
                ? 'آپ نے ابھی کوئی چینل فالو نہیں کیا۔ نیا چینل بنائیں یا نیچے سے دریافت کریں۔'
                : 'You are not following any channels yet. Create one or discover public channels below.'}
            </div>
          ) : (
            filteredFollowed.map((entry) => {
              const active = selectedChannelId === entry.channelId;
              return (
                <button
                  key={entry.channelId}
                  type="button"
                  onClick={() => {
                    setSelectedChannelObj(null);
                    setSelectedChannelId(entry.channelId);
                  }}
                  className={`w-full px-4 py-3 text-left flex items-center gap-3 transition-colors ${
                    active
                      ? 'bg-emerald-50 dark:bg-emerald-950/40'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-900'
                  }`}
                >
                  <div className="w-11 h-11 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center overflow-hidden shrink-0">
                    {entry.photoUrl ? (
                      <img
                        src={entry.photoUrl}
                        alt={entry.name}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      entry.name.slice(0, 1).toUpperCase()
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-semibold truncate flex items-center gap-1">
                        <span className="truncate">{entry.name}</span>
                        {entry.visibility === 'private' && (
                          <Lock className="w-3 h-3 text-amber-500 shrink-0" />
                        )}
                      </p>
                      <span className="text-[10px] text-slate-400 shrink-0 tabular-nums">
                        {formatChannelTime(entry.lastPostAt)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <p className="text-xs text-slate-500 truncate">
                        {entry.lastPostPreview || getChannelCategoryLabel(entry.category, language)}
                      </p>
                      <div className="flex items-center gap-1 shrink-0">
                        {entry.muted && <BellOff className="w-3 h-3 text-amber-500" />}
                        {(entry.role === 'owner' || entry.role === 'admin') && (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 text-[9px] font-bold uppercase">
                            {entry.role}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })
          )}

          {/* Suggested / Public Discovery */}
          <div className="px-4 py-2 bg-slate-50/70 dark:bg-[#0B141A]/50 text-[11px] font-bold uppercase tracking-wide text-slate-500">
            {isUr ? 'تلاش کریں (پبلک چینلز)' : 'Discover Channels'}
          </div>
          {loadingList && publicChannels.length === 0 ? (
            <div className="py-8 flex justify-center">
              <Loader2 className="w-5 h-5 animate-spin text-[#00A884]" />
            </div>
          ) : suggestedChannels.length === 0 ? (
            <div className="px-4 py-6 text-center space-y-2">
              <p className="text-xs text-slate-500">
                {isUr
                  ? 'ابھی کوئی اور پبلک چینل نہیں ملا۔'
                  : 'No additional public channels found right now.'}
              </p>
              <button
                type="button"
                onClick={() => setShowCreate(true)}
                className="px-3.5 py-1.5 rounded-full bg-[#00A884] text-white text-xs font-semibold"
              >
                {isUr ? 'اپنا چینل بنائیں' : 'Create Your Channel'}
              </button>
            </div>
          ) : (
            suggestedChannels.map((ch) => (
              <div
                key={ch.channelId}
                className="px-4 py-3 flex items-center gap-3 hover:bg-slate-50 dark:hover:bg-slate-900 transition-colors"
              >
                <button
                  type="button"
                  onClick={() => {
                    setSelectedChannelObj(ch);
                    setSelectedChannelId(ch.channelId);
                  }}
                  className="flex items-center gap-3 flex-1 min-w-0 text-left"
                >
                  <div className="w-11 h-11 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center overflow-hidden shrink-0">
                    {ch.photoUrl ? (
                      <img
                        src={ch.photoUrl}
                        alt={ch.name}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      ch.name.slice(0, 1).toUpperCase()
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold flex items-center gap-1 truncate">
                      <span className="truncate">{ch.name}</span>
                      <BadgeCheck className="w-3.5 h-3.5 text-[#00A884] shrink-0" />
                    </p>
                    <p className="text-[11px] text-slate-500 truncate">
                      {formatFollowerCount(ch.followerCount)} {isUr ? 'فالوورز' : 'followers'} ·{' '}
                      {getChannelCategoryLabel(ch.category, language)}
                    </p>
                    {ch.description && (
                      <p className="text-[11px] text-slate-400 truncate">{ch.description}</p>
                    )}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => handleQuickFollow(ch)}
                  className="px-3 py-1.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-semibold shrink-0 hover:bg-emerald-100"
                >
                  {isUr ? 'فالو' : 'Follow'}
                </button>
              </div>
            ))
          )}

          {hasMore && (
            <div className="p-3 flex justify-center">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => loadPublicPage(false)}
                className="px-4 py-1.5 rounded-full border border-slate-200 dark:border-slate-700 text-xs font-semibold text-[#00A884] flex items-center gap-1.5"
              >
                {loadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{isUr ? 'مزید چینلز لوڈ کریں' : 'Load more'}</span>
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Right pane: Active Channel View */}
      {selectedChannelId ? (
        <ChannelView
          channelId={selectedChannelId}
          initialChannel={selectedChannelObj}
          myProfile={myProfile}
          language={language}
          mutedChannelIds={mutedIds}
          onBack={() => {
            setSelectedChannelId(null);
            setSelectedChannelObj(null);
          }}
          onChannelDeleted={(deletedId) => {
            setPublicChannels((prev) => prev.filter((c) => c.channelId !== deletedId));
            setSelectedChannelId(null);
            setSelectedChannelObj(null);
          }}
        />
      ) : (
        <div className="hidden md:flex flex-1 flex-col items-center justify-center p-8 text-center bg-[#F7FBF8] dark:bg-[#0B141A] space-y-3">
          <div className="w-16 h-16 rounded-2xl bg-emerald-100 dark:bg-emerald-950 text-[#00A884] flex items-center justify-center">
            <Megaphone className="w-8 h-8" />
          </div>
          <h2 className="font-display text-xl font-bold">
            {isUr ? 'WAQAS چینلز' : 'WAQAS CHANNELS'}
          </h2>
          <p className="text-xs text-slate-500 max-w-sm">
            {isUr
              ? 'کوئی چینل منتخب کریں، نیا چینل بنائیں، یا انوائٹ لنک کھولیں۔ چینلز پرائیویٹ چیٹس اور اسٹیٹس سے بالکل الگ ہیں۔'
              : 'Select a channel to view updates, create your own broadcast channel, or open a shared invite link.'}
          </p>
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="px-4 py-2.5 rounded-xl bg-[#00A884] hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" />
            <span>{isUr ? 'نیا چینل بنائیں' : 'Create Channel'}</span>
          </button>
        </div>
      )}

      {/* Create Channel Modal */}
      {showCreate && (
        <ChannelCreateModal
          myProfile={myProfile}
          language={language}
          onClose={() => setShowCreate(false)}
          onSaved={(created) => {
            setShowCreate(false);
            if (created.visibility === 'public') {
              setPublicChannels((prev) => [created, ...prev]);
            }
            setSelectedChannelObj(created);
            setSelectedChannelId(created.channelId);
          }}
        />
      )}

      {/* Open Invite Link Modal */}
      {showInviteModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-3xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="font-display font-bold text-base">
                {isUr ? 'لنک / کوڈ سے چینل کھولیں' : 'Open Channel Invite'}
              </h3>
              <button
                type="button"
                onClick={() => setShowInviteModal(false)}
                className="p-1.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={inviteInput}
                onChange={(e) => setInviteInput(e.target.value)}
                placeholder={isUr ? 'چینل لنک یا کوڈ پیسٹ کریں' : 'Paste channel link or code'}
                className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs"
              />
              <button
                type="button"
                disabled={inviteBusy}
                onClick={() => lookupInvite(inviteInput)}
                className="px-3 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold shrink-0"
              >
                {inviteBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : isUr ? 'چیک کریں' : 'Find'}
              </button>
            </div>

            {inviteError && (
              <p className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs">
                {inviteError}
              </p>
            )}

            {invitePreview && (
              <div className="p-4 rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/50 dark:bg-emerald-950/20 space-y-3">
                <div className="flex items-center gap-3">
                  <div className="w-12 h-12 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 font-bold flex items-center justify-center overflow-hidden shrink-0">
                    {invitePreview.photoUrl ? (
                      <img
                        src={invitePreview.photoUrl}
                        alt={invitePreview.name}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      invitePreview.name.slice(0, 1).toUpperCase()
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="font-bold text-sm truncate">{invitePreview.name}</p>
                    <p className="text-[11px] text-slate-500 flex items-center gap-1">
                      {invitePreview.visibility === 'private' ? (
                        <Lock className="w-3 h-3" />
                      ) : (
                        <Globe className="w-3 h-3" />
                      )}
                      {getChannelCategoryLabel(invitePreview.category, language)}
                    </p>
                  </div>
                </div>
                {invitePreview.description && (
                  <p className="text-xs text-slate-600 dark:text-slate-300">
                    {invitePreview.description}
                  </p>
                )}
                {invitePreview.visibility === 'private' && !followedIds.has(invitePreview.channelId) && (
                  <p className="text-[10px] text-amber-700 dark:text-amber-300">
                    {isUr
                      ? 'پرائیویٹ چینل کی اپ ڈیٹس دیکھنے کے لیے پہلے فالو کریں۔'
                      : 'Private channel updates are hidden until you follow.'}
                  </p>
                )}
                <div className="flex gap-2">
                  {invitePreview.visibility === 'public' && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowInviteModal(false);
                        setSelectedChannelObj(null);
                        setSelectedChannelId(invitePreview.channelId);
                      }}
                      className="flex-1 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-semibold"
                    >
                      {isUr ? 'پری ویو' : 'Preview'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={inviteBusy}
                    onClick={() =>
                      followedIds.has(invitePreview.channelId)
                        ? (() => {
                            setShowInviteModal(false);
                            setSelectedChannelId(invitePreview.channelId);
                          })()
                        : handleFollowFromPreview(invitePreview)
                    }
                    className="flex-1 py-2 rounded-xl bg-[#00A884] hover:bg-emerald-700 text-white text-xs font-semibold"
                  >
                    {followedIds.has(invitePreview.channelId)
                      ? isUr
                        ? 'چینل کھولیں'
                        : 'Open Channel'
                      : isUr
                        ? 'فالو کریں'
                        : 'Follow & Open'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
