import crypto from 'crypto';
import dns from 'dns';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net from 'net';
import path from 'path';
import {
  buildSocialVideoFilename,
  detectSocialVideoLink,
  isFacebookHost,
  isTikTokHost,
  isYouTubeHost,
  safeThumbnailUrl,
  SocialVideoPlatform,
  validateSafePublicUrlFormat,
} from '../src/lib/socialVideoLink';
import {
  safeUnlink,
  sniffMediaKindFromBuffer,
  TMP_UPLOADS_DIR,
} from './cloudinaryMedia';

export const MAX_SOCIAL_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB hard cap
const MAX_HTML_BYTES = 4 * 1024 * 1024; // 4 MB cap for metadata pages (YouTube/Facebook SSR)
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 25_000;
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const DESKTOP_BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export type SocialVideoErrorCode =
  | 'invalid_url'
  | 'unsupported_url'
  | 'ssrf_blocked'
  | 'auth_required'
  | 'blocked_by_platform'
  | 'no_public_video'
  | 'invalid_media'
  | 'too_large'
  | 'timeout'
  | 'cancelled'
  | 'network_error';

export interface SocialVideoInspectResult {
  ok: boolean;
  platform?: SocialVideoPlatform;
  isReel?: boolean;
  title?: string;
  thumbnailUrl?: string;
  resolvable?: boolean;
  code?: SocialVideoErrorCode;
  message?: string;
}

export type SocialVideoDownloadResult =
  | {
      ok: true;
      platform: SocialVideoPlatform;
      isReel: boolean;
      title: string;
      thumbnailUrl: string;
      mimeType: string;
      filename: string;
      sizeBytes: number;
      tempFilePath: string;
    }
  | {
      ok: false;
      code: SocialVideoErrorCode;
      platform?: SocialVideoPlatform;
      isReel?: boolean;
      title?: string;
      thumbnailUrl?: string;
      message: string;
      httpStatus: number;
    };

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    val = (val << 8) | n;
  }
  return val >>> 0;
}

function inCidr(ipInt: number, base: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(base);
  if (baseInt === null) return true;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const version = net.isIP(ip);
  if (version === 4) {
    const n = ipv4ToInt(ip);
    if (n === null) return true;
    return (
      inCidr(n, '0.0.0.0', 8) ||
      inCidr(n, '10.0.0.0', 8) ||
      inCidr(n, '100.64.0.0', 10) ||
      inCidr(n, '127.0.0.0', 8) ||
      inCidr(n, '169.254.0.0', 16) ||
      inCidr(n, '172.16.0.0', 12) ||
      inCidr(n, '192.0.0.0', 24) ||
      inCidr(n, '192.0.2.0', 24) ||
      inCidr(n, '192.168.0.0', 16) ||
      inCidr(n, '198.18.0.0', 15) ||
      inCidr(n, '198.51.100.0', 24) ||
      inCidr(n, '203.0.113.0', 24) ||
      inCidr(n, '224.0.0.0', 4) ||
      inCidr(n, '240.0.0.0', 4)
    );
  }

  if (version === 6) {
    if (ip === '::' || ip === '::1') return true;
    // IPv4-mapped IPv6 dotted form: ::ffff:127.0.0.1
    const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
    if (mappedDotted) {
      return isPrivateOrReservedIp(mappedDotted[1]);
    }
    // IPv4-mapped IPv6 hex form: ::ffff:7f00:1
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrReservedIp(v4);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (ip.startsWith('64:ff9b:')) return true;
    // Unique local fc00::/7
    const firstHextet = parseInt(ip.split(':')[0] || '0', 16);
    if (Number.isNaN(firstHextet)) return true;
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    // Multicast ff00::/8
    if ((firstHextet & 0xff00) === 0xff00) return true;
    return false;
  }

  // Anything not a valid IP literal is treated as unsafe
  return true;
}

interface ResolvedTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

export async function assertPublicHostAndResolve(urlStr: string): Promise<ResolvedTarget> {
  const parsed = validateSafePublicUrlFormat(urlStr);
  if (!parsed) {
    const err = new Error('Only public http/https video URLs are allowed.');
    (err as Error & { code?: SocialVideoErrorCode }).code = 'ssrf_blocked';
    throw err;
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      const err = new Error('Private or internal network addresses are not allowed.');
      (err as Error & { code?: SocialVideoErrorCode }).code = 'ssrf_blocked';
      throw err;
    }
    return { url: parsed, address: host, family: net.isIP(host) === 6 ? 6 : 4 };
  }

  let records: dns.LookupAddress[];
  try {
    records = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    const err = new Error('Could not reach the video host. Check the link and try again.');
    (err as Error & { code?: SocialVideoErrorCode }).code = 'network_error';
    throw err;
  }

  if (!records || records.length === 0) {
    const err = new Error('Video host did not resolve to a public address.');
    (err as Error & { code?: SocialVideoErrorCode }).code = 'network_error';
    throw err;
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      const err = new Error('Private or internal network addresses are not allowed.');
      (err as Error & { code?: SocialVideoErrorCode }).code = 'ssrf_blocked';
      throw err;
    }
  }

  const picked = records.find((r) => r.family === 4) || records[0];
  return {
    url: parsed,
    address: picked.address,
    family: picked.family === 6 ? 6 : 4,
  };
}

interface RawHttpResponse {
  finalUrl: string;
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  response: http.IncomingMessage;
  cookieHeader: string;
}

