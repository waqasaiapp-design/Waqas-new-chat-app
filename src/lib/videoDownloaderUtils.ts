export type DownloaderPlatform = 'youtube' | 'tiktok' | 'facebook' | 'instagram' | 'direct';

export type DownloaderQualityTag = '360p' | '480p' | '720p' | '1080p' | 'source';

export interface VideoQualityOption {
  formatId: string;
  label: string;
  qualityTag: DownloaderQualityTag;
  height: number;
  container: string;
  mimeType: string;
  sizeBytes?: number;
  hasAudio: boolean;
}

export interface DetectedDownloaderLink {
  url: string;
  platform: DownloaderPlatform;
  platformLabel: string;
  kindLabel: string;
  isShortOrReel: boolean;
  host: string;
}

export interface DownloaderInspectResponse {
  ok: boolean;
  platform?: DownloaderPlatform;
  platformLabel?: string;
  kindLabel?: string;
  isShortOrReel?: boolean;
  url?: string;
  title?: string;
  author?: string;
  durationSec?: number;
  thumbnailUrl?: string;
  downloadable: boolean;
  formats: VideoQualityOption[];
  limitationReason?: string;
  code?: string;
  message?: string;
}

export interface DownloadHistoryItem {
  id: string;
  sourceUrl: string;
  platform: DownloaderPlatform;
  platformLabel: string;
  title: string;
  thumbnailUrl: string;
  fileName: string;
  qualityLabel: string;
  mimeType: string;
  sizeBytes: number;
  savedLocationLabel: string;
  savedAtMs: number;
  nativeUri?: string;
}

const HISTORY_STORAGE_KEY = 'waqas_video_downloader_history_v1';
const MAX_HISTORY_ITEMS = 50;

const TIKTOK_HOSTS = new Set([
  'tiktok.com',
  'www.tiktok.com',
  'm.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
]);

const FACEBOOK_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'mbasic.facebook.com',
  'web.facebook.com',
  'fb.watch',
  'www.fb.watch',
  'fb.com',
  'www.fb.com',
]);

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'music.youtube.com',
]);

const INSTAGRAM_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'm.instagram.com',
]);

