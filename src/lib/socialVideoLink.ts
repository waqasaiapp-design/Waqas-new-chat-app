export type SocialVideoPlatform = 'tiktok' | 'facebook' | 'youtube' | 'direct';

export interface DetectedSocialVideoLink {
  url: string;
  platform: SocialVideoPlatform;
  label: string;
  isReel: boolean;
  host: string;
}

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
]);

const UNSUPPORTED_VIDEO_HOST_LABELS: Array<{ hosts: string[]; label: string }> = [
  { hosts: ['instagram.com', 'www.instagram.com'], label: 'Instagram' },
  { hosts: ['twitter.com', 'www.twitter.com', 'x.com', 'www.x.com'], label: 'X / Twitter' },
  { hosts: ['snapchat.com', 'www.snapchat.com'], label: 'Snapchat' },
];

const DIRECT_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|3gp)(\?.*)?$/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`]+/gi;

export function stripTrailingUrlPunctuation(raw: string): string {
  return raw.replace(/[),.;:!?\]}>]+$/g, '');
}

export function extractPublicUrls(text: string): string[] {
  if (!text || typeof text !== 'string') return [];
  const matches = text.match(URL_IN_TEXT_RE) || [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    const cleaned = stripTrailingUrlPunctuation(m.trim());
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export function isPrivateHostLiteral(hostname: string): boolean {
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
  // Block single-label hosts and integer/hex IP encodings (e.g., 2130706433, 0x7f000001)
  if (!h.includes('.') && !h.includes(':')) return true;
  if (/^0x[0-9a-f]+$/i.test(h) || /^\d+$/.test(h)) return true;
  return false;
}

export function validateSafePublicUrlFormat(rawUrl: string): URL | null {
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
  if (isPrivateHostLiteral(parsed.hostname)) return null;
  return parsed;
}

export function isTikTokHost(hostname: string): boolean {
  return TIKTOK_HOSTS.has(hostname.toLowerCase());
}

export function isFacebookHost(hostname: string): boolean {
  return FACEBOOK_HOSTS.has(hostname.toLowerCase());
}

export function isYouTubeHost(hostname: string): boolean {
  return YOUTUBE_HOSTS.has(hostname.toLowerCase());
}

function isLikelyYouTubeVideoUrl(parsed: URL): { matched: boolean; isShort: boolean } {
  const host = parsed.hostname.toLowerCase();
  const p = parsed.pathname;
  if (host === 'youtu.be') {
    return { matched: p.length > 1, isShort: false };
  }
  if (/^\/shorts\/[A-Za-z0-9_-]{6,}/i.test(p)) {
    return { matched: true, isShort: true };
  }
  if (p === '/watch' && parsed.searchParams.has('v')) {
    return { matched: true, isShort: false };
  }
  if (/^\/(embed|live)\/[A-Za-z0-9_-]{6,}/i.test(p)) {
    return { matched: true, isShort: false };
  }
  return { matched: false, isShort: false };
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export function extractYouTubeVideoId(textOrUrl: string): string | null {
  const urls = extractPublicUrls(textOrUrl);
  for (const raw of urls) {
    const parsed = validateSafePublicUrlFormat(raw);
    if (!parsed || !isYouTubeHost(parsed.hostname)) continue;
    const host = parsed.hostname.toLowerCase();
    let candidate = '';
    if (host === 'youtu.be') {
      candidate = parsed.pathname.split('/').filter(Boolean)[0] || '';
    } else if (/^\/(shorts|embed|live)\//i.test(parsed.pathname)) {
      candidate = parsed.pathname.split('/').filter(Boolean)[1] || '';
    } else if (parsed.pathname === '/watch') {
      candidate = parsed.searchParams.get('v') || '';
    }
    if (YOUTUBE_ID_RE.test(candidate)) return candidate;
  }
  return null;
}

export function getYouTubeEmbedUrl(videoId: string): string {
  if (!YOUTUBE_ID_RE.test(videoId)) return '';
  return `https://www.youtube.com/embed/${videoId}?rel=0&playsinline=1&modestbranding=1`;
}

