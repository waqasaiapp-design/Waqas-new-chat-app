import {
  ALLOWED_FACEBOOK_HOSTS,
  ALLOWED_TIKTOK_HOSTS,
  buildFacebookEmbedUrl,
  buildTikTokEmbedUrl,
  isHostMatch,
  normalizeFacebookCanonicalHost,
  parseUniversalMediaUrl,
  type ParsedUniversalMediaLink,
  type UniversalMediaKind,
  type UniversalPlatform,
} from '../src/lib/universalMediaLink';

export type EmbedAvailabilityStatus = 'ok' | 'unverified' | 'unavailable';

export interface ResolvedUniversalEmbed {
  ok: true;
  platform: UniversalPlatform;
  kind: UniversalMediaKind;
  aspectRatio: '16:9' | '9:16';
  originalUrl: string;
  canonicalUrl: string;
  embedUrl?: string;
  mediaId?: string;
  title?: string;
  authorName?: string;
  thumbnailUrl?: string;
  embedStatus: EmbedAvailabilityStatus;
  statusMessage?: string;
}

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_REDIRECT_HOPS = 6;
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const FB_BOT_UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';

function extractCanonicalUrlFromHtml(
  html: string,
  baseUrl: string,
  allowedHosts: readonly string[]
): string | null {
  const candidates: string[] = [];

  const ogMatch =
    html.match(/<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/i);
  if (ogMatch?.[1]) candidates.push(ogMatch[1]);

  const canonMatch =
    html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) ||
    html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
  if (canonMatch?.[1]) candidates.push(canonMatch[1]);

  const refreshMatch = html.match(/http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'; >]+)/i);
  if (refreshMatch?.[1] && !refreshMatch[1].includes('_fb_noscript=1')) {
    candidates.push(refreshMatch[1]);
  }

  // Extract JSON-escaped canonical / permalink / reel / video URLs safely
  const jsonMatches = html.matchAll(
    /"(?:canonical_url|permalink_url|redirect_uri|url)"\s*:\s*"(https:\\\/\\\/[^"]+|https:\/\/[^"]+)"/gi
  );
  let count = 0;
  for (const m of jsonMatches) {
    if (count > 25) break;
    count += 1;
    const unescaped = m[1].replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/\\u0025/gi, '%');
    candidates.push(unescaped);
  }

  for (const raw of candidates) {
    const decoded = raw.replace(/&amp;/g, '&').trim();
    try {
      const candidateUrl = new URL(decoded, baseUrl);
      if (candidateUrl.protocol !== 'https:' || !isHostMatch(candidateUrl.hostname, allowedHosts)) {
        continue;
      }
      const parsed = parseUniversalMediaUrl(candidateUrl.toString());
      if (parsed.ok && !parsed.needsRedirectResolution && parsed.mediaId) {
        return parsed.canonicalUrl;
      }
    } catch {
      // Ignore malformed candidate
    }
  }
  return null;
}

