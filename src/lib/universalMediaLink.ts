export type UniversalPlatform = 'youtube' | 'tiktok' | 'facebook';

export type UniversalMediaKind = 'video' | 'short' | 'reel';

export interface ParsedUniversalMediaLink {
  ok: true;
  platform: UniversalPlatform;
  kind: UniversalMediaKind;
  aspectRatio: '16:9' | '9:16';
  originalUrl: string;
  canonicalUrl: string;
  mediaId?: string;
  embedUrl?: string;
  needsRedirectResolution: boolean;
}

export interface InvalidUniversalMediaLink {
  ok: false;
  reason: string;
}

export type UniversalMediaParseResult = ParsedUniversalMediaLink | InvalidUniversalMediaLink;

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const TIKTOK_ID_RE = /^\d{6,25}$/;
const NUMERIC_ID_RE = /^\d{5,25}$/;

export const ALLOWED_YOUTUBE_HOSTS = ['youtube.com', 'youtu.be', 'youtube-nocookie.com'] as const;
export const ALLOWED_TIKTOK_HOSTS = ['tiktok.com'] as const;
export const ALLOWED_FACEBOOK_HOSTS = ['facebook.com', 'fb.watch', 'fb.com'] as const;

const TRACKING_PARAMS = [
  'fbclid',
  'mibextid',
  'sfnsn',
  'wtsid',
  'rdid',
  'ref',
  'refsrc',
  's',
  'share_url',
  'from',
  'notif_id',
  'notif_t',
  'is_from_webapp',
  'sender_device',
  'sender_web_id',
  '_r',
  '_t',
  'checksum',
  'sec_uid',
  'tt_from',
  'u_code',
  'feature',
  'si',
] as const;

