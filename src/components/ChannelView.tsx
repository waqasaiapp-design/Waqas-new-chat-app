import React, { useCallback, useEffect, useState } from 'react';
import { DocumentSnapshot } from 'firebase/firestore';
import {
  ArrowLeft,
  BadgeCheck,
  BarChart3,
  Bell,
  BellOff,
  Edit3,
  Globe,
  Loader2,
  Lock,
  QrCode,
  SmilePlus,
  Trash2,
} from 'lucide-react';
import {
  CHANNEL_REACTION_EMOJIS,
  CHANNEL_STICKER_PACK,
  Channel,
  ChannelPost,
  ChannelReactionEmoji,
} from '../types/channel';
import { Language, UserProfile } from '../types/chat';
import {
  deleteChannelPost,
  editChannelPost,
  fetchChannelPostsPage,
  followChannel,
  getMyChannelMembership,
  getMyPollVote,
  getMyPostReaction,
  markChannelRead,
  setChannelMuted,
  subscribeChannelDoc,
  subscribeLatestChannelPosts,
  submitChannelPollVote,
  syncMutedChannelsToServer,
  toggleChannelPostReaction,
  unfollowChannel,
} from '../lib/channelService';
import {
  CHANNEL_POSTS_PAGE_SIZE,
  computePollPercentages,
  formatChannelTime,
  formatFollowerCount,
  getChannelCategoryLabel,
  sanitizeChannelMediaUrl,
} from '../lib/channelUtils';
import { formatAppError } from '../lib/firebase';
import { ChannelCreateModal } from './ChannelCreateModal';
import { ChannelDashboardModal } from './ChannelDashboardModal';
import { ChannelPostComposer } from './ChannelPostComposer';
import { ChannelShareModal } from './ChannelShareModal';

interface ChannelViewProps {
  channelId: string;
  initialChannel?: Channel | null;
  myProfile: UserProfile;
  language: Language;
  mutedChannelIds: string[];
  onBack: () => void;
  onChannelDeleted: (channelId: string) => void;
}