function safeHttpsThumb(candidate: unknown): string | undefined {
  if (typeof candidate !== 'string') return undefined;
  try {
    const parsed = new URL(candidate.trim());
    return parsed.protocol === 'https:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Follows HTTP redirects manually while strictly ensuring every hop remains
 * on HTTPS and inside the allowlisted platform domains (prevents SSRF).
 * Stops early if a redirect target already yields a canonical video/Reel ID.
 */
async function resolveAllowlistedRedirect(
  startUrl: string,
  allowedHosts: readonly string[],
  fetchImpl: typeof fetch,
  userAgent: string = DESKTOP_UA
): Promise<{ finalUrl: string | null; hitLoginWall: boolean }> {
  let currentUrl = startUrl;
  let hitLoginWall = false;
  let cookieHeader = '';

  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      return { finalUrl: null, hitLoginWall };
    }
    if (parsed.protocol !== 'https:' || !isHostMatch(parsed.hostname, allowedHosts)) {
      return { finalUrl: null, hitLoginWall };
    }

    // Stop early if we hit a login/checkpoint redirect — record login wall honestly
    if (/^\/(?:login|checkpoint|recover|reg|cookie)/i.test(parsed.pathname)) {
      hitLoginWall = true;
      const nextParam = parsed.searchParams.get('next');
      if (nextParam) {
        try {
          const decoded = new URL(nextParam, currentUrl);
          if (decoded.protocol === 'https:' && isHostMatch(decoded.hostname, allowedHosts)) {
            return { finalUrl: decoded.toString(), hitLoginWall: true };
          }
        } catch {
          // Ignore malformed next param
        }
      }
      return { finalUrl: null, hitLoginWall: true };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = {
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1',
      };
      if (cookieHeader) {
        headers.Cookie = cookieHeader;
      }

      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers,
        signal: controller.signal,
      });

      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const pair = setCookie.split(';')[0]?.trim();
        if (pair && !cookieHeader.includes(pair)) {
          cookieHeader = cookieHeader ? `${cookieHeader}; ${pair}` : pair;
        }
      }

      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        const nextUrl = new URL(location, currentUrl);
        if (nextUrl.protocol !== 'https:' || !isHostMatch(nextUrl.hostname, allowedHosts)) {
          return { finalUrl: null, hitLoginWall };
        }
        // If redirected straight to a canonical parseable URL with a mediaId, stop immediately
        const checkParsed = parseUniversalMediaUrl(nextUrl.toString());
        if (checkParsed.ok && !checkParsed.needsRedirectResolution && checkParsed.mediaId) {
          return { finalUrl: checkParsed.canonicalUrl, hitLoginWall: false };
        }
        currentUrl = nextUrl.toString();
        continue;
      }

      // Some Facebook share/v/ and share/r/ links return HTTP 200 HTML containing og:url or canonical URL
      if (res.status >= 200 && res.status < 300) {
        const html = await res.text();
        const extracted = extractCanonicalUrlFromHtml(html, currentUrl, allowedHosts);
        if (extracted) {
          return { finalUrl: extracted, hitLoginWall: false };
        }
      }

      return { finalUrl: currentUrl, hitLoginWall };
    } catch {
      return { finalUrl: null, hitLoginWall };
    } finally {
      clearTimeout(timer);
    }
  }
  return { finalUrl: currentUrl, hitLoginWall };
}

