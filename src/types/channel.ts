export type ChannelCategory =
  | 'general'
  | 'news'
  | 'tech'
  | 'business'
  | 'education'
  | 'entertainment'
  | 'sports'
  | 'lifestyle'
  | 'community';

export type ChannelVisibility = 'public' | 'private';

export type ChannelRole = 'owner' | 'admin' | 'follower';

export type ChannelPostType =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'voice'
  | 'poll'
  | 'sticker';

export const CHANNEL_CATEGORIES: Array<{ id: ChannelCategory; labelEn: string; labelUr: string }> = [
  { id: 'general', labelEn: 'General', labelUr: 'عام' },
  { id: 'news', labelEn: 'News', labelUr: 'خبریں' },
  { id: 'tech', labelEn: 'Tech', labelUr: 'ٹیکنالوجی' },
  { id: 'business', labelEn: 'Business', labelUr: 'کاروبار' },
  { id: 'education', labelEn: 'Education', labelUr: 'تعلیم' },
  { id: 'entertainment', labelEn: 'Entertainment', labelUr: 'تفریح' },
  { id: 'sports', labelEn: 'Sports', labelUr: 'کھیل' },
  { id: 'lifestyle', labelEn: 'Lifestyle', labelUr: 'طرزِ زندگی' },
  { id: 'community', labelEn: 'Community', labelUr: 'کمیونٹی' },
];

export const CHANNEL_REACTION_EMOJIS = ['👍', '❤️', '🔥', '😂', '😮', '👏', '😢', '🙏'] as const;
export type ChannelReactionEmoji = (typeof CHANNEL_REACTION_EMOJIS)[number];

export const CHANNEL_STICKER_PACK: Array<{ id: string; emoji: string; label: string; bg: string }> = [
  { id: 's1', emoji: '🎉', label: 'Congrats', bg: 'from-emerald-500 to-teal-600' },
  { id: 's2', emoji: '📢', label: 'Update', bg: 'from-sky-500 to-cyan-600' },
  { id: 's3', emoji: '🚀', label: 'Launch', bg: 'from-indigo-500 to-violet-600' },
  { id: 's4', emoji: '❤️', label: 'Thanks', bg: 'from-rose-500 to-pink-600' },
  { id: 's5', emoji: '🔥', label: 'Trending', bg: 'from-amber-500 to-orange-600' },
  { id: 's6', emoji: '✅', label: 'Confirmed', bg: 'from-green-500 to-emerald-600' },
  { id: 's7', emoji: '📌', label: 'Notice', bg: 'from-slate-600 to-slate-800' },
  { id: 's8', emoji: '🌙', label: 'Salam', bg: 'from-teal-600 to-emerald-800' },
];

export interface Channel {
  channelId: string;
  name: string;
  nameLower: string;
  description: string;
  photoUrl: string;
  category: ChannelCategory;
  visibility: ChannelVisibility;
  inviteCode: string;
  inviteEnabled: boolean;
  ownerUid: string;
  followerCount: number;
  postCount: number;
  totalReactions: number;
  totalPollVotes: number;
  lastPostPreview: string;
  lastPostAt: unknown;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface ChannelAdmin {
  uid: string;
  displayName: string;
  photoUrl: string;
  role: 'owner' | 'admin';
  addedBy: string;
  addedAt: unknown;
}

export interface ChannelFollower {
  uid: string;
  muted: boolean;
  joinedAt: unknown;
  updatedAt: unknown;
}

export interface FollowedChannelEntry {
  channelId: string;
  name: string;
  photoUrl: string;
  category: ChannelCategory;
  visibility: ChannelVisibility;
  inviteCode: string;
  role: ChannelRole;
  muted: boolean;
  lastPostPreview: string;
  lastPostAt: unknown;
  unreadCount: number;
  lastReadAtMs: number;
  followedAt: unknown;
  updatedAt: unknown;
}

export interface ChannelInvite {
  inviteCode: string;
  channelId: string;
  name: string;
  description: string;
  photoUrl: string;
  category: ChannelCategory;
  visibility: ChannelVisibility;
  ownerUid: string;
  enabled: boolean;
  createdAt: unknown;
  updatedAt: unknown;
}

export type ChannelReactionMap = Partial<Record<ChannelReactionEmoji, number>>;

export interface ChannelPost {
  postId: string;
  channelId: string;
  authorUid: string;
  authorName: string;
  type: ChannelPostType;
  text: string;
  mediaUrl: string;
  mediaName: string;
  mediaSize: number;
  mediaMime: string;
  audioDuration: number;
  stickerEmoji: string;
  pollQuestion: string;
  pollOptions: string[];
  pollMultiple: boolean;
  pollCounts: number[];
  totalVotes: number;
  reactionCounts: ChannelReactionMap;
  totalReactions: number;
  edited: boolean;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface ChannelReactionDoc {
  uid: string;
  emoji: ChannelReactionEmoji;
  updatedAt: unknown;
}

export interface ChannelPollVoteDoc {
  uid: string;
  optionIndexes: number[];
  createdAt: unknown;
}