export const ChannelView: React.FC<ChannelViewProps> = ({
  channelId,
  initialChannel,
  myProfile,
  language,
  mutedChannelIds,
  onBack,
  onChannelDeleted,
}) => {
  const isUr = language === 'ur';
  const [channel, setChannel] = useState<Channel | null>(initialChannel || null);
  const [loadingChannel, setLoadingChannel] = useState(!initialChannel);
  const [accessDenied, setAccessDenied] = useState(false);

  const [isFollowing, setIsFollowing] = useState(false);
  const [muted, setMuted] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isOwner, setIsOwner] = useState(false);
  const [membershipBusy, setMembershipBusy] = useState(false);

  const [posts, setPosts] = useState<ChannelPost[]>([]);
  const [olderPosts, setOlderPosts] = useState<ChannelPost[]>([]);
  const [cursor, setCursor] = useState<DocumentSnapshot | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [feedError, setFeedError] = useState('');

  const [myReactions, setMyReactions] = useState<Record<string, ChannelReactionEmoji | null>>({});
  const [myPollVotes, setMyPollVotes] = useState<Record<string, number[]>>({});
  const [pendingPollPick, setPendingPollPick] = useState<Record<string, number[]>>({});
  const [openReactPickerId, setOpenReactPickerId] = useState<string | null>(null);

  const [editingPost, setEditingPost] = useState<ChannelPost | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [showShare, setShowShare] = useState(false);
  const [showDashboard, setShowDashboard] = useState(false);
  const [showEditChannel, setShowEditChannel] = useState(false);

  const canPublish = isOwner || isAdmin;

  // Load membership + subscribe to channel metadata
  useEffect(() => {
    let active = true;
    setAccessDenied(false);
    setFeedError('');
    setOlderPosts([]);
    setCursor(null);

    getMyChannelMembership(channelId, myProfile.uid)
      .then((m) => {
        if (!active) return;
        setIsFollowing(m.isFollowing);
        setMuted(m.muted);
        setIsAdmin(m.isAdmin);
        setIsOwner(m.isOwner);
        if (m.isFollowing) {
          markChannelRead(channelId, myProfile.uid).catch(() => {});
        }
      })
      .catch(() => {});

    const unsubCh = subscribeChannelDoc(
      channelId,
      (ch) => {
        if (!active) return;
        setChannel(ch);
        setLoadingChannel(false);
        if (ch && ch.ownerUid === myProfile.uid) {
          setIsOwner(true);
          setIsAdmin(true);
        }
      },
      (err) => {
        if (!active) return;
        setLoadingChannel(false);
        const msg = formatAppError(err, 'firestore');
        if (msg.toLowerCase().includes('permission')) {
          setAccessDenied(true);
        } else {
          setFeedError(msg);
        }
      }
    );

    return () => {
      active = false;
      unsubCh();
    };
  }, [channelId, myProfile.uid]);

  // Subscribe to latest paginated posts
  useEffect(() => {
    if (accessDenied) return;
    const unsubPosts = subscribeLatestChannelPosts(
      channelId,
      CHANNEL_POSTS_PAGE_SIZE,
      (items, lastDoc, more) => {
        setPosts(items);
        setCursor((prev) => prev || lastDoc);
        setHasMore((prev) => (olderPosts.length > 0 ? prev : more));
      },
      (err) => {
        const msg = formatAppError(err, 'firestore');
        if (msg.toLowerCase().includes('permission')) {
          setAccessDenied(true);
        } else {
          setFeedError(msg);
        }
      }
    );
    return () => unsubPosts();
  }, [channelId, accessDenied]);

  const allPosts = React.useMemo(() => {
    const seen = new Set<string>();
    const merged: ChannelPost[] = [];
    for (const p of [...posts, ...olderPosts]) {
      if (!seen.has(p.postId)) {
        seen.add(p.postId);
        merged.push(p);
      }
    }
    return merged;
  }, [posts, olderPosts]);

  // Fetch caller's own reaction & poll vote state for visible posts (zero PII exposure)
  useEffect(() => {
    let active = true;
    const missingReactions = allPosts.filter((p) => !(p.postId in myReactions));
    const missingVotes = allPosts.filter((p) => p.type === 'poll' && !(p.postId in myPollVotes));
    if (missingReactions.length === 0 && missingVotes.length === 0) return;

    Promise.all([
      ...missingReactions.slice(0, 20).map(async (p) => ({
        postId: p.postId,
        emoji: await getMyPostReaction(channelId, p.postId, myProfile.uid),
      })),
      ...missingVotes.slice(0, 15).map(async (p) => ({
        postId: p.postId,
        vote: await getMyPollVote(channelId, p.postId, myProfile.uid),
      })),
    ]).then((results) => {
      if (!active) return;
      const rPatch: Record<string, ChannelReactionEmoji | null> = {};
      const vPatch: Record<string, number[]> = {};
      for (const r of results) {
        if ('emoji' in r) rPatch[r.postId] = r.emoji;
        if ('vote' in r && r.vote) vPatch[r.postId] = r.vote;
      }
      if (Object.keys(rPatch).length > 0) setMyReactions((prev) => ({ ...prev, ...rPatch }));
      if (Object.keys(vPatch).length > 0) setMyPollVotes((prev) => ({ ...prev, ...vPatch }));
    });
    return () => {
      active = false;
    };
  }, [allPosts, channelId, myProfile.uid]);

  const handleLoadOlder = useCallback(async () => {
    if (!cursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await fetchChannelPostsPage(channelId, cursor, CHANNEL_POSTS_PAGE_SIZE);
      setOlderPosts((prev) => [...prev, ...page.items]);
      setCursor(page.lastDoc);
      setHasMore(page.hasMore);
    } catch (err) {
      setFeedError(formatAppError(err, 'firestore'));
    } finally {
      setLoadingOlder(false);
    }
  }, [channelId, cursor, loadingOlder]);

  const handleFollowToggle = async () => {
    if (!channel || membershipBusy) return;
    setMembershipBusy(true);
    setFeedError('');
    try {
      if (isFollowing) {
        await unfollowChannel(channel.channelId, myProfile.uid);
        setIsFollowing(false);
        setMuted(false);
      } else {
        await followChannel({ channel, uid: myProfile.uid });
        setIsFollowing(true);
        setMuted(false);
      }
    } catch (err) {
      setFeedError(formatAppError(err, 'firestore'));
    } finally {
      setMembershipBusy(false);
    }
  };

  const handleMuteToggle = async () => {
    if (!channel || !isFollowing || membershipBusy) return;
    const nextMuted = !muted;
    setMembershipBusy(true);
    try {
      await setChannelMuted(channel.channelId, myProfile.uid, nextMuted);
      setMuted(nextMuted);
      const nextMutedIds = nextMuted
        ? Array.from(new Set([...mutedChannelIds, channel.channelId]))
        : mutedChannelIds.filter((id) => id !== channel.channelId);
      syncMutedChannelsToServer(nextMutedIds).catch(() => {});
    } catch (err) {
      setFeedError(formatAppError(err, 'firestore'));
    } finally {
      setMembershipBusy(false);
    }
  };

  const handleReact = async (postId: string, emoji: ChannelReactionEmoji) => {
    setOpenReactPickerId(null);
    try {
      const next = await toggleChannelPostReaction({
        channelId,
        postId,
        uid: myProfile.uid,
        emoji,
      });
      setMyReactions((prev) => ({ ...prev, [postId]: next }));
    } catch (err) {
      setFeedError(formatAppError(err, 'firestore'));
    }
  };

  const handleVote = async (post: ChannelPost, optionIndexes: number[]) => {
    if (myPollVotes[post.postId]) return;
    try {
      const saved = await submitChannelPollVote({
        channelId,
        postId: post.postId,
        uid: myProfile.uid,
        optionIndexes,
      });
      setMyPollVotes((prev) => ({ ...prev, [post.postId]: saved }));
      setPendingPollPick((prev) => {
        const copy = { ...prev };
        delete copy[post.postId];
        return copy;
      });
    } catch (err) {
      setFeedError(formatAppError(err, 'firestore'));
    }
  };

  const handleSaveEditPost = async () => {
    if (!editingPost) return;
    try {
      await editChannelPost({
        channelId,
        postId: editingPost.postId,
        text: editingPost.type === 'poll' ? editingPost.text : editDraft,
        pollQuestion: editingPost.type === 'poll' ? editDraft : undefined,
      });
      setEditingPost(null);
      setEditDraft('');
    } catch (err) {
      setFeedError(formatAppError(err, 'firestore'));
    }
  };

  const handleDeletePost = async (postId: string) => {
    try {
      await deleteChannelPost(channelId, postId);
      setOlderPosts((prev) => prev.filter((p) => p.postId !== postId));
    } catch (err) {
      setFeedError(formatAppError(err, 'firestore'));
    }
  };

  if (loadingChannel) {
    return (
      <div className="flex-1 flex items-center justify-center bg-[#F7FBF8] dark:bg-[#0B141A]">
        <Loader2 className="w-6 h-6 animate-spin text-[#00A884]" />
      </div>
    );
  }

  if (accessDenied) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[#F7FBF8] dark:bg-[#0B141A] space-y-3">
        <Lock className="w-10 h-10 text-amber-500" />
        <h3 className="font-display font-bold text-base">
          {isUr ? 'یہ پرائیویٹ چینل ہے' : 'Private Channel'}
        </h3>
        <p className="text-xs text-slate-500 max-w-sm">
          {isUr
            ? 'آپ کو اس پرائیویٹ چینل کا مواد دیکھنے کے لیے درست انوائٹ لنک یا QR کوڈ سے فالو کرنا ہوگا۔'
            : 'Follow this private channel using a valid invite link or QR code to view its updates.'}
        </p>
        <button
          type="button"
          onClick={onBack}
          className="px-4 py-2 rounded-xl bg-[#00A884] text-white text-xs font-semibold"
        >
          {isUr ? 'واپس جائیں' : 'Back to Channels'}
        </button>
      </div>
    );
  }

  if (!channel) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-[#F7FBF8] dark:bg-[#0B141A] space-y-3">
        <p className="text-sm font-semibold">
          {isUr ? 'چینل دستیاب نہیں ہے۔' : 'Channel not found or deleted.'}
        </p>
        <button
          type="button"
          onClick={onBack}
          className="px-4 py-2 rounded-xl bg-[#00A884] text-white text-xs font-semibold"
        >
          {isUr ? 'واپس جائیں' : 'Back'}
        </button>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#EFEAE2]/50 dark:bg-[#0B141A]">
      {/* Header */}
      <header className="px-3 py-2.5 bg-white dark:bg-[#111B21] border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 md:hidden"
            aria-label="Back"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center overflow-hidden shrink-0">
            {channel.photoUrl ? (
              <img
                src={channel.photoUrl}
                alt={channel.name}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              channel.name.slice(0, 1).toUpperCase()
            )}
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-bold flex items-center gap-1 truncate">
              <span className="truncate">{channel.name}</span>
              <BadgeCheck className="w-4 h-4 text-[#00A884] shrink-0" />
            </h2>
            <p className="text-[11px] text-slate-500 flex items-center gap-1.5 truncate">
              <span>{formatFollowerCount(channel.followerCount)} {isUr ? 'فالوورز' : 'followers'}</span>
              <span>·</span>
              <span className="inline-flex items-center gap-0.5">
                {channel.visibility === 'private' ? (
                  <Lock className="w-3 h-3" />
                ) : (
                  <Globe className="w-3 h-3" />
                )}
                {getChannelCategoryLabel(channel.category, language)}
              </span>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {!isOwner && (
            <button
              type="button"
              disabled={membershipBusy}
              onClick={handleFollowToggle}
              className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-colors ${
                isFollowing
                  ? 'border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                  : 'bg-[#00A884] hover:bg-emerald-700 text-white'
              }`}
            >
              {isFollowing ? (isUr ? 'ان فالو' : 'Following') : isUr ? 'فالو' : 'Follow'}
            </button>
          )}
          {isFollowing && (
            <button
              type="button"
              disabled={membershipBusy}
              onClick={handleMuteToggle}
              className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
              title={muted ? (isUr ? 'ان میوٹ کریں' : 'Unmute notifications') : (isUr ? 'میوٹ کریں' : 'Mute notifications')}
            >
              {muted ? <BellOff className="w-4 h-4 text-amber-500" /> : <Bell className="w-4 h-4" />}
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowShare(true)}
            className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            title={isUr ? 'لنک / QR شیئر کریں' : 'Share channel link & QR'}
          >
            <QrCode className="w-4 h-4" />
          </button>
          {canPublish && (
            <button
              type="button"
              onClick={() => setShowDashboard(true)}
              className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-[#00A884]"
              title={isUr ? 'چینل ڈیش بورڈ' : 'Channel Dashboard'}
            >
              <BarChart3 className="w-4 h-4" />
            </button>
          )}
        </div>
      </header>

      {/* Channel description & privacy notice */}
      <div className="px-4 py-2 bg-emerald-50/70 dark:bg-[#111B21]/70 border-b border-emerald-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400 shrink-0">
        <span className="truncate max-w-xl">
          {channel.description || (isUr ? 'یک طرفہ براڈکاسٹ چینل۔' : 'One-way broadcast channel.')}
        </span>
        <span className="text-emerald-700 dark:text-emerald-400 font-medium">
          {isUr ? 'فون نمبر اور ای میل محفوظ ہیں' : 'Follower privacy protected'}
        </span>
      </div>

      {feedError && (
        <div className="mx-3 mt-2 p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs">
          {feedError}
        </div>
      )}

      {/* Feed */}
      <div className="flex-1 overflow-y-auto p-3 md:p-5 space-y-3">
        {hasMore && (
          <div className="flex justify-center">
            <button
              type="button"
              onClick={handleLoadOlder}
              disabled={loadingOlder}
              className="px-4 py-1.5 rounded-full bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 text-xs font-semibold text-[#00A884] flex items-center gap-1.5"
            >
              {loadingOlder && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{isUr ? 'پرانی اپ ڈیٹس لوڈ کریں' : 'Load older updates'}</span>
            </button>
          </div>
        )}

        {allPosts.length === 0 ? (
          <div className="py-12 text-center space-y-2">
            <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
              {isUr ? 'ابھی کوئی اپ ڈیٹ شائع نہیں ہوئی' : 'No updates yet'}
            </p>
            <p className="text-xs text-slate-500">
              {canPublish
                ? isUr
                  ? 'نیچے سے اپنی پہلی پوسٹ، تصویر، ویڈیو، وائس یا پول شائع کریں۔'
                  : 'Use the composer below to broadcast your first update.'
                : isUr
                  ? 'جب ایڈمن اپ ڈیٹ شائع کریں گے تو وہ یہاں خودکار ظاہر ہو گی۔'
                  : 'Updates published by channel admins will appear here automatically.'}
            </p>
          </div>
        ) : (
          [...allPosts].reverse().map((post) => {
            const safeMedia = sanitizeChannelMediaUrl(post.mediaUrl);
            const myEmoji = myReactions[post.postId] || null;
            const myVote = myPollVotes[post.postId] || null;
            const canEditOrDelete = isOwner || post.authorUid === myProfile.uid;
            const stickerMeta =
              post.type === 'sticker'
                ? CHANNEL_STICKER_PACK.find((s) => s.emoji === post.stickerEmoji)
                : null;

            return (
              <article
                key={post.postId}
                className="max-w-xl rounded-2xl bg-white dark:bg-[#1F2C34] border border-slate-200/80 dark:border-slate-800 p-3.5 shadow-sm space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500">
                  <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                    {post.authorName}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span>
                      {formatChannelTime(post.createdAt)}
                      {post.edited ? ` · ${isUr ? 'ترمیم شدہ' : 'edited'}` : ''}
                    </span>
                    {canEditOrDelete && (
                      <>
                        {(post.type === 'text' ||
                          post.type === 'image' ||
                          post.type === 'video' ||
                          post.type === 'audio' ||
                          post.type === 'poll') && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingPost(post);
                              setEditDraft(post.type === 'poll' ? post.pollQuestion : post.text);
                            }}
                            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-700"
                            title={isUr ? 'ترمیم' : 'Edit'}
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleDeletePost(post.postId)}
                          className="p-1 rounded hover:bg-rose-50 dark:hover:bg-rose-950/40 text-rose-500"
                          title={isUr ? 'حذف' : 'Delete'}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Body by type */}
                {post.type === 'image' && safeMedia && (
                  <img
                    src={safeMedia}
                    alt={post.text || post.mediaName || 'Channel image'}
                    className="w-full max-h-96 object-cover rounded-xl bg-slate-100 dark:bg-slate-900"
                  />
                )}
                {post.type === 'video' && safeMedia && (
                  <video
                    src={safeMedia}
                    controls
                    playsInline
                    preload="metadata"
                    className="w-full max-h-96 rounded-xl bg-black"
                  />
                )}
                {(post.type === 'audio' || post.type === 'voice') && safeMedia && (
                  <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-[#0B141A] space-y-1">
                    {post.type === 'voice' && (
                      <p className="text-[11px] font-semibold text-[#00A884]">
                        {isUr ? 'وائس اپ ڈیٹ' : 'Voice update'}
                        {post.audioDuration > 0 ? ` · ${Math.round(post.audioDuration)}s` : ''}
                      </p>
                    )}
                    <audio src={safeMedia} controls className="w-full h-9" />
                  </div>
                )}
                {post.type === 'sticker' && (
                  <div
                    className={`w-36 h-36 rounded-2xl bg-gradient-to-br ${
                      stickerMeta?.bg || 'from-emerald-500 to-teal-600'
                    } text-white flex flex-col items-center justify-center gap-1`}
                  >
                    <span className="text-5xl">{post.stickerEmoji || '🎉'}</span>
                    {stickerMeta?.label && (
                      <span className="text-xs font-bold">{stickerMeta.label}</span>
                    )}
                  </div>
                )}
                {post.type === 'poll' && (
                  <div className="space-y-2 p-2.5 rounded-xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200/70 dark:border-slate-800">
                    <p className="text-sm font-bold text-slate-900 dark:text-white">
                      {post.pollQuestion}
                    </p>
                    <div className="space-y-1.5">
                      {post.pollOptions.map((opt, idx) => {
                        const pcts = computePollPercentages(post.pollCounts, post.totalVotes);
                        const selected = myVote
                          ? myVote.includes(idx)
                          : (pendingPollPick[post.postId] || []).includes(idx);
                        return (
                          <button
                            key={idx}
                            type="button"
                            disabled={Boolean(myVote)}
                            onClick={() => {
                              if (post.pollMultiple) {
                                const cur = pendingPollPick[post.postId] || [];
                                const next = cur.includes(idx)
                                  ? cur.filter((x) => x !== idx)
                                  : [...cur, idx];
                                setPendingPollPick((prev) => ({ ...prev, [post.postId]: next }));
                              } else {
                                handleVote(post, [idx]);
                              }
                            }}
                            className={`w-full text-left p-2 rounded-xl border text-xs transition-colors ${
                              selected
                                ? 'border-[#00A884] bg-emerald-50 dark:bg-emerald-950/40'
                                : 'border-slate-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium">{opt}</span>
                              {myVote && (
                                <span className="text-[11px] font-bold tabular-nums text-[#00A884]">
                                  {pcts[idx] || 0}%
                                </span>
                              )}
                            </div>
                            {myVote && (
                              <div className="mt-1 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-[#00A884]"
                                  style={{ width: `${pcts[idx] || 0}%` }}
                                />
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-500">
                      <span className="tabular-nums">
                        {post.totalVotes} {isUr ? 'ووٹس' : 'votes'}
                        {myVote ? ` · ${isUr ? 'آپ کا ووٹ درج ہو گیا' : 'Voted'}` : ''}
                      </span>
                      {post.pollMultiple && !myVote && (pendingPollPick[post.postId] || []).length > 0 && (
                        <button
                          type="button"
                          onClick={() => handleVote(post, pendingPollPick[post.postId] || [])}
                          className="px-3 py-1 rounded-full bg-[#00A884] text-white font-semibold"
                        >
                          {isUr ? 'ووٹ جمع کریں' : 'Submit Vote'}
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {post.text && (
                  <p className="text-sm text-slate-800 dark:text-slate-100 whitespace-pre-wrap break-words">
                    {post.text}
                  </p>
                )}

                {/* Reactions Row */}
                <div className="relative flex flex-wrap items-center gap-1.5 pt-1">
                  {CHANNEL_REACTION_EMOJIS.map((em) => {
                    const count = Number(post.reactionCounts?.[em] || 0);
                    if (count <= 0 && myEmoji !== em) return null;
                    return (
                      <button
                        key={em}
                        type="button"
                        onClick={() => handleReact(post.postId, em)}
                        className={`px-2 py-0.5 rounded-full text-xs border flex items-center gap-1 tabular-nums ${
                          myEmoji === em
                            ? 'border-[#00A884] bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 font-semibold'
                            : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A]'
                        }`}
                      >
                        <span>{em}</span>
                        <span>{count}</span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() =>
                      setOpenReactPickerId((prev) => (prev === post.postId ? null : post.postId))
                    }
                    className="p-1.5 rounded-full border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500"
                    title={isUr ? 'ری ایکشن شامل کریں' : 'Add reaction'}
                  >
                    <SmilePlus className="w-3.5 h-3.5" />
                  </button>

                  {openReactPickerId === post.postId && (
                    <div className="absolute bottom-8 left-0 z-20 flex items-center gap-1 p-1.5 rounded-full bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 shadow-xl">
                      {CHANNEL_REACTION_EMOJIS.map((em) => (
                        <button
                          key={em}
                          type="button"
                          onClick={() => handleReact(post.postId, em)}
                          className={`w-8 h-8 rounded-full text-base hover:bg-slate-100 dark:hover:bg-slate-800 ${
                            myEmoji === em ? 'bg-emerald-100 dark:bg-emerald-900/50' : ''
                          }`}
                        >
                          {em}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </article>
            );
          })
        )}
      </div>

      {/* Bottom Area: Composer for Owner/Admin, One-way notice for followers */}
      {canPublish ? (
        <ChannelPostComposer
          channel={channel}
          myProfile={myProfile}
          language={language}
          onPublished={() => {}}
        />
      ) : (
        <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] text-center text-xs text-slate-500 shrink-0">
          {isUr
            ? 'یہ ایک طرفہ چینل ہے — صرف اونر اور ایڈمنز اپ ڈیٹس شائع کر سکتے ہیں۔ آپ ری ایکٹ اور پول میں ووٹ دے سکتے ہیں۔'
            : 'This is a one-way broadcast channel. Only admins can send updates.'}
        </div>
      )}

      {/* Edit post modal */}
      {editingPost && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-3xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 p-4 space-y-3 shadow-2xl">
            <h4 className="font-bold text-sm">{isUr ? 'پوسٹ میں ترمیم کریں' : 'Edit post'}</h4>
            <textarea
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              rows={4}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setEditingPost(null)}
                className="flex-1 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold"
              >
                {isUr ? 'منسوخ' : 'Cancel'}
              </button>
              <button
                type="button"
                onClick={handleSaveEditPost}
                className="flex-1 py-2 rounded-xl bg-[#00A884] text-white text-xs font-semibold"
              >
                {isUr ? 'محفوظ کریں' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showShare && (
        <ChannelShareModal
          channelName={channel.name}
          inviteCode={channel.inviteCode}
          visibility={channel.visibility}
          language={language}
          onClose={() => setShowShare(false)}
        />
      )}

      {showDashboard && (
        <ChannelDashboardModal
          channel={channel}
          posts={allPosts}
          myProfile={myProfile}
          language={language}
          onClose={() => setShowDashboard(false)}
          onOpenEdit={() => {
            setShowDashboard(false);
            setShowEditChannel(true);
          }}
          onOpenShare={() => {
            setShowDashboard(false);
            setShowShare(true);
          }}
          onDeleted={() => {
            setShowDashboard(false);
            onChannelDeleted(channel.channelId);
          }}
        />
      )}

      {showEditChannel && (
        <ChannelCreateModal
          myProfile={myProfile}
          language={language}
          editingChannel={channel}
          onClose={() => setShowEditChannel(false)}
          onSaved={(updated) => {
            setChannel(updated);
            setShowEditChannel(false);
          }}
        />
      )}
    </div>
  );
};