export function isTikTokMediaHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'tiktok.com' ||
    h.endsWith('.tiktok.com') ||
    h === 'tiktokcdn.com' ||
    h.endsWith('.tiktokcdn.com') ||
    h.endsWith('.tiktokcdn-us.com') ||
    h.endsWith('.tiktokcdn-eu.com') ||
    h.endsWith('.tiktokv.com')
  );
}

export function isFacebookMediaHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'facebook.com' ||
    h.endsWith('.facebook.com') ||
    h === 'fbcdn.net' ||
    h.endsWith('.fbcdn.net') ||
    h === 'fb.watch' ||
    h.endsWith('.fb.watch')
  );
}

export function isYouTubeMediaHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'youtube.com' ||
    h.endsWith('.youtube.com') ||
    h === 'googlevideo.com' ||
    h.endsWith('.googlevideo.com')
  );
}

function mergeSetCookies(jar: Map<string, string>, setCookieHeader: string[] | string | undefined): void {
  if (!setCookieHeader) return;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    if (jar.size >= 20) break;
    const firstPart = raw.split(';')[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (!name || /[\r\n;]/.test(name) || /[\r\n;]/.test(val)) continue;
    jar.set(name, val);
  }
}

function serializeCookieJar(jar: Map<string, string>): string {
  if (jar.size === 0) return '';
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function makePinnedLookup(target: ResolvedTarget) {
  return (
    _hostname: string,
    opts: unknown,
    cb: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
  ) => {
    const wantAll = typeof opts === 'object' && opts !== null && Boolean((opts as { all?: boolean }).all);
    if (wantAll) {
      cb(null, [{ address: target.address, family: target.family }]);
    } else {
      cb(null, target.address, target.family);
    }
  };
}

function openSingleRequest(
  target: ResolvedTarget,
  acceptHeader: string,
  signal?: AbortSignal,
  extraHeaders?: Record<string, string>
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Conversion cancelled.');
      (err as Error & { code?: SocialVideoErrorCode }).code = 'cancelled';
      reject(err);
      return;
    }

    const isHttps = target.url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const req = lib.request(
      {
        protocol: target.url.protocol,
        hostname: target.url.hostname,
        port: target.url.port ? Number(target.url.port) : isHttps ? 443 : 80,
        path: `${target.url.pathname}${target.url.search}`,
        method: 'GET',
        timeout: REQUEST_TIMEOUT_MS,
        lookup: makePinnedLookup(target),
        servername: isHttps ? target.url.hostname : undefined,
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: acceptHeader,
          'Accept-Language': 'en-US,en;q=0.9',
          Connection: 'close',
          ...extraHeaders,
        },
      },
      (res) => {
        cleanupAbort();
        resolve(res);
      }
    );

    const onAbort = () => {
      req.destroy();
      const err = new Error('Conversion cancelled.');
      (err as Error & { code?: SocialVideoErrorCode }).code = 'cancelled';
      reject(err);
    };

    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      cleanupAbort();
      req.destroy();
      const err = new Error('The video server took too long to respond.');
      (err as Error & { code?: SocialVideoErrorCode }).code = 'timeout';
      reject(err);
    });

    req.on('error', (err) => {
      cleanupAbort();
      reject(err);
    });

    req.end();
  });
}

export async function safeFetchWithRedirects(
  initialUrl: string,
  opts: {
    accept?: string;
    signal?: AbortSignal;
    maxRedirects?: number;
    scopedCookieHeader?: string;
    referer?: string;
    userAgent?: string;
    requestHeaders?: Record<string, string>;
    isCookieHostAllowed?: (hostname: string) => boolean;
  } = {}
): Promise<RawHttpResponse> {
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  const accept = opts.accept || '*/*';
  let currentUrl = initialUrl;
  const cookieJar = new Map<string, string>();
  if (opts.scopedCookieHeader) {
    mergeSetCookies(cookieJar, opts.scopedCookieHeader.split(';'));
  }

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const target = await assertPublicHostAndResolve(currentUrl);
    const extraHeaders: Record<string, string> = {
      ...(opts.requestHeaders || {}),
      ...(opts.userAgent ? { 'User-Agent': opts.userAgent } : {}),
    };
    const allowCookiesForHost =
      target.url.protocol === 'https:' &&
      opts.isCookieHostAllowed &&
      opts.isCookieHostAllowed(target.url.hostname);
    if (allowCookiesForHost) {
      const cookieStr = serializeCookieJar(cookieJar);
      if (cookieStr) extraHeaders.Cookie = cookieStr;
      if (opts.referer) extraHeaders.Referer = opts.referer;
    }

    const res = await openSingleRequest(target, accept, opts.signal, extraHeaders);
    // Only record anonymous cookies returned by allowed HTTPS hosts for this request
    if (
      target.url.protocol === 'https:' &&
      (!opts.isCookieHostAllowed || opts.isCookieHostAllowed(target.url.hostname))
    ) {
      mergeSetCookies(cookieJar, res.headers['set-cookie']);
    }

    const status = res.statusCode || 0;
    const loc = res.headers.location;

    if ([301, 302, 303, 307, 308].includes(status) && typeof loc === 'string' && loc.trim()) {
      res.resume();
      if (hop === maxRedirects) {
        const err = new Error('Too many redirects while resolving the video link.');
        (err as Error & { code?: SocialVideoErrorCode }).code = 'network_error';
        throw err;
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(loc.trim(), target.url);
      } catch {
        const err = new Error('Invalid redirect address from video host.');
        (err as Error & { code?: SocialVideoErrorCode }).code = 'invalid_url';
        throw err;
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    return {
      finalUrl: target.url.toString(),
      statusCode: status,
      headers: res.headers,
      response: res,
      cookieHeader: serializeCookieJar(cookieJar),
    };
  }

  const err = new Error('Too many redirects while resolving the video link.');
  (err as Error & { code?: SocialVideoErrorCode }).code = 'network_error';
  throw err;
}

function readTextLimited(
  res: http.IncomingMessage,
  maxBytes: number,
  signal?: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (err: Error | null, text = '') => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(text);
    };

    const onAbort = () => {
      res.destroy();
      const err = new Error('Conversion cancelled.');
      (err as Error & { code?: SocialVideoErrorCode }).code = 'cancelled';
      finish(err);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    res.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total <= maxBytes) {
        chunks.push(chunk);
      } else {
        // Stop reading once metadata cap is hit (meta tags live in <head>)
        res.destroy();
        finish(null, Buffer.concat(chunks).toString('utf8'));
      }
    });
    res.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    res.on('error', () => {
      if (chunks.length > 0) finish(null, Buffer.concat(chunks).toString('utf8'));
      else finish(new Error('Failed to read page response.'));
    });
  });
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;|&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function extractMetaContent(html: string, attrNames: string[]): string {
  const metaTags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metaTags) {
    const propMatch = /\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const prop = (propMatch?.[1] || propMatch?.[2] || propMatch?.[3] || '').toLowerCase().trim();
    if (!attrNames.includes(prop)) continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const raw = (contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? '').trim();
    if (raw) return decodeHtmlEntities(raw);
  }
  return '';
}