export function getYouTubeThumbnailUrl(videoId: string): string {
  if (!YOUTUBE_ID_RE.test(videoId)) return '';
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

export function isDirectVideoUrl(rawUrl: string): boolean {
  const parsed = validateSafePublicUrlFormat(rawUrl);
  if (!parsed) return false;
  return DIRECT_VIDEO_EXT_RE.test(parsed.pathname);
}

function isLikelyTikTokVideoPath(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  const p = parsed.pathname;
  if (host === 'vm.tiktok.com' || host === 'vt.tiktok.com') {
    return p.length > 1;
  }
  return (
    /\/@[^/]+\/video\/\d+/i.test(p) ||
    /\/video\/\d+/i.test(p) ||
    /\/t\/[A-Za-z0-9_-]+/i.test(p) ||
    /\/v\/\d+/i.test(p)
  );
}

function isLikelyFacebookVideoUrl(parsed: URL): { matched: boolean; isReel: boolean } {
  const host = parsed.hostname.toLowerCase();
  const p = parsed.pathname.toLowerCase();
  if (host === 'fb.watch' || host === 'www.fb.watch') {
    return { matched: p.length > 1, isReel: false };
  }
  if (/\/reels?\/[a-z0-9_-]+/i.test(p)) {
    return { matched: true, isReel: true };
  }
  if (
    /\/videos?\//i.test(p) ||
    /\/share\/[vr]\//i.test(p) ||
    (p === '/watch' || p === '/watch/' ? parsed.searchParams.has('v') : false) ||
    (p.includes('story.php') && parsed.searchParams.has('story_fbid'))
  ) {
    return { matched: true, isReel: /\/share\/r\//i.test(p) };
  }
  return { matched: false, isReel: false };
}

export function detectSocialVideoLink(text: string): DetectedSocialVideoLink | null {
  const urls = extractPublicUrls(text);
  for (const raw of urls) {
    const parsed = validateSafePublicUrlFormat(raw);
    if (!parsed) continue;
    const host = parsed.hostname.toLowerCase();

    if (isTikTokHost(host) && isLikelyTikTokVideoPath(parsed)) {
      return {
        url: parsed.toString(),
        platform: 'tiktok',
        label: 'TikTok Video',
        isReel: false,
        host,
      };
    }

    if (isFacebookHost(host)) {
      const fb = isLikelyFacebookVideoUrl(parsed);
      if (fb.matched) {
        return {
          url: parsed.toString(),
          platform: 'facebook',
          label: fb.isReel ? 'Facebook Reel' : 'Facebook Video',
          isReel: fb.isReel,
          host,
        };
      }
    }

    if (isYouTubeHost(host)) {
      const yt = isLikelyYouTubeVideoUrl(parsed);
      if (yt.matched) {
        return {
          url: parsed.toString(),
          platform: 'youtube',
          label: yt.isShort ? 'YouTube Short' : 'YouTube Video',
          isReel: yt.isShort,
          host,
        };
      }
    }

    if (DIRECT_VIDEO_EXT_RE.test(parsed.pathname)) {
      return {
        url: parsed.toString(),
        platform: 'direct',
        label: 'Direct Video Link',
        isReel: false,
        host,
      };
    }
  }
  return null;
}

export function isUnsupportedVideoPlatformUrl(text: string): string | null {
  const urls = extractPublicUrls(text);
  for (const raw of urls) {
    const parsed = validateSafePublicUrlFormat(raw);
    if (!parsed) continue;
    const host = parsed.hostname.toLowerCase();
    for (const entry of UNSUPPORTED_VIDEO_HOST_LABELS) {
      if (entry.hosts.includes(host)) return entry.label;
    }
  }
  return null;
}

export function safeThumbnailUrl(rawUrl: string | undefined | null): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    if (isPrivateHostLiteral(parsed.hostname)) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

export function formatVideoBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function buildSocialVideoFilename(
  platform: SocialVideoPlatform,
  mime: string,
  title?: string
): string {
  const ext = mime.includes('webm')
    ? 'webm'
    : mime.includes('quicktime')
      ? 'mov'
      : mime.includes('3gpp')
        ? '3gp'
        : 'mp4';
  const cleanTitle = (title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const base = cleanTitle ? `${platform}-${cleanTitle}` : `${platform}-status-video`;
  return `${base}.${ext}`;
}