async function fetchWithTimeout(
  url: string,
  fetchImpl: typeof fetch,
  userAgent: string = DESKTOP_UA,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': userAgent,
        Accept: 'application/json, text/html;q=0.9, */*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function checkYouTubeEmbed(
  parsed: ParsedUniversalMediaLink,
  fetchImpl: typeof fetch
): Promise<ResolvedUniversalEmbed> {
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
    parsed.canonicalUrl
  )}&format=json`;

  try {
    const res = await fetchWithTimeout(oembedUrl, fetchImpl, DESKTOP_UA);
    if (res.status === 401 || res.status === 403) {
      return {
        ok: true,
        platform: 'youtube',
        kind: parsed.kind,
        aspectRatio: parsed.aspectRatio,
        originalUrl: parsed.originalUrl,
        canonicalUrl: parsed.canonicalUrl,
        mediaId: parsed.mediaId,
        embedStatus: 'unavailable',
        statusMessage:
          'Embedding is disabled by the uploader or this YouTube video is private/restricted.',
      };
    }
    if (res.status === 404) {
      return {
        ok: true,
        platform: 'youtube',
        kind: parsed.kind,
        aspectRatio: parsed.aspectRatio,
        originalUrl: parsed.originalUrl,
        canonicalUrl: parsed.canonicalUrl,
        mediaId: parsed.mediaId,
        embedStatus: 'unavailable',
        statusMessage: 'This YouTube video could not be found (it may be private or deleted).',
      };
    }
    if (!res.ok) {
      return {
        ok: true,
        platform: 'youtube',
        kind: parsed.kind,
        aspectRatio: parsed.aspectRatio,
        originalUrl: parsed.originalUrl,
        canonicalUrl: parsed.canonicalUrl,
        mediaId: parsed.mediaId,
        embedUrl: parsed.embedUrl,
        embedStatus: 'unverified',
        statusMessage:
          'YouTube availability check returned an unexpected status. Try playing below or open on YouTube.',
      };
    }

    const data = (await res.json()) as {
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    };

    return {
      ok: true,
      platform: 'youtube',
      kind: parsed.kind,
      aspectRatio: parsed.aspectRatio,
      originalUrl: parsed.originalUrl,
      canonicalUrl: parsed.canonicalUrl,
      mediaId: parsed.mediaId,
      embedUrl: parsed.embedUrl,
      title: typeof data.title === 'string' ? data.title.trim().slice(0, 180) : undefined,
      authorName:
        typeof data.author_name === 'string' ? data.author_name.trim().slice(0, 120) : undefined,
      thumbnailUrl: safeHttpsThumb(data.thumbnail_url),
      embedStatus: 'ok',
    };
  } catch {
    return {
      ok: true,
      platform: 'youtube',
      kind: parsed.kind,
      aspectRatio: parsed.aspectRatio,
      originalUrl: parsed.originalUrl,
      canonicalUrl: parsed.canonicalUrl,
      mediaId: parsed.mediaId,
      embedUrl: parsed.embedUrl,
      embedStatus: 'unverified',
      statusMessage: 'Could not verify YouTube status right now; loading official embed player.',
    };
  }
}

async function checkTikTokEmbed(
  initialParsed: ParsedUniversalMediaLink,
  fetchImpl: typeof fetch
): Promise<ResolvedUniversalEmbed> {
  let active = initialParsed;

  if (active.needsRedirectResolution) {
    const { finalUrl } = await resolveAllowlistedRedirect(
      active.canonicalUrl,
      ALLOWED_TIKTOK_HOSTS,
      fetchImpl,
      MOBILE_UA
    );
    if (finalUrl) {
      const reparsed = parseUniversalMediaUrl(finalUrl);
      if (reparsed.ok && reparsed.platform === 'tiktok' && reparsed.mediaId) {
        active = {
          ...reparsed,
          originalUrl: initialParsed.originalUrl,
        };
      }
    }
  }

  if (!active.mediaId) {
    return {
      ok: true,
      platform: 'tiktok',
      kind: 'video',
      aspectRatio: '9:16',
      originalUrl: initialParsed.originalUrl,
      canonicalUrl: active.canonicalUrl,
      embedStatus: 'unavailable',
      statusMessage:
        'Could not resolve this short TikTok link to a video ID. Paste the full TikTok video URL (tiktok.com/@user/video/...) or tap Open Original Video.',
    };
  }

  const embedUrl = buildTikTokEmbedUrl(active.mediaId);
  const oembedUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(active.canonicalUrl)}`;

  try {
    const res = await fetchWithTimeout(oembedUrl, fetchImpl, DESKTOP_UA);
    if (res.status === 400 || res.status === 404) {
      return {
        ok: true,
        platform: 'tiktok',
        kind: 'video',
        aspectRatio: '9:16',
        originalUrl: initialParsed.originalUrl,
        canonicalUrl: active.canonicalUrl,
        mediaId: active.mediaId,
        embedStatus: 'unavailable',
        statusMessage: 'This TikTok video appears private, deleted, or cannot be embedded.',
      };
    }

    if (res.ok) {
      const data = (await res.json()) as {
        title?: string;
        author_name?: string;
        thumbnail_url?: string;
      };
      const hasRichMeta = Boolean(data.title || data.author_name);
      return {
        ok: true,
        platform: 'tiktok',
        kind: 'video',
        aspectRatio: '9:16',
        originalUrl: initialParsed.originalUrl,
        canonicalUrl: active.canonicalUrl,
        mediaId: active.mediaId,
        embedUrl,
        title: typeof data.title === 'string' && data.title.trim() ? data.title.trim().slice(0, 180) : undefined,
        authorName:
          typeof data.author_name === 'string' && data.author_name.trim()
            ? data.author_name.trim().slice(0, 120)
            : undefined,
        thumbnailUrl: safeHttpsThumb(data.thumbnail_url),
        embedStatus: hasRichMeta ? 'ok' : 'unverified',
        statusMessage: hasRichMeta
          ? undefined
          : 'Loaded official TikTok player. If the video is private or restricted, use Open Original Video.',
      };
    }
  } catch {
    // Fall back to unverified official player
  }

  return {
    ok: true,
    platform: 'tiktok',
    kind: 'video',
    aspectRatio: '9:16',
    originalUrl: initialParsed.originalUrl,
    canonicalUrl: active.canonicalUrl,
    mediaId: active.mediaId,
    embedUrl,
    embedStatus: 'unverified',
    statusMessage:
      'Loaded official TikTok player. If it fails to load, use Open Original Video below.',
  };
}