export interface ExtractedOgMetadata {
  videoUrl: string;
  thumbnailUrl: string;
  title: string;
  looksLikeAuthWall: boolean;
}

export function extractOgVideoFromHtml(html: string, baseUrl: string): ExtractedOgMetadata {
  const title =
    extractMetaContent(html, ['og:title', 'twitter:title']) ||
    (/<title[^>]*>([^<]{1,200})<\/title>/i.exec(html)?.[1]
      ? decodeHtmlEntities(/<title[^>]*>([^<]{1,200})<\/title>/i.exec(html)![1]).trim()
      : '');

  const rawThumb = extractMetaContent(html, ['og:image:secure_url', 'og:image', 'twitter:image']);
  let thumbnailUrl = '';
  if (rawThumb) {
    try {
      thumbnailUrl = safeThumbnailUrl(new URL(rawThumb, baseUrl).toString());
    } catch {
      thumbnailUrl = '';
    }
  }

  const rawVideo = extractMetaContent(html, [
    'og:video:secure_url',
    'og:video:url',
    'og:video',
    'twitter:player:stream',
  ]);
  let videoUrl = '';
  if (rawVideo) {
    try {
      const candidate = new URL(rawVideo, baseUrl);
      if (candidate.protocol === 'https:' || candidate.protocol === 'http:') {
        // Skip HTML/embed wrapper URLs when looking for a direct playable video file
        const isLikelyEmbed = /\/embed\b|\.html?(\?|$)|\/player\b/i.test(candidate.pathname);
        if (!isLikelyEmbed) {
          videoUrl = candidate.toString();
        }
      }
    } catch {
      videoUrl = '';
    }
  }

  const lower = `${title}\n${html.slice(0, 12000)}`.toLowerCase();
  const looksLikeAuthWall =
    !videoUrl &&
    /(log in to facebook|login_form|checkpoint\/|you must log in|verify you are human|captcha|access denied|sign in to tiktok|log in to tiktok|please wait\.\.\.|enable javascript)/i.test(
      lower
    );

  return {
    videoUrl,
    thumbnailUrl,
    title: title.slice(0, 140),
    looksLikeAuthWall,
  };
}

export interface ExtractedTikTokData {
  videoUrl: string;
  thumbnailUrl: string;
  title: string;
  isPrivate: boolean;
}

function pickTikTokItemFromJson(item: unknown): ExtractedTikTokData | null {
  if (!item || typeof item !== 'object') return null;
  const obj = item as {
    desc?: unknown;
    privateItem?: unknown;
    secret?: unknown;
    video?: {
      playAddr?: unknown;
      downloadAddr?: unknown;
      cover?: unknown;
      originCover?: unknown;
      bitrateInfo?: Array<{ PlayAddr?: { UrlList?: unknown[] } }>;
    };
  };

  if (obj.privateItem === true || obj.secret === true) {
    return { videoUrl: '', thumbnailUrl: '', title: '', isPrivate: true };
  }

  const video = obj.video;
  if (!video || typeof video !== 'object') return null;

  const candidates: unknown[] = [
    video.playAddr,
    video.downloadAddr,
    ...(Array.isArray(video.bitrateInfo)
      ? video.bitrateInfo.flatMap((b) =>
          Array.isArray(b?.PlayAddr?.UrlList) ? b.PlayAddr!.UrlList : []
        )
      : []),
  ];

  let videoUrl = '';
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue;
    const valid = validateSafePublicUrlFormat(c.trim());
    if (valid && isTikTokMediaHost(valid.hostname)) {
      videoUrl = valid.toString();
      break;
    }
  }

  const rawThumb =
    typeof video.cover === 'string' && video.cover.trim()
      ? video.cover
      : typeof video.originCover === 'string'
        ? video.originCover
        : '';

  return {
    videoUrl,
    thumbnailUrl: safeThumbnailUrl(rawThumb),
    title: typeof obj.desc === 'string' ? obj.desc.trim().slice(0, 140) : '',
    isPrivate: false,
  };
}