export function normalizeInputUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  if (
    /^(www\.|m\.|web\.|touch\.|mbasic\.|l\.|vm\.|vt\.|fb\.|youtu\.be|youtube\.com|tiktok\.com|facebook\.com|fb\.watch|fb\.com)/i.test(
      trimmed
    )
  ) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function isHostMatch(hostname: string, domains: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

export function stripTrackingParams(urlObj: URL): URL {
  const clean = new URL(urlObj.toString());
  for (const param of TRACKING_PARAMS) {
    clean.searchParams.delete(param);
  }
  return clean;
}

export function normalizeFacebookCanonicalHost(urlObj: URL): URL {
  const clean = stripTrackingParams(urlObj);
  clean.protocol = 'https:';
  const host = clean.hostname.toLowerCase();
  if (
    host === 'm.facebook.com' ||
    host === 'web.facebook.com' ||
    host === 'touch.facebook.com' ||
    host === 'mbasic.facebook.com' ||
    host === 'mobile.facebook.com' ||
    host === 'facebook.com'
  ) {
    clean.hostname = 'www.facebook.com';
  }
  return clean;
}

export function buildYouTubeEmbedUrl(videoId: string): string {
  return `https://www.youtube.com/embed/${encodeURIComponent(videoId)}?rel=0&playsinline=1&modestbranding=1`;
}

export function buildTikTokEmbedUrl(videoId: string): string {
  return `https://www.tiktok.com/player/v1/${encodeURIComponent(videoId)}?autoplay=0&controls=1&progress_bar=1&description=1&music_info=1`;
}

export function buildFacebookEmbedUrl(canonicalUrl: string, kind: UniversalMediaKind = 'video'): string {
  const base = `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(
    canonicalUrl
  )}&show_text=false&t=0`;
  return kind === 'reel' ? `${base}&width=360` : base;
}

function unwrapFacebookRedirect(urlObj: URL): URL | null {
  const host = urlObj.hostname.toLowerCase();
  if (host === 'l.facebook.com' || host === 'lm.facebook.com') {
    const inner = urlObj.searchParams.get('u');
    if (inner) {
      try {
        const parsed = new URL(inner);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          parsed.protocol = 'https:';
          return parsed;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Pure parser and auto-detector for official YouTube (video & Shorts),
 * TikTok (video & short share links), and Facebook (public video, Reel, mobile & share links).
 */
export function parseUniversalMediaUrl(rawUrl: string): UniversalMediaParseResult {
  const normalized = normalizeInputUrl(rawUrl);
  if (!normalized) {
    return { ok: false, reason: 'Please paste a YouTube, TikTok, or Facebook link.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return {
      ok: false,
      reason: 'Invalid URL format. Please paste a valid YouTube, TikTok, or Facebook link.',
    };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'Only HTTPS/HTTP web links are supported.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Links with embedded credentials are not permitted.' };
  }

  // Unwrap l.facebook.com/l.php?u=... links before detecting platform
  const unwrapped = unwrapFacebookRedirect(parsed);
  if (unwrapped) {
    parsed = unwrapped;
  }

  parsed.protocol = 'https:';
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;

  // 1. YouTube (regular video + Shorts + live + embed + youtu.be)
  if (isHostMatch(host, ALLOWED_YOUTUBE_HOSTS)) {
    let videoId = '';
    let kind: UniversalMediaKind = 'video';

    if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
      videoId = path.split('/').filter(Boolean)[0] || '';
    } else if (path.startsWith('/shorts/')) {
      videoId = path.split('/')[2] || '';
      kind = 'short';
    } else if (path.startsWith('/embed/')) {
      videoId = path.split('/')[2] || '';
    } else if (path.startsWith('/live/')) {
      videoId = path.split('/')[2] || '';
    } else if (path === '/watch' || path.startsWith('/watch/')) {
      videoId = parsed.searchParams.get('v') || '';
    }

    if (!YOUTUBE_ID_RE.test(videoId)) {
      return {
        ok: false,
        reason: 'Could not find a valid YouTube video or Shorts ID in this link.',
      };
    }

    const canonicalUrl =
      kind === 'short'
        ? `https://www.youtube.com/shorts/${videoId}`
        : `https://www.youtube.com/watch?v=${videoId}`;

    return {
      ok: true,
      platform: 'youtube',
      kind,
      aspectRatio: kind === 'short' ? '9:16' : '16:9',
      originalUrl: parsed.toString(),
      canonicalUrl,
      mediaId: videoId,
      embedUrl: buildYouTubeEmbedUrl(videoId),
      needsRedirectResolution: false,
    };
  }

  // 2. TikTok (standard video URL + short share URLs vm.tiktok.com / vt.tiktok.com / /t/)
  if (isHostMatch(host, ALLOWED_TIKTOK_HOSTS)) {
    if (/\/photo\/\d+/i.test(path)) {
      return {
        ok: false,
        reason:
          'TikTok photo slideshows are not supported by the official TikTok video embed player. Open it directly on TikTok.',
      };
    }

    const stdMatch = path.match(/\/(?:video|embed\/v2|player\/v1)\/(\d{6,25})/i);
    const mobileMatch = path.match(/^\/v\/(\d{6,25})/i);
    const id = stdMatch?.[1] || mobileMatch?.[1] || '';

    if (id && TIKTOK_ID_RE.test(id)) {
      const userMatch = path.match(/^\/(@[A-Za-z0-9._-]+)\/video\//);
      const canonicalUrl = userMatch
        ? `https://www.tiktok.com/${userMatch[1]}/video/${id}`
        : `https://www.tiktok.com/video/${id}`;

      return {
        ok: true,
        platform: 'tiktok',
        kind: 'video',
        aspectRatio: '9:16',
        originalUrl: parsed.toString(),
        canonicalUrl,
        mediaId: id,
        embedUrl: buildTikTokEmbedUrl(id),
        needsRedirectResolution: false,
      };
    }

    const isShortLink =
      host === 'vm.tiktok.com' ||
      host === 'vt.tiktok.com' ||
      /^\/t\/[A-Za-z0-9_-]+/i.test(path) ||
      (/^\/[A-Za-z0-9_-]{6,20}\/?$/.test(path) && (host === 'vm.tiktok.com' || host === 'vt.tiktok.com'));

    if (isShortLink) {
      return {
        ok: true,
        platform: 'tiktok',
        kind: 'video',
        aspectRatio: '9:16',
        originalUrl: stripTrackingParams(parsed).toString(),
        canonicalUrl: stripTrackingParams(parsed).toString(),
        needsRedirectResolution: true,
      };
    }

    return {
      ok: false,
      reason:
        'Unsupported TikTok link format. Paste a TikTok video link (e.g. tiktok.com/@user/video/... or vm.tiktok.com/...).',
    };
  }

  // 3. Facebook (public videos, Reels, watch, fb.watch, mobile & /share/ links)
  if (isHostMatch(host, ALLOWED_FACEBOOK_HOSTS)) {
    const cleanFb = normalizeFacebookCanonicalHost(parsed);
    const fbHost = cleanFb.hostname.toLowerCase();
    const fbPath = cleanFb.pathname;

    // Shortened fb.watch links
    if (fbHost === 'fb.watch' || fbHost.endsWith('.fb.watch')) {
      if (fbPath.split('/').filter(Boolean).length === 0) {
        return { ok: false, reason: 'Invalid fb.watch link format.' };
      }
      const cleanStr = cleanFb.toString();
      return {
        ok: true,
        platform: 'facebook',
        kind: 'video',
        aspectRatio: '16:9',
        originalUrl: cleanStr,
        canonicalUrl: cleanStr,
        embedUrl: buildFacebookEmbedUrl(cleanStr, 'video'),
        needsRedirectResolution: true,
      };
    }

    // Mobile/Web Share links: /share/r/..., /share/v/..., or bare /share/...
    const shareReelMatch = fbPath.match(/^\/share\/r\/([A-Za-z0-9_-]+)/i);
    if (shareReelMatch) {
      const shareCanonical = `https://www.facebook.com/share/r/${shareReelMatch[1]}/`;
      return {
        ok: true,
        platform: 'facebook',
        kind: 'reel',
        aspectRatio: '9:16',
        originalUrl: parsed.toString(),
        canonicalUrl: shareCanonical,
        needsRedirectResolution: true,
      };
    }

    const shareVideoMatch = fbPath.match(/^\/share\/v\/([A-Za-z0-9_-]+)/i);
    if (shareVideoMatch) {
      const shareCanonical = `https://www.facebook.com/share/v/${shareVideoMatch[1]}/`;
      return {
        ok: true,
        platform: 'facebook',
        kind: 'video',
        aspectRatio: '16:9',
        originalUrl: parsed.toString(),
        canonicalUrl: shareCanonical,
        needsRedirectResolution: true,
      };
    }

    const shareGenericMatch = fbPath.match(/^\/share\/([A-Za-z0-9_-]+)\/?$/i);
    if (shareGenericMatch) {
      const shareCanonical = `https://www.facebook.com/share/${shareGenericMatch[1]}/`;
      return {
        ok: true,
        platform: 'facebook',
        kind: 'video',
        aspectRatio: '16:9',
        originalUrl: parsed.toString(),
        canonicalUrl: shareCanonical,
        needsRedirectResolution: true,
      };
    }

    // Standard & mobile Reel URLs: /reel/<id> or /<user>/reel/<id>
    const reelMatch = fbPath.match(/\/reel\/(\d{5,25})/i);
    if (reelMatch && NUMERIC_ID_RE.test(reelMatch[1])) {
      const canonicalUrl = `https://www.facebook.com/reel/${reelMatch[1]}/`;
      return {
        ok: true,
        platform: 'facebook',
        kind: 'reel',
        aspectRatio: '9:16',
        originalUrl: parsed.toString(),
        canonicalUrl,
        mediaId: reelMatch[1],
        embedUrl: buildFacebookEmbedUrl(canonicalUrl, 'reel'),
        needsRedirectResolution: false,
      };
    }

    // Standard / page / pcb / vb video URLs: /<page>/videos/.../<id>
    const videosPathMatch = fbPath.match(/\/videos\/(?:(?:pcb|vb)\.\d+\/)?(\d{5,25})/i);
    if (videosPathMatch && NUMERIC_ID_RE.test(videosPathMatch[1])) {
      const canonicalPath = fbPath.endsWith('/') ? fbPath : `${fbPath}/`;
      const canonicalUrl = `https://www.facebook.com${canonicalPath}`;
      return {
        ok: true,
        platform: 'facebook',
        kind: 'video',
        aspectRatio: '16:9',
        originalUrl: parsed.toString(),
        canonicalUrl,
        mediaId: videosPathMatch[1],
        embedUrl: buildFacebookEmbedUrl(canonicalUrl, 'video'),
        needsRedirectResolution: false,
      };
    }

    // /watch/?v=<id>, /watch/live/?v=<id>, /video.php?v=<id>
    const watchV = cleanFb.searchParams.get('v') || '';
    if (
      (fbPath === '/watch' ||
        fbPath === '/watch/' ||
        fbPath === '/watch/live' ||
        fbPath === '/watch/live/' ||
        fbPath === '/video.php') &&
      NUMERIC_ID_RE.test(watchV)
    ) {
      const canonicalUrl = `https://www.facebook.com/watch/?v=${watchV}`;
      return {
        ok: true,
        platform: 'facebook',
        kind: 'video',
        aspectRatio: '16:9',
        originalUrl: parsed.toString(),
        canonicalUrl,
        mediaId: watchV,
        embedUrl: buildFacebookEmbedUrl(canonicalUrl, 'video'),
        needsRedirectResolution: false,
      };
    }

    // /story.php or /permalink.php with story_fbid + id
    const storyFbid = cleanFb.searchParams.get('story_fbid') || '';
    const storyId = cleanFb.searchParams.get('id') || '';
    if (
      (fbPath === '/story.php' || fbPath === '/permalink.php') &&
      NUMERIC_ID_RE.test(storyFbid) &&
      NUMERIC_ID_RE.test(storyId)
    ) {
      const canonicalUrl = `https://www.facebook.com/watch/?v=${storyFbid}`;
      return {
        ok: true,
        platform: 'facebook',
        kind: 'video',
        aspectRatio: '16:9',
        originalUrl: parsed.toString(),
        canonicalUrl,
        mediaId: storyFbid,
        embedUrl: buildFacebookEmbedUrl(canonicalUrl, 'video'),
        needsRedirectResolution: false,
      };
    }

    return {
      ok: false,
      reason:
        'Unsupported Facebook link format. Paste a public Facebook video or Reel link (watch/?v=..., /videos/..., /reel/..., /share/r/..., /share/v/..., or fb.watch/...).',
    };
  }

  return {
    ok: false,
    reason:
      'Unsupported platform. Only YouTube (video/Shorts), TikTok, and Facebook (video/Reel) links are supported here.',
  };
}

export function formatPlatformLabel(platform: UniversalPlatform, kind: UniversalMediaKind): string {
  if (platform === 'youtube') return kind === 'short' ? 'YouTube Short' : 'YouTube Video';
  if (platform === 'tiktok') return 'TikTok Video';
  return kind === 'reel' ? 'Facebook Reel' : 'Facebook Video';
}