async function inspectFacebookPluginAvailability(
  active: ParsedUniversalMediaLink,
  originalUrl: string,
  embedUrl: string,
  fetchImpl: typeof fetch,
  isShareFallback: boolean
): Promise<ResolvedUniversalEmbed> {
  // Check official Facebook video plugin availability markers only (no stream extraction!).
  try {
    const res = await fetchWithTimeout(embedUrl, fetchImpl, DESKTOP_UA);
    if (res.status === 404 || res.status === 403) {
      return {
        ok: true,
        platform: 'facebook',
        kind: active.kind,
        aspectRatio: active.aspectRatio,
        originalUrl,
        canonicalUrl: active.canonicalUrl,
        mediaId: active.mediaId,
        embedStatus: 'unavailable',
        statusMessage:
          'This Facebook video or Reel is private, deleted, or requires permission to view.',
      };
    }

    if (res.ok) {
      const rawHtml = await res.text();
      // Normalize HTML-encoded & curly apostrophes so messages like "can&#039;t be embedded" match reliably
      const html = rawHtml
        .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
        .replace(/\u2019|\u2018/g, "'")
        .replace(/&quot;/gi, '"');

      const hasPlayableManifest =
        /dash_manifest|playable_url|browser_native_sd_url|browser_native_hd_url/i.test(html);
      const hasOwnershipRestriction =
        /contain(?:s)?\s+content\s+owned\s+by\s+someone\s+else|owned\s+by\s+someone\s+else/i.test(
          html
        );
      const hasExplicitUnavailable =
        /may no longer exist|do not have permission to view|permission to view this content/i.test(
          html
        );
      const hasEmbedDisabled =
        hasOwnershipRestriction ||
        /embedding\s+(?:has been |is )?disabled|can(?:'t|not)\s+be\s+embedded|only\s+be\s+viewed\s+on\s+facebook/i.test(
          html
        );

      if (hasOwnershipRestriction && !hasPlayableManifest) {
        return {
          ok: true,
          platform: 'facebook',
          kind: active.kind,
          aspectRatio: active.aspectRatio,
          originalUrl,
          canonicalUrl: active.canonicalUrl,
          mediaId: active.mediaId,
          embedStatus: 'unavailable',
          statusMessage:
            "Facebook blocked embedding because this video/Reel may contain content owned by someone else (e.g. copyrighted music or media). Tap Open Original Video to watch it directly on Facebook.",
        };
      }

      if (hasEmbedDisabled && !hasPlayableManifest) {
        return {
          ok: true,
          platform: 'facebook',
          kind: active.kind,
          aspectRatio: active.aspectRatio,
          originalUrl,
          canonicalUrl: active.canonicalUrl,
          mediaId: active.mediaId,
          embedStatus: 'unavailable',
          statusMessage:
            'The creator or Facebook disabled embedding for this video/Reel. Tap Open Original Video to watch it on Facebook.',
        };
      }

      if (hasExplicitUnavailable && !hasPlayableManifest) {
        return {
          ok: true,
          platform: 'facebook',
          kind: active.kind,
          aspectRatio: active.aspectRatio,
          originalUrl,
          canonicalUrl: active.canonicalUrl,
          mediaId: active.mediaId,
          embedStatus: 'unavailable',
          statusMessage:
            'Facebook says this video or Reel is unavailable, private, deleted, or requires login permission. Tap Open Original Video to check on Facebook.',
        };
      }

      if (isShareFallback) {
        return {
          ok: true,
          platform: 'facebook',
          kind: active.kind,
          aspectRatio: active.aspectRatio,
          originalUrl,
          canonicalUrl: active.canonicalUrl,
          embedUrl,
          embedStatus: hasPlayableManifest ? 'ok' : 'unverified',
          statusMessage: hasPlayableManifest
            ? undefined
            : 'Loaded official Facebook embed directly for this share link. If it stays blank or asks for login, paste the full video/Reel URL or tap Open Original Video.',
        };
      }

      return {
        ok: true,
        platform: 'facebook',
        kind: active.kind,
        aspectRatio: active.aspectRatio,
        originalUrl,
        canonicalUrl: active.canonicalUrl,
        mediaId: active.mediaId,
        embedUrl,
        embedStatus: hasPlayableManifest ? 'ok' : 'unverified',
        statusMessage: hasPlayableManifest
          ? undefined
          : 'Loaded official Facebook player. If Facebook asks you to log in or restricts this Reel, tap Open Original Video.',
      };
    }
  } catch {
    // Fall back to unverified official plugin
  }

  return {
    ok: true,
    platform: 'facebook',
    kind: active.kind,
    aspectRatio: active.aspectRatio,
    originalUrl,
    canonicalUrl: active.canonicalUrl,
    mediaId: active.mediaId,
    embedUrl,
    embedStatus: 'unverified',
    statusMessage: isShareFallback
      ? 'Loaded official Facebook embed directly for this share link. If it stays blank or asks for login, paste the full video/Reel URL or tap Open Original Video.'
      : 'Loaded official Facebook player. If it fails to play, use Open Original Video below.',
  };
}