export function extractTikTokUniversalData(html: string): ExtractedTikTokData | null {
  if (!html || typeof html !== 'string') return null;

  const universalMatch =
    /<script[^>]*id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i.exec(
      html
    );
  if (universalMatch?.[1]) {
    try {
      const parsed = JSON.parse(universalMatch[1]) as {
        __DEFAULT_SCOPE__?: Record<string, { itemInfo?: { itemStruct?: unknown } }>;
      };
      const scope = parsed?.__DEFAULT_SCOPE__;
      const item =
        scope?.['webapp.reflow.video.detail']?.itemInfo?.itemStruct ??
        scope?.['webapp.video-detail']?.itemInfo?.itemStruct;
      const extracted = pickTikTokItemFromJson(item);
      if (extracted) return extracted;
    } catch {
      // fall through to SIGI_STATE
    }
  }

  const sigiMatch = /<script[^>]*id=["']SIGI_STATE["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (sigiMatch?.[1]) {
    try {
      const parsed = JSON.parse(sigiMatch[1]) as { ItemModule?: Record<string, unknown> };
      const firstKey = parsed?.ItemModule ? Object.keys(parsed.ItemModule)[0] : '';
      if (firstKey) {
        const extracted = pickTikTokItemFromJson(parsed.ItemModule![firstKey]);
        if (extracted) return extracted;
      }
    } catch {
      // ignore malformed JSON
    }
  }

  return null;
}

export interface ExtractedFacebookVideo {
  videoUrl: string;
  thumbnailUrl: string;
  title: string;
}

export function extractFacebookPlayableVideo(html: string): ExtractedFacebookVideo | null {
  if (!html || typeof html !== 'string') return null;

  const jsonVideoKeys = [
    'browser_native_hd_url',
    'browser_native_sd_url',
    'playable_url_quality_hd',
    'playable_url',
    'hd_src',
    'sd_src',
  ];

  let videoUrl = '';
  for (const key of jsonVideoKeys) {
    const re = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`);
    const match = re.exec(html);
    if (!match?.[1]) continue;
    try {
      const decoded = JSON.parse(`"${match[1]}"`) as unknown;
      if (typeof decoded !== 'string') continue;
      const valid = validateSafePublicUrlFormat(decoded.trim());
      if (valid && isFacebookMediaHost(valid.hostname)) {
        videoUrl = valid.toString();
        break;
      }
    } catch {
      continue;
    }
  }

  const rawTitle = extractMetaContent(html, ['og:title', 'twitter:title']);
  const rawThumb = extractMetaContent(html, ['og:image:secure_url', 'og:image', 'twitter:image']);
  const thumbnailUrl = safeThumbnailUrl(rawThumb);

  if (!videoUrl && !rawTitle && !thumbnailUrl) return null;
  return {
    videoUrl,
    thumbnailUrl,
    title: rawTitle.slice(0, 140),
  };
}

export interface ExtractedYouTubeData {
  videoUrl: string;
  title: string;
  thumbnailUrl: string;
  status: string;
  reason: string;
}

export function extractYouTubePlayerData(html: string): ExtractedYouTubeData | null {
  if (!html || typeof html !== 'string') return null;
  const marker = 'var ytInitialPlayerResponse = ';
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const start = idx + marker.length;
  const end = html.indexOf(';</script>', start);
  if (end < 0) return null;
  const slice = html.slice(start, end);
  // Trim trailing variable assignments if present on same script tag
  let depth = 0;
  let inString = false;
  let escape = false;
  let jsonEnd = -1;
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        jsonEnd = i + 1;
        break;
      }
    }
  }
  if (jsonEnd <= 0) return null;

  try {
    const pr = JSON.parse(slice.slice(0, jsonEnd)) as {
      playabilityStatus?: { status?: unknown; reason?: unknown };
      videoDetails?: {
        title?: unknown;
        thumbnail?: { thumbnails?: Array<{ url?: unknown }> };
      };
      streamingData?: {
        formats?: Array<{ url?: unknown; mimeType?: unknown }>;
      };
    };
    const status = typeof pr?.playabilityStatus?.status === 'string' ? pr.playabilityStatus.status : '';
    const reason = typeof pr?.playabilityStatus?.reason === 'string' ? pr.playabilityStatus.reason : '';
    const title = typeof pr?.videoDetails?.title === 'string' ? pr.videoDetails.title.trim().slice(0, 140) : '';
    const thumbs = pr?.videoDetails?.thumbnail?.thumbnails;
    const lastThumb = Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url : '';
    const thumbnailUrl = typeof lastThumb === 'string' ? safeThumbnailUrl(lastThumb) : '';

    // Strictly use only direct non-ciphered MP4/WebM formats if openly provided
    let videoUrl = '';
    const formats = Array.isArray(pr?.streamingData?.formats) ? pr.streamingData!.formats! : [];
    for (const fmt of formats) {
      if (typeof fmt?.url !== 'string' || !fmt.url.trim()) continue;
      const mime = typeof fmt.mimeType === 'string' ? fmt.mimeType.toLowerCase() : '';
      if (mime && !mime.startsWith('video/mp4') && !mime.startsWith('video/webm')) continue;
      const valid = validateSafePublicUrlFormat(fmt.url.trim());
      if (valid && isYouTubeMediaHost(valid.hostname)) {
        videoUrl = valid.toString();
        break;
      }
    }

    return { videoUrl, title, thumbnailUrl, status, reason };
  } catch {
    return null;
  }
}

async function tryYouTubeOEmbed(
  videoUrl: string,
  signal?: AbortSignal
): Promise<{ title: string; thumbnailUrl: string }> {
  try {
    const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`;
    const fetched = await safeFetchWithRedirects(endpoint, {
      accept: 'application/json',
      signal,
      maxRedirects: 2,
      userAgent: DESKTOP_BROWSER_USER_AGENT,
    });
    if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
      fetched.response.resume();
      return { title: '', thumbnailUrl: '' };
    }
    const text = await readTextLimited(fetched.response, 256 * 1024, signal);
    const parsed = JSON.parse(text) as { title?: unknown; thumbnail_url?: unknown };
    return {
      title: typeof parsed.title === 'string' ? parsed.title.trim().slice(0, 140) : '',
      thumbnailUrl:
        typeof parsed.thumbnail_url === 'string' ? safeThumbnailUrl(parsed.thumbnail_url) : '',
    };
  } catch {
    return { title: '', thumbnailUrl: '' };
  }
}