const DIRECT_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|3gp)(\?.*)?$/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`]+/gi;

function isPrivateLiteral(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (h === '::1' || h === '::' || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) {
    return true;
  }
  const m172 = /^172\.(\d{1,3})\./.exec(h);
  if (m172) {
    const oct = Number(m172[1]);
    if (oct >= 16 && oct <= 31) return true;
  }
  if (/^(fc|fd|fe80)/i.test(h) && h.includes(':')) return true;
  if (!h.includes('.') && !h.includes(':')) return true;
  if (/^0x[0-9a-f]+$/i.test(h) || /^\d+$/.test(h)) return true;
  return false;
}

export function validateDownloaderUrl(rawUrl: string): URL | null {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return null;
  if (isPrivateLiteral(parsed.hostname)) return null;
  return parsed;
}

export function isInstagramHost(hostname: string): boolean {
  return INSTAGRAM_HOSTS.has(hostname.toLowerCase());
}

export function isInstagramMediaHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'instagram.com' ||
    h.endsWith('.instagram.com') ||
    h === 'cdninstagram.com' ||
    h.endsWith('.cdninstagram.com') ||
    h === 'fbcdn.net' ||
    h.endsWith('.fbcdn.net')
  );
}

export function getPlatformLabel(platform: DownloaderPlatform): string {
  switch (platform) {
    case 'youtube':
      return 'YouTube';
    case 'tiktok':
      return 'TikTok';
    case 'facebook':
      return 'Facebook';
    case 'instagram':
      return 'Instagram';
    default:
      return 'Direct Video';
  }
}

export function detectDownloaderLink(input: string): DetectedDownloaderLink | null {
  if (!input || typeof input !== 'string') return null;
  const matches = input.match(URL_IN_TEXT_RE) || [];
  const candidates = matches.length > 0 ? matches : [input.trim()];

  for (const raw of candidates) {
    const cleaned = raw.trim().replace(/[),.;:!?\]}>]+$/g, '');
    const parsed = validateDownloaderUrl(cleaned);
    if (!parsed) continue;
    const host = parsed.hostname.toLowerCase();
    const p = parsed.pathname;

    if (YOUTUBE_HOSTS.has(host)) {
      const isShort = /^\/shorts\/[A-Za-z0-9_-]{6,}/i.test(p);
      const isWatch = p === '/watch' && parsed.searchParams.has('v');
      const isShortHost = host === 'youtu.be' && p.length > 1;
      const isOtherVideo = /^\/(embed|live)\/[A-Za-z0-9_-]{6,}/i.test(p);
      if (isShort || isWatch || isShortHost || isOtherVideo) {
        return {
          url: parsed.toString(),
          platform: 'youtube',
          platformLabel: 'YouTube',
          kindLabel: isShort ? 'YouTube Short' : 'YouTube Video',
          isShortOrReel: isShort,
          host,
        };
      }
    }

    if (TIKTOK_HOSTS.has(host)) {
      const isShortHost = (host === 'vm.tiktok.com' || host === 'vt.tiktok.com') && p.length > 1;
      const isVideoPath =
        /\/@[^/]+\/video\/\d+/i.test(p) ||
        /\/video\/\d+/i.test(p) ||
        /\/t\/[A-Za-z0-9_-]+/i.test(p) ||
        /\/v\/\d+/i.test(p);
      if (isShortHost || isVideoPath) {
        return {
          url: parsed.toString(),
          platform: 'tiktok',
          platformLabel: 'TikTok',
          kindLabel: 'TikTok Video',
          isShortOrReel: true,
          host,
        };
      }
    }

    if (FACEBOOK_HOSTS.has(host)) {
      const lowerPath = p.toLowerCase();
      const isFbWatch = (host === 'fb.watch' || host === 'www.fb.watch') && p.length > 1;
      const isReel = /\/reels?\/[a-z0-9_-]+/i.test(lowerPath) || /\/share\/r\//i.test(lowerPath);
      const isVideo =
        isFbWatch ||
        /\/videos?\//i.test(lowerPath) ||
        /\/share\/v\//i.test(lowerPath) ||
        ((lowerPath === '/watch' || lowerPath === '/watch/') && parsed.searchParams.has('v')) ||
        (lowerPath.includes('story.php') && parsed.searchParams.has('story_fbid'));
      if (isReel || isVideo) {
        return {
          url: parsed.toString(),
          platform: 'facebook',
          platformLabel: 'Facebook',
          kindLabel: isReel ? 'Facebook Reel' : 'Facebook Video',
          isShortOrReel: isReel,
          host,
        };
      }
    }

    if (INSTAGRAM_HOSTS.has(host)) {
      const lowerPath = p.toLowerCase();
      const isReel = /^\/reels?\/[A-Za-z0-9_-]+/i.test(lowerPath);
      const isPostOrTv = /^\/(p|tv)\/[A-Za-z0-9_-]+/i.test(lowerPath);
      const isShareReel = /^\/share\/(reel|video|p)\/[A-Za-z0-9_-]+/i.test(lowerPath);
      if (isReel || isPostOrTv || isShareReel) {
        return {
          url: parsed.toString(),
          platform: 'instagram',
          platformLabel: 'Instagram',
          kindLabel: isReel || /\/share\/reel\//i.test(lowerPath) ? 'Instagram Reel' : 'Instagram Video',
          isShortOrReel: isReel || /\/share\/reel\//i.test(lowerPath),
          host,
        };
      }
    }

    if (DIRECT_VIDEO_EXT_RE.test(parsed.pathname)) {
      return {
        url: parsed.toString(),
        platform: 'direct',
        platformLabel: 'Direct Video',
        kindLabel: 'Direct Video File',
        isShortOrReel: false,
        host,
      };
    }
  }

  return null;
}

export function normalizeQualityTag(height: number | undefined): DownloaderQualityTag {
  if (!height || !Number.isFinite(height) || height <= 0) return 'source';
  if (height >= 960) return '1080p';
  if (height >= 640) return '720p';
  if (height >= 420) return '480p';
  return '360p';
}

export function formatDownloaderBytes(bytes: number | undefined | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return 'Unknown size';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDownloaderDuration(seconds: number | undefined | null): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function buildDownloaderFilename(
  platform: DownloaderPlatform,
  title: string,
  qualityTag: DownloaderQualityTag,
  mimeType: string
): string {
  const lowerMime = (mimeType || '').toLowerCase();
  const ext = lowerMime.includes('webm')
    ? 'webm'
    : lowerMime.includes('quicktime')
      ? 'mov'
      : lowerMime.includes('3gpp')
        ? '3gp'
        : 'mp4';
  const cleanTitle = (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const qSuffix = qualityTag !== 'source' ? `-${qualityTag}` : '';
  const stem = cleanTitle ? `${platform}-${cleanTitle}${qSuffix}` : `${platform}-video${qSuffix}`;
  return `${stem}.${ext}`;
}

export function isLikelyIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return (
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function isLikelyAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android/i.test(navigator.userAgent || '');
}

export function loadDownloadHistory(): DownloadHistoryItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is DownloadHistoryItem =>
          Boolean(item) &&
          typeof item.id === 'string' &&
          typeof item.fileName === 'string' &&
          typeof item.sourceUrl === 'string' &&
          typeof item.savedAtMs === 'number'
      )
      .slice(0, MAX_HISTORY_ITEMS);
  } catch {
    return [];
  }
}

export function saveDownloadHistory(items: DownloadHistoryItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      HISTORY_STORAGE_KEY,
      JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS))
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function addDownloadHistoryEntry(
  existing: DownloadHistoryItem[],
  entry: DownloadHistoryItem
): DownloadHistoryItem[] {
  const next = [entry, ...existing.filter((item) => item.id !== entry.id)].slice(
    0,
    MAX_HISTORY_ITEMS
  );
  saveDownloadHistory(next);
  return next;
}

export function removeDownloadHistoryEntry(
  existing: DownloadHistoryItem[],
  id: string
): DownloadHistoryItem[] {
  const next = existing.filter((item) => item.id !== id);
  saveDownloadHistory(next);
  return next;
}

export function clearDownloadHistoryEntries(): DownloadHistoryItem[] {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(HISTORY_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
  return [];
}