async function checkFacebookEmbed(
  initialParsed: ParsedUniversalMediaLink,
  fetchImpl: typeof fetch
): Promise<ResolvedUniversalEmbed> {
  let active = initialParsed;
  let hitLoginWall = false;

  if (active.needsRedirectResolution) {
    // First attempt: desktop Chrome headers + HTML canonical extraction
    let resolved = await resolveAllowlistedRedirect(
      active.canonicalUrl,
      ALLOWED_FACEBOOK_HOSTS,
      fetchImpl,
      DESKTOP_UA
    );
    hitLoginWall = resolved.hitLoginWall;

    const tryApplyResolved = (urlStr: string | null): boolean => {
      if (!urlStr) return false;
      try {
        const normalizedObj = normalizeFacebookCanonicalHost(new URL(urlStr));
        const reparsed = parseUniversalMediaUrl(normalizedObj.toString());
        if (reparsed.ok && reparsed.platform === 'facebook' && !reparsed.needsRedirectResolution) {
          active = {
            ...reparsed,
            originalUrl: initialParsed.originalUrl,
          };
          return true;
        }
      } catch {
        // Ignore invalid URL
      }
      return false;
    };

    if (!tryApplyResolved(resolved.finalUrl) && !hitLoginWall) {
      // Second attempt: Meta crawler UA often receives clean canonical redirects on share links
      resolved = await resolveAllowlistedRedirect(
        active.canonicalUrl,
        ALLOWED_FACEBOOK_HOSTS,
        fetchImpl,
        FB_BOT_UA
      );
      hitLoginWall = resolved.hitLoginWall || hitLoginWall;
      tryApplyResolved(resolved.finalUrl);
    }
  }

  // If a shortened Facebook share link (/share/r/, /share/v/, fb.watch) still could not be
  // resolved from the server datacenter IP, check Facebook's official plugins/video.php response
  // before embedding so explicit copyright/privacy refusals show a clean Open Original card.
  if (active.needsRedirectResolution && !active.mediaId) {
    if (hitLoginWall) {
      return {
        ok: true,
        platform: 'facebook',
        kind: active.kind,
        aspectRatio: active.aspectRatio,
        originalUrl: initialParsed.originalUrl,
        canonicalUrl: active.canonicalUrl,
        embedStatus: 'unavailable',
        statusMessage:
          'Facebook requires login to open this share link. Paste the full public Reel/video URL (facebook.com/reel/... or facebook.com/watch/?v=...) or tap Open Original Video.',
      };
    }

    const fallbackEmbedUrl = buildFacebookEmbedUrl(active.canonicalUrl, active.kind);
    return inspectFacebookPluginAvailability(
      active,
      initialParsed.originalUrl,
      fallbackEmbedUrl,
      fetchImpl,
      true
    );
  }

  const embedUrl = buildFacebookEmbedUrl(active.canonicalUrl, active.kind);
  return inspectFacebookPluginAvailability(
    active,
    initialParsed.originalUrl,
    embedUrl,
    fetchImpl,
    false
  );
}

export async function resolveUniversalMediaEmbed(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<ResolvedUniversalEmbed | { ok: false; code: string; message: string }> {
  const parsed = parseUniversalMediaUrl(rawUrl);
  if (!parsed.ok) {
    return {
      ok: false,
      code: 'unsupported_url',
      message: parsed.reason,
    };
  }

  if (parsed.platform === 'youtube') {
    return checkYouTubeEmbed(parsed, fetchImpl);
  }
  if (parsed.platform === 'tiktok') {
    return checkTikTokEmbed(parsed, fetchImpl);
  }
  return checkFacebookEmbed(parsed, fetchImpl);
}