function normalizeVideoMime(rawContentType: string | undefined, urlStr: string): string {
  const ct = (rawContentType || '').split(';')[0].trim().toLowerCase();
  if (/^video\/(mp4|webm|quicktime|3gpp|x-m4v)$/.test(ct)) {
    return ct === 'video/x-m4v' ? 'video/mp4' : ct;
  }
  if (/\.webm(\?|$)/i.test(urlStr)) return 'video/webm';
  if (/\.mov(\?|$)/i.test(urlStr)) return 'video/quicktime';
  if (/\.3gp(\?|$)/i.test(urlStr)) return 'video/3gpp';
  return 'video/mp4';
}

async function tryTikTokOEmbed(
  videoUrl: string,
  signal?: AbortSignal
): Promise<{ title: string; thumbnailUrl: string }> {
  try {
    const endpoint = `https://www.tiktok.com/oembed?url=${encodeURIComponent(videoUrl)}`;
    const fetched = await safeFetchWithRedirects(endpoint, {
      accept: 'application/json',
      signal,
      maxRedirects: 2,
    });
    if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
      fetched.response.resume();
      return { title: '', thumbnailUrl: '' };
    }
    const text = await readTextLimited(fetched.response, 256 * 1024, signal);
    const parsed = JSON.parse(text) as { title?: unknown; thumbnail_url?: unknown };
    return {
      title: typeof parsed.title === 'string' ? parsed.title.trim().slice(0, 140) : '',
      thumbnailUrl:
        typeof parsed.thumbnail_url === 'string' ? safeThumbnailUrl(parsed.thumbnail_url) : '',
    };
  } catch {
    return { title: '', thumbnailUrl: '' };
  }
}

function errCodeOf(err: unknown): SocialVideoErrorCode {
  const c = (err as { code?: string })?.code;
  if (
    c === 'invalid_url' ||
    c === 'unsupported_url' ||
    c === 'ssrf_blocked' ||
    c === 'auth_required' ||
    c === 'blocked_by_platform' ||
    c === 'no_public_video' ||
    c === 'invalid_media' ||
    c === 'too_large' ||
    c === 'timeout' ||
    c === 'cancelled' ||
    c === 'network_error'
  ) {
    return c;
  }
  return 'network_error';
}

function statusForCode(code: SocialVideoErrorCode): number {
  switch (code) {
    case 'invalid_url':
    case 'unsupported_url':
      return 400;
    case 'ssrf_blocked':
    case 'auth_required':
    case 'blocked_by_platform':
      return 403;
    case 'too_large':
      return 413;
    case 'no_public_video':
    case 'invalid_media':
      return 422;
    case 'timeout':
      return 504;
    case 'cancelled':
      return 499;
    default:
      return 502;
  }
}

function friendlyPlatformBlockedMessage(
  platform: SocialVideoPlatform,
  code: SocialVideoErrorCode
): string {
  const name =
    platform === 'tiktok'
      ? 'TikTok'
      : platform === 'facebook'
        ? 'Facebook'
        : platform === 'youtube'
          ? 'YouTube'
          : 'This server';
  if (code === 'auth_required') {
    if (platform === 'youtube') {
      return 'YouTube requires sign-in or bot verification for direct MP4 downloads. You can publish this as a playable YouTube Status below, or select a video file from your phone.';
    }
    return `${name} requires sign-in or bot verification and does not allow direct server download. Save the video on your phone and select it below.`;
  }
  if (code === 'blocked_by_platform') {
    return `${name} blocked automated access to this video. Save the video on your phone and tap "Select Video from Phone".`;
  }
  return `${name} did not provide a direct public video file for this link. Save the video on your phone and select it below.`;
}

