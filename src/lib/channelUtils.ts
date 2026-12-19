import {
  CHANNEL_CATEGORIES,
  CHANNEL_REACTION_EMOJIS,
  Channel,
  ChannelCategory,
  ChannelReactionEmoji,
  ChannelReactionMap,
} from '../types/channel';

export const CHANNEL_NAME_MAX = 80;
export const CHANNEL_DESC_MAX = 500;
export const CHANNEL_POST_TEXT_MAX = 4000;
export const CHANNEL_POLL_QUESTION_MAX = 300;
export const CHANNEL_POLL_MIN_OPTIONS = 2;
export const CHANNEL_POLL_MAX_OPTIONS = 10;
export const CHANNEL_POLL_OPTION_MAX = 120;
export const CHANNEL_PAGE_SIZE = 20;
export const CHANNEL_POSTS_PAGE_SIZE = 15;

export function generateChannelId(): string {
  const bytes = new Uint8Array(9);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `ch_${Date.now().toString(36)}_${hex}`;
}

export function generateChannelInviteCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

export function generateChannelPostId(): string {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `cp_${Date.now().toString(36)}_${hex}`;
}

export function buildChannelShareUrl(inviteCode: string, origin?: string): string {
  const base =
    origin ||
    (typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://waqas.chat');
  return `${base.replace(/\/+$/, '')}/?channel=${encodeURIComponent(inviteCode.trim())}`;
}

export function extractChannelInviteCode(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return '';
  try {
    if (trimmed.includes('://') || trimmed.includes('channel=')) {
      const parsed = new URL(
        trimmed.startsWith('http') ? trimmed : `https://example.com/${trimmed.replace(/^\/+/, '')}`
      );
      const fromParam = parsed.searchParams.get('channel') || '';
      const cleanParam = fromParam.trim();
      if (/^[a-zA-Z0-9_-]{6,32}$/.test(cleanParam)) return cleanParam;
    }
  } catch {
    // Fallback to raw code check below
  }
  return /^[a-zA-Z0-9_-]{6,32}$/.test(trimmed) ? trimmed : '';
}

export function isValidChannelCategory(value: unknown): value is ChannelCategory {
  return CHANNEL_CATEGORIES.some((c) => c.id === value);
}

export function getChannelCategoryLabel(category: ChannelCategory, lang: 'en' | 'ur'): string {
  const found = CHANNEL_CATEGORIES.find((c) => c.id === category);
  if (!found) return lang === 'ur' ? 'عام' : 'General';
  return lang === 'ur' ? found.labelUr : found.labelEn;
}

export function formatFollowerCount(count: number): string {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}

export function createEmptyReactionMap(): ChannelReactionMap {
  return {
    '👍': 0,
    '❤️': 0,
    '🔥': 0,
    '😂': 0,
    '😮': 0,
    '👏': 0,
    '😢': 0,
    '🙏': 0,
  };
}

export function computeUpdatedReactionMap(
  current: ChannelReactionMap | undefined,
  prevEmoji: ChannelReactionEmoji | null,
  nextEmoji: ChannelReactionEmoji | null
): { map: ChannelReactionMap; delta: number } {
  const map: ChannelReactionMap = createEmptyReactionMap();
  for (const e of CHANNEL_REACTION_EMOJIS) {
    map[e] = Math.max(0, Math.floor(Number(current?.[e] || 0)));
  }

  let delta = 0;
  if (prevEmoji && CHANNEL_REACTION_EMOJIS.includes(prevEmoji)) {
    if ((map[prevEmoji] || 0) > 0) {
      map[prevEmoji] = (map[prevEmoji] || 0) - 1;
      delta -= 1;
    }
  }
  if (nextEmoji && CHANNEL_REACTION_EMOJIS.includes(nextEmoji)) {
    map[nextEmoji] = (map[nextEmoji] || 0) + 1;
    delta += 1;
  }
  return { map, delta };
}

export function computePollPercentages(counts: number[], totalVotes: number): number[] {
  const safeTotal = Math.max(0, Math.floor(Number(totalVotes) || 0));
  if (safeTotal === 0) return counts.map(() => 0);
  return counts.map((c) => Math.min(100, Math.round((Math.max(0, c) / safeTotal) * 100)));
}

export function buildUpdatedPollCounts(
  currentCounts: number[],
  optionCount: number,
  selectedIndexes: number[],
  pollMultiple: boolean
): number[] {
  const next = Array.from({ length: optionCount }, (_, idx) =>
    Math.max(0, Math.floor(Number(currentCounts[idx] || 0)))
  );
  const uniqueValid = Array.from(
    new Set(
      selectedIndexes.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < optionCount)
    )
  );
  const chosen = pollMultiple ? uniqueValid : uniqueValid.slice(0, 1);
  for (const idx of chosen) {
    next[idx] += 1;
  }
  return next;
}

export function filterChannelsByQueryAndCategory(
  channels: Channel[],
  search: string,
  category: ChannelCategory | 'all'
): Channel[] {
  const q = search.trim().toLowerCase();
  return channels.filter((ch) => {
    if (category !== 'all' && ch.category !== category) return false;
    if (!q) return true;
    return (
      ch.nameLower.includes(q) ||
      ch.description.toLowerCase().includes(q) ||
      ch.category.toLowerCase().includes(q)
    );
  });
}

export function buildChannelNotifyDedupeKey(channelId: string, postId: string, uid: string): string {
  return `${channelId}:${postId}:${uid}`;
}

export function formatChannelPostPreview(params: {
  type: 'text' | 'image' | 'video' | 'audio' | 'voice' | 'poll' | 'sticker';
  text?: string;
  pollQuestion?: string;
  stickerEmoji?: string;
}): string {
  const caption = (params.text || '').trim();
  switch (params.type) {
    case 'image':
      return caption ? `📷 ${caption.slice(0, 160)}` : '📷 Photo';
    case 'video':
      return caption ? `🎥 ${caption.slice(0, 160)}` : '🎥 Video';
    case 'voice':
      return '🎤 Voice update';
    case 'audio':
      return caption ? `🎵 ${caption.slice(0, 160)}` : '🎵 Audio';
    case 'poll':
      return `📊 ${(params.pollQuestion || 'Poll').slice(0, 160)}`;
    case 'sticker':
      return `${params.stickerEmoji || '✨'} Sticker`;
    default:
      return caption.slice(0, 180) || 'New update';
  }
}

export function canUserPublishToChannel(
  userUid: string | null | undefined,
  ownerUid: string,
  isAdmin: boolean
): boolean {
  if (!userUid) return false;
  return userUid === ownerUid || isAdmin;
}

export function isTimestampMs(value: unknown): number {
  if (!value) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof (value as { toMillis?: () => number })?.toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (typeof (value as { toDate?: () => Date })?.toDate === 'function') {
    return (value as { toDate: () => Date }).toDate().getTime();
  }
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

export function formatChannelTime(value: unknown): string {
  const ms = isTimestampMs(value);
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function sanitizeChannelMediaUrl(url: string): string {
  const trimmed = (url || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/api/media/')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    return '';
  }
  return '';
}