async function resolveMetadata(
  rawUrl: string,
  signal?: AbortSignal
): Promise<{
  platform: SocialVideoPlatform;
  isReel: boolean;
  title: string;
  thumbnailUrl: string;
  directVideoUrl: string;
  scopedCookieHeader?: string;
  errorCode?: SocialVideoErrorCode;
  errorMessage?: string;
}> {
  const detected = detectSocialVideoLink(rawUrl);
  if (!detected) {
    return {
      platform: 'direct',
      isReel: false,
      title: '',
      thumbnailUrl: '',
      directVideoUrl: '',
      errorCode: 'unsupported_url',
      errorMessage: 'Paste a public TikTok, Facebook video/Reel, YouTube, or direct MP4/WebM/MOV video link.',
    };
  }

  if (detected.platform === 'direct') {
    return {
      platform: 'direct',
      isReel: false,
      title: '',
      thumbnailUrl: '',
      directVideoUrl: detected.url,
    };
  }

  let title = '';
  let thumbnailUrl = '';

  if (detected.platform === 'youtube') {
    const oembed = await tryYouTubeOEmbed(detected.url, signal);
    title = oembed.title;
    thumbnailUrl = oembed.thumbnailUrl;
  }

  const useDesktopUa = detected.platform === 'facebook' || detected.platform === 'youtube';
  const navHeaders: Record<string, string> | undefined =
    detected.platform === 'facebook'
      ? {
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-Dest': 'document',
        }
      : undefined;

  let fetched: RawHttpResponse;
  try {
    fetched = await safeFetchWithRedirects(detected.url, {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      signal,
      userAgent: useDesktopUa ? DESKTOP_BROWSER_USER_AGENT : BROWSER_USER_AGENT,
      requestHeaders: navHeaders,
      isCookieHostAllowed: detected.platform === 'tiktok' ? isTikTokMediaHost : undefined,
    });
  } catch (err) {
    const code = errCodeOf(err);
    return {
      platform: detected.platform,
      isReel: detected.isReel,
      title,
      thumbnailUrl,
      directVideoUrl: '',
      errorCode: code,
      errorMessage:
        code === 'ssrf_blocked' || code === 'cancelled' || code === 'timeout'
          ? (err as Error).message
          : friendlyPlatformBlockedMessage(detected.platform, 'network_error'),
    };
  }

  // Only continue on trusted platform hosts after redirects
  const finalParsed = validateSafePublicUrlFormat(fetched.finalUrl);
  if (!finalParsed) {
    fetched.response.resume();
    return {
      platform: detected.platform,
      isReel: detected.isReel,
      title,
      thumbnailUrl,
      directVideoUrl: '',
      errorCode: 'ssrf_blocked',
      errorMessage: 'Blocked redirect to a disallowed address.',
    };
  }

  const contentType = String(fetched.headers['content-type'] || '').toLowerCase();
  if (contentType.startsWith('video/') && fetched.statusCode >= 200 && fetched.statusCode < 300) {
    fetched.response.resume();
    return {
      platform: detected.platform,
      isReel: detected.isReel,
      title,
      thumbnailUrl,
      directVideoUrl: fetched.finalUrl,
      scopedCookieHeader: detected.platform === 'tiktok' ? fetched.cookieHeader : undefined,
    };
  }

  if (fetched.statusCode === 401 || fetched.statusCode === 403 || fetched.statusCode === 429) {
    fetched.response.resume();
    const code: SocialVideoErrorCode =
      fetched.statusCode === 401 ? 'auth_required' : 'blocked_by_platform';
    return {
      platform: detected.platform,
      isReel: detected.isReel,
      title,
      thumbnailUrl,
      directVideoUrl: '',
      errorCode: code,
      errorMessage: friendlyPlatformBlockedMessage(detected.platform, code),
    };
  }

  const html = await readTextLimited(fetched.response, MAX_HTML_BYTES, signal);

  // TikTok public server-rendered JSON metadata (used for short links and video pages)
  if (detected.platform === 'tiktok' && isTikTokHost(finalParsed.hostname)) {
    const ttData = extractTikTokUniversalData(html);
    if (ttData?.isPrivate) {
      return {
        platform: 'tiktok',
        isReel: false,
        title: '',
        thumbnailUrl: '',
        directVideoUrl: '',
        errorCode: 'auth_required',
        errorMessage: friendlyPlatformBlockedMessage('tiktok', 'auth_required'),
      };
    }
    if (ttData) {
      if (ttData.title) title = ttData.title;
      if (ttData.thumbnailUrl) thumbnailUrl = ttData.thumbnailUrl;
      if (ttData.videoUrl) {
        return {
          platform: 'tiktok',
          isReel: false,
          title,
          thumbnailUrl,
          directVideoUrl: ttData.videoUrl,
          scopedCookieHeader: fetched.cookieHeader,
        };
      }
    }

    // Call official oEmbed using the resolved canonical URL for accurate title/thumbnail
    const oembed = await tryTikTokOEmbed(fetched.finalUrl.split('?')[0] || detected.url, signal);
    if (!title && oembed.title) title = oembed.title;
    if (!thumbnailUrl && oembed.thumbnailUrl) thumbnailUrl = oembed.thumbnailUrl;
  }

  // Facebook public desktop page playable video metadata (supports /share/v/, /videos/, /reel/)
  if (detected.platform === 'facebook' && isFacebookHost(finalParsed.hostname)) {
    const fbData = extractFacebookPlayableVideo(html);
    if (fbData) {
      if (!title && fbData.title) title = fbData.title;
      if (!thumbnailUrl && fbData.thumbnailUrl) thumbnailUrl = fbData.thumbnailUrl;
      if (fbData.videoUrl) {
        return {
          platform: 'facebook',
          isReel: detected.isReel,
          title,
          thumbnailUrl,
          directVideoUrl: fbData.videoUrl,
        };
      }
    }
  }

  // YouTube public page metadata (strictly non-ciphered formats only — never bypasses login/bot checks)
  if (detected.platform === 'youtube' && isYouTubeHost(finalParsed.hostname)) {
    const ytData = extractYouTubePlayerData(html);
    if (ytData) {
      if (!title && ytData.title) title = ytData.title;
      if (!thumbnailUrl && ytData.thumbnailUrl) thumbnailUrl = ytData.thumbnailUrl;
      if (ytData.videoUrl) {
        return {
          platform: 'youtube',
          isReel: detected.isReel,
          title,
          thumbnailUrl,
          directVideoUrl: ytData.videoUrl,
        };
      }
      const code: SocialVideoErrorCode =
        ytData.status === 'LOGIN_REQUIRED' || /sign in|bot/i.test(ytData.reason)
          ? 'auth_required'
          : 'no_public_video';
      return {
        platform: 'youtube',
        isReel: detected.isReel,
        title,
        thumbnailUrl,
        directVideoUrl: '',
        errorCode: code,
        errorMessage: friendlyPlatformBlockedMessage('youtube', code),
      };
    }
  }

  const og = extractOgVideoFromHtml(html, fetched.finalUrl);
  if (!title && og.title && og.title !== 'TikTok - Make Your Day' && og.title !== 'Error Facebook') {
    title = og.title;
  }
  if (!thumbnailUrl && og.thumbnailUrl) thumbnailUrl = og.thumbnailUrl;

  if (!og.videoUrl) {
    const code: SocialVideoErrorCode = og.looksLikeAuthWall
      ? 'auth_required'
      : 'no_public_video';
    // Guard against mislabelled hosts if redirected elsewhere
    const hostMismatch =
      (detected.platform === 'tiktok' && !isTikTokHost(finalParsed.hostname)) ||
      (detected.platform === 'facebook' && !isFacebookHost(finalParsed.hostname)) ||
      (detected.platform === 'youtube' && !isYouTubeHost(finalParsed.hostname));
    return {
      platform: detected.platform,
      isReel: detected.isReel,
      title,
      thumbnailUrl,
      directVideoUrl: '',
      errorCode: hostMismatch ? 'blocked_by_platform' : code,
      errorMessage: friendlyPlatformBlockedMessage(
        detected.platform,
        hostMismatch ? 'blocked_by_platform' : code
      ),
    };
  }

  return {
    platform: detected.platform,
    isReel: detected.isReel,
    title,
    thumbnailUrl,
    directVideoUrl: og.videoUrl,
    scopedCookieHeader: detected.platform === 'tiktok' ? fetched.cookieHeader : undefined,
  };
}

export async function inspectSocialVideoSource(
  rawUrl: string,
  signal?: AbortSignal
): Promise<SocialVideoInspectResult> {
  const meta = await resolveMetadata(rawUrl, signal);
  if (meta.errorCode) {
    return {
      ok: false,
      platform: meta.platform,
      isReel: meta.isReel,
      title: meta.title,
      thumbnailUrl: meta.thumbnailUrl,
      resolvable: false,
      code: meta.errorCode,
      message: meta.errorMessage,
    };
  }
  return {
    ok: true,
    platform: meta.platform,
    isReel: meta.isReel,
    title: meta.title,
    thumbnailUrl: meta.thumbnailUrl,
    resolvable: Boolean(meta.directVideoUrl),
  };
}

export async function downloadSocialVideoToTempFile(
  rawUrl: string,
  signal?: AbortSignal
): Promise<SocialVideoDownloadResult> {
  const meta = await resolveMetadata(rawUrl, signal);
  if (meta.errorCode || !meta.directVideoUrl) {
    const code = meta.errorCode || 'no_public_video';
    return {
      ok: false,
      code,
      platform: meta.platform,
      isReel: meta.isReel,
      title: meta.title,
      thumbnailUrl: meta.thumbnailUrl,
      message: meta.errorMessage || friendlyPlatformBlockedMessage(meta.platform, code),
      httpStatus: statusForCode(code),
    };
  }

  let fetched: RawHttpResponse;
  try {
    fetched = await safeFetchWithRedirects(meta.directVideoUrl, {
      accept: 'video/mp4,video/webm,video/quicktime,video/*;q=0.9,*/*;q=0.1',
      signal,
      scopedCookieHeader: meta.platform === 'tiktok' ? meta.scopedCookieHeader : undefined,
      referer: meta.platform === 'tiktok' ? 'https://www.tiktok.com/' : undefined,
      isCookieHostAllowed: meta.platform === 'tiktok' ? isTikTokMediaHost : undefined,
    });
  } catch (err) {
    const code = errCodeOf(err);
    return {
      ok: false,
      code,
      platform: meta.platform,
      isReel: meta.isReel,
      title: meta.title,
      thumbnailUrl: meta.thumbnailUrl,
      message:
        code === 'ssrf_blocked' || code === 'cancelled' || code === 'timeout'
          ? (err as Error).message
          : friendlyPlatformBlockedMessage(meta.platform, 'blocked_by_platform'),
      httpStatus: statusForCode(code),
    };
  }

  if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
    fetched.response.resume();
    const code: SocialVideoErrorCode =
      fetched.statusCode === 401
        ? 'auth_required'
        : fetched.statusCode === 403 || fetched.statusCode === 429
          ? 'blocked_by_platform'
          : 'no_public_video';
    return {
      ok: false,
      code,
      platform: meta.platform,
      isReel: meta.isReel,
      title: meta.title,
      thumbnailUrl: meta.thumbnailUrl,
      message: friendlyPlatformBlockedMessage(meta.platform, code),
      httpStatus: statusForCode(code),
    };
  }

  const contentType = String(fetched.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const contentLengthHeader = Number(fetched.headers['content-length'] || 0);
  if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_SOCIAL_VIDEO_BYTES) {
    fetched.response.resume();
    return {
      ok: false,
      code: 'too_large',
      platform: meta.platform,
      isReel: meta.isReel,
      title: meta.title,
      thumbnailUrl: meta.thumbnailUrl,
      message: `This video is larger than the ${Math.round(MAX_SOCIAL_VIDEO_BYTES / 1048576)} MB conversion limit. Download it on your phone or pick a shorter clip.`,
      httpStatus: 413,
    };
  }

  const looksLikeAllowedMime =
    contentType.startsWith('video/') ||
    (contentType === 'application/octet-stream' && /\.(mp4|webm|mov|m4v|3gp)(\?|$)/i.test(fetched.finalUrl));
  if (!looksLikeAllowedMime) {
    fetched.response.resume();
    return {
      ok: false,
      code: 'invalid_media',
      platform: meta.platform,
      isReel: meta.isReel,
      title: meta.title,
      thumbnailUrl: meta.thumbnailUrl,
      message:
        meta.platform === 'direct'
          ? 'This link did not return a playable video file (MP4, WebM, MOV, or 3GP).'
          : friendlyPlatformBlockedMessage(meta.platform, 'no_public_video'),
      httpStatus: 422,
    };
  }

  const tmpName = `social_${Date.now()}_${crypto.randomUUID().slice(0, 8)}.tmp`;
  const tempFilePath = path.resolve(TMP_UPLOADS_DIR, tmpName);
  if (!tempFilePath.startsWith(TMP_UPLOADS_DIR + path.sep)) {
    fetched.response.resume();
    return {
      ok: false,
      code: 'network_error',
      platform: meta.platform,
      isReel: meta.isReel,
      message: 'Failed to prepare temporary video storage.',
      httpStatus: 500,
    };
  }

  const mimeType = normalizeVideoMime(contentType, fetched.finalUrl);
  const filename = buildSocialVideoFilename(meta.platform, mimeType, meta.title);

  try {
    const sizeBytes = await new Promise<number>((resolve, reject) => {
      const out = fs.createWriteStream(tempFilePath);
      const headChunks: Buffer[] = [];
      let headLen = 0;
      let magicChecked = false;
      let totalBytes = 0;
      let done = false;

      const fail = (err: Error) => {
        if (done) return;
        done = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        fetched.response.destroy();
        out.destroy();
        safeUnlink(tempFilePath);
        reject(err);
      };

      const onAbort = () => {
        const err = new Error('Conversion cancelled.');
        (err as Error & { code?: SocialVideoErrorCode }).code = 'cancelled';
        fail(err);
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      fetched.response.on('data', (chunk: Buffer) => {
        if (done) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_SOCIAL_VIDEO_BYTES) {
          const err = new Error(
            `This video exceeds the ${Math.round(MAX_SOCIAL_VIDEO_BYTES / 1048576)} MB conversion limit.`
          );
          (err as Error & { code?: SocialVideoErrorCode }).code = 'too_large';
          fail(err);
          return;
        }

        if (!magicChecked) {
          headChunks.push(chunk);
          headLen += chunk.length;
          if (headLen >= 16) {
            magicChecked = true;
            const headBuf = Buffer.concat(headChunks);
            if (sniffMediaKindFromBuffer(headBuf) !== 'video') {
              const err = new Error(
                meta.platform === 'direct'
                  ? 'Downloaded content is not a valid playable video file.'
                  : friendlyPlatformBlockedMessage(meta.platform, 'invalid_media')
              );
              (err as Error & { code?: SocialVideoErrorCode }).code = 'invalid_media';
              fail(err);
              return;
            }
          }
        }

        if (!out.write(chunk)) {
          fetched.response.pause();
          out.once('drain', () => fetched.response.resume());
        }
      });

      fetched.response.on('end', () => {
        if (done) return;
        if (!magicChecked) {
          const headBuf = Buffer.concat(headChunks);
          if (headBuf.length === 0 || sniffMediaKindFromBuffer(headBuf) !== 'video') {
            const err = new Error('Downloaded content is not a valid playable video file.');
            (err as Error & { code?: SocialVideoErrorCode }).code = 'invalid_media';
            fail(err);
            return;
          }
        }
        out.end(() => {
          if (done) return;
          done = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(totalBytes);
        });
      });

      fetched.response.on('error', (err) => fail(err));
      out.on('error', (err) => fail(err));
    });

    return {
      ok: true,
      platform: meta.platform,
      isReel: meta.isReel,
      title: meta.title,
      thumbnailUrl: meta.thumbnailUrl,
      mimeType,
      filename,
      sizeBytes,
      tempFilePath,
    };
  } catch (err) {
    safeUnlink(tempFilePath);
    const code = errCodeOf(err);
    return {
      ok: false,
      code,
      platform: meta.platform,
      isReel: meta.isReel,
      title: meta.title,
      thumbnailUrl: meta.thumbnailUrl,
      message: (err as Error).message || friendlyPlatformBlockedMessage(meta.platform, code),
      httpStatus: statusForCode(code),
    };
  }
}
