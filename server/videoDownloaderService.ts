import crypto from 'crypto';
import http from 'http';
import {
  buildDownloaderFilename,
  detectDownloaderLink,
  DownloaderInspectResponse,
  DownloaderPlatform,
  DownloaderQualityTag,
  getPlatformLabel,
  isInstagramHost,
  isInstagramMediaHost,
  normalizeQualityTag,
  validateDownloaderUrl,
  VideoQualityOption,
} from '../src/lib/videoDownloaderUtils';
import {
  isFacebookHost,
  isTikTokHost,
  isYouTubeHost,
  safeThumbnailUrl,
} from '../src/lib/socialVideoLink';
import { sniffMediaKindFromBuffer } from './cloudinaryMedia';
import {
  extractOgVideoFromHtml,
  isFacebookMediaHost,
  isTikTokMediaHost,
  isYouTubeMediaHost,
  safeFetchWithRedirects,
} from './socialVideoResolver';

export const MAX_DOWNLOADER_VIDEO_BYTES = 150 * 1024 * 1024; // 150 MB streaming cap
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const FORMAT_TTL_MS = 10 * 60 * 1000;
const MAX_CACHED_FORMATS = 240;

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

interface CachedFormatEntry {
  formatId: string;
  ownerUid: string;
  platform: DownloaderPlatform;
  sourceUrl: string;
  directUrl: string;
  title: string;
  thumbnailUrl: string;
  qualityTag: DownloaderQualityTag;
  qualityLabel: string;
  mimeType: string;
  container: string;
  sizeBytes?: number;
  scopedCookieHeader?: string;
  referer?: string;
  expiresAtMs: number;
}

const formatCache = new Map<string, CachedFormatEntry>();

function pruneFormatCache(now = Date.now()): void {
  for (const [id, entry] of formatCache.entries()) {
    if (entry.expiresAtMs <= now) {
      formatCache.delete(id);
    }
  }
  while (formatCache.size > MAX_CACHED_FORMATS) {
    const oldestKey = formatCache.keys().next().value;
    if (!oldestKey) break;
    formatCache.delete(oldestKey);
  }
}

function registerFormat(entry: Omit<CachedFormatEntry, 'formatId' | 'expiresAtMs'>): VideoQualityOption {
  pruneFormatCache();
  const formatId = crypto.randomBytes(16).toString('hex');
  const full: CachedFormatEntry = {
    ...entry,
    formatId,
    expiresAtMs: Date.now() + FORMAT_TTL_MS,
  };
  formatCache.set(formatId, full);
  return {
    formatId,
    label: full.qualityLabel,
    qualityTag: full.qualityTag,
    height:
      full.qualityTag === '1080p'
        ? 1080
        : full.qualityTag === '720p'
          ? 720
          : full.qualityTag === '480p'
            ? 480
            : full.qualityTag === '360p'
              ? 360
              : 0,
    container: full.container,
    mimeType: full.mimeType,
    sizeBytes: full.sizeBytes,
    hasAudio: true,
  };
}

export function getCachedDownloadFormat(
  formatId: string,
  ownerUid: string
): CachedFormatEntry | null {
  pruneFormatCache();
  const entry = formatCache.get(formatId);
  if (!entry) return null;
  if (entry.ownerUid !== ownerUid) return null;
  return entry;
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
      finish(new Error('Request cancelled.'));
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
        res.destroy();
        finish(null, Buffer.concat(chunks).toString('utf8'));
      }
    });
    res.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    res.on('error', () => {
      if (chunks.length > 0) finish(null, Buffer.concat(chunks).toString('utf8'));
      else finish(new Error('Failed to read remote response.'));
    });
  });
}

function normalizeMimeAndContainer(rawContentType: string | undefined, urlStr: string): {
  mimeType: string;
  container: string;
} {
  const ct = (rawContentType || '').split(';')[0].trim().toLowerCase();
  if (ct.includes('webm') || /\.webm(\?|$)/i.test(urlStr)) {
    return { mimeType: 'video/webm', container: 'WEBM' };
  }
  if (ct.includes('quicktime') || /\.mov(\?|$)/i.test(urlStr)) {
    return { mimeType: 'video/quicktime', container: 'MOV' };
  }
  if (ct.includes('3gpp') || /\.3gp(\?|$)/i.test(urlStr)) {
    return { mimeType: 'video/3gpp', container: '3GP' };
  }
  return { mimeType: 'video/mp4', container: 'MP4' };
}

function makeQualityLabel(tag: DownloaderQualityTag, container: string, hint?: string): string {
  if (hint) return hint;
  if (tag === 'source') return `Original (${container})`;
  return `${tag} (${container})`;
}

interface ParsedFormatCandidate {
  directUrl: string;
  qualityTag: DownloaderQualityTag;
  labelHint?: string;
  mimeType: string;
  container: string;
  sizeBytes?: number;
}

export function extractYouTubeDownloadFormats(html: string): {
  title: string;
  author: string;
  durationSec?: number;
  thumbnailUrl: string;
  status: string;
  reason: string;
  candidates: ParsedFormatCandidate[];
} | null {
  if (!html || typeof html !== 'string') return null;
  const markers = [
    'var ytInitialPlayerResponse = ',
    'window["ytInitialPlayerResponse"] = ',
    'ytInitialPlayerResponse = ',
    'ytInitialPlayerResponse=',
  ];
  let idx = -1;
  let markerLen = 0;
  for (const m of markers) {
    const found = html.indexOf(m);
    if (found >= 0) {
      idx = found;
      markerLen = m.length;
      break;
    }
  }
  if (idx < 0) return null;
  const start = idx + markerLen;
  const end = html.indexOf('</script>', start);
  if (end < 0) return null;
  const slice = html.slice(start, end);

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
        author?: unknown;
        lengthSeconds?: unknown;
        thumbnail?: { thumbnails?: Array<{ url?: unknown }> };
      };
      streamingData?: {
        formats?: Array<{
          url?: unknown;
          mimeType?: unknown;
          height?: unknown;
          qualityLabel?: unknown;
          contentLength?: unknown;
        }>;
      };
    };

    const status = typeof pr?.playabilityStatus?.status === 'string' ? pr.playabilityStatus.status : '';
    const reason = typeof pr?.playabilityStatus?.reason === 'string' ? pr.playabilityStatus.reason : '';
    const title = typeof pr?.videoDetails?.title === 'string' ? pr.videoDetails.title.trim().slice(0, 140) : '';
    const author = typeof pr?.videoDetails?.author === 'string' ? pr.videoDetails.author.trim().slice(0, 80) : '';
    const len = Number(pr?.videoDetails?.lengthSeconds || 0);
    const durationSec = Number.isFinite(len) && len > 0 ? len : undefined;
    const thumbs = pr?.videoDetails?.thumbnail?.thumbnails;
    const lastThumb = Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url : '';
    const thumbnailUrl = typeof lastThumb === 'string' ? safeThumbnailUrl(lastThumb) : '';

    const seenTags = new Set<string>();
    const candidates: ParsedFormatCandidate[] = [];
    // Strictly progressive non-ciphered formats with direct URL only (never bypasses cipher/DRM/login)
    const formats = Array.isArray(pr?.streamingData?.formats) ? pr.streamingData!.formats! : [];
    for (const fmt of formats) {
      if (typeof fmt?.url !== 'string' || !fmt.url.trim()) continue;
      const mimeRaw = typeof fmt.mimeType === 'string' ? fmt.mimeType.toLowerCase() : '';
      if (mimeRaw && !mimeRaw.startsWith('video/mp4') && !mimeRaw.startsWith('video/webm')) continue;
      const parsed = validateDownloaderUrl(fmt.url.trim());
      if (!parsed || !isYouTubeMediaHost(parsed.hostname)) continue;

      const h = typeof fmt.height === 'number' && Number.isFinite(fmt.height) ? fmt.height : 0;
      const qualityTag = normalizeQualityTag(h);
      const { mimeType, container } = normalizeMimeAndContainer(mimeRaw, parsed.toString());
      const dedupeKey = `${qualityTag}:${container}`;
      if (seenTags.has(dedupeKey)) continue;
      seenTags.add(dedupeKey);

      const contentLen = Number(fmt.contentLength || 0);
      candidates.push({
        directUrl: parsed.toString(),
        qualityTag,
        labelHint:
          typeof fmt.qualityLabel === 'string' && fmt.qualityLabel.trim()
            ? `${fmt.qualityLabel.trim()} (${container})`
            : undefined,
        mimeType,
        container,
        sizeBytes: Number.isFinite(contentLen) && contentLen > 0 ? contentLen : undefined,
      });
    }

    return { title, author, durationSec, thumbnailUrl, status, reason, candidates };
  } catch {
    return null;
  }
}

export function extractTikTokDownloadFormats(html: string): {
  title: string;
  author: string;
  durationSec?: number;
  thumbnailUrl: string;
  isPrivate: boolean;
  candidates: ParsedFormatCandidate[];
} | null {
  if (!html || typeof html !== 'string') return null;

  const parseItem = (item: unknown) => {
    if (!item || typeof item !== 'object') return null;
    const obj = item as {
      desc?: unknown;
      privateItem?: unknown;
      secret?: unknown;
      author?: { nickname?: unknown; uniqueId?: unknown };
      video?: {
        duration?: unknown;
        height?: unknown;
        playAddr?: unknown;
        downloadAddr?: unknown;
        cover?: unknown;
        originCover?: unknown;
        bitrateInfo?: Array<{
          GearName?: unknown;
          PlayAddr?: { UrlList?: unknown[]; DataSize?: unknown; Height?: unknown };
        }>;
      };
    };
    if (obj.privateItem === true || obj.secret === true) {
      return { title: '', author: '', thumbnailUrl: '', isPrivate: true, candidates: [] };
    }
    const video = obj.video;
    if (!video || typeof video !== 'object') return null;

    const candidates: ParsedFormatCandidate[] = [];
    const seenUrls = new Set<string>();
    const pushUrl = (raw: unknown, height?: number, size?: unknown) => {
      if (typeof raw !== 'string' || !raw.trim()) return;
      const parsed = validateDownloaderUrl(raw.trim());
      if (!parsed || !isTikTokMediaHost(parsed.hostname)) return;
      const key = parsed.toString();
      if (seenUrls.has(key)) return;
      seenUrls.add(key);
      const qTag = normalizeQualityTag(height);
      const sz = Number(size || 0);
      candidates.push({
        directUrl: key,
        qualityTag: qTag,
        mimeType: 'video/mp4',
        container: 'MP4',
        sizeBytes: Number.isFinite(sz) && sz > 0 ? sz : undefined,
      });
    };

    if (Array.isArray(video.bitrateInfo)) {
      for (const b of video.bitrateInfo) {
        const urls = Array.isArray(b?.PlayAddr?.UrlList) ? b.PlayAddr!.UrlList! : [];
        const h = typeof b?.PlayAddr?.Height === 'number' ? b.PlayAddr.Height : undefined;
        if (urls[0]) pushUrl(urls[0], h, b?.PlayAddr?.DataSize);
      }
    }
    const baseHeight = typeof video.height === 'number' ? video.height : undefined;
    pushUrl(video.downloadAddr, baseHeight);
    pushUrl(video.playAddr, baseHeight);

    const dur = Number(video.duration || 0);
    const author =
      typeof obj.author?.nickname === 'string' && obj.author.nickname.trim()
        ? obj.author.nickname.trim().slice(0, 80)
        : typeof obj.author?.uniqueId === 'string'
          ? `@${obj.author.uniqueId.trim().slice(0, 60)}`
          : '';
    const thumbRaw =
      typeof video.cover === 'string' && video.cover.trim()
        ? video.cover
        : typeof video.originCover === 'string'
          ? video.originCover
          : '';

    return {
      title: typeof obj.desc === 'string' ? obj.desc.trim().slice(0, 140) : '',
      author,
      durationSec: Number.isFinite(dur) && dur > 0 ? dur : undefined,
      thumbnailUrl: safeThumbnailUrl(thumbRaw),
      isPrivate: false,
      candidates,
    };
  };

  const universalMatch =
    /<script[^>]*id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (universalMatch?.[1]) {
    try {
      const parsed = JSON.parse(universalMatch[1]) as {
        __DEFAULT_SCOPE__?: Record<string, { itemInfo?: { itemStruct?: unknown } }>;
      };
      const scope = parsed?.__DEFAULT_SCOPE__;
      const item =
        scope?.['webapp.reflow.video.detail']?.itemInfo?.itemStruct ??
        scope?.['webapp.video-detail']?.itemInfo?.itemStruct;
      const out = parseItem(item);
      if (out) return out;
    } catch {
      // fall through
    }
  }

  const sigiMatch = /<script[^>]*id=["']SIGI_STATE["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (sigiMatch?.[1]) {
    try {
      const parsed = JSON.parse(sigiMatch[1]) as { ItemModule?: Record<string, unknown> };
      const firstKey = parsed?.ItemModule ? Object.keys(parsed.ItemModule)[0] : '';
      if (firstKey) {
        const out = parseItem(parsed.ItemModule![firstKey]);
        if (out) return out;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export function extractFacebookDownloadFormats(html: string): {
  title: string;
  thumbnailUrl: string;
  candidates: ParsedFormatCandidate[];
} {
  const og = extractOgVideoFromHtml(html, 'https://www.facebook.com/');
  const candidates: ParsedFormatCandidate[] = [];
  const seen = new Set<string>();

  const keys: Array<{ key: string; tag: DownloaderQualityTag; hint: string }> = [
    { key: 'browser_native_hd_url', tag: '720p', hint: 'HD 720p (MP4)' },
    { key: 'playable_url_quality_hd', tag: '720p', hint: 'HD 720p (MP4)' },
    { key: 'hd_src', tag: '720p', hint: 'HD (MP4)' },
    { key: 'browser_native_sd_url', tag: '360p', hint: 'SD 360p (MP4)' },
    { key: 'playable_url', tag: '360p', hint: 'SD (MP4)' },
    { key: 'sd_src', tag: '360p', hint: 'SD (MP4)' },
  ];

  for (const spec of keys) {
    const re = new RegExp(`"${spec.key}"\\s*:\\s*"([^"]+)"`);
    const match = re.exec(html);
    if (!match?.[1]) continue;
    try {
      const decoded = JSON.parse(`"${match[1]}"`) as unknown;
      if (typeof decoded !== 'string') continue;
      const parsed = validateDownloaderUrl(decoded.trim());
      if (!parsed || !isFacebookMediaHost(parsed.hostname)) continue;
      const key = `${spec.tag}:${parsed.toString()}`;
      if (seen.has(key) || candidates.some((c) => c.qualityTag === spec.tag)) continue;
      seen.add(key);
      candidates.push({
        directUrl: parsed.toString(),
        qualityTag: spec.tag,
        labelHint: spec.hint,
        mimeType: 'video/mp4',
        container: 'MP4',
      });
    } catch {
      continue;
    }
  }

  return {
    title: og.title === 'Error Facebook' ? '' : og.title,
    thumbnailUrl: og.thumbnailUrl,
    candidates,
  };
}

export function extractInstagramDownloadFormats(html: string, baseUrl: string): {
  title: string;
  thumbnailUrl: string;
  looksLikeAuthWall: boolean;
  candidates: ParsedFormatCandidate[];
} {
  const og = extractOgVideoFromHtml(html, baseUrl);
  const candidates: ParsedFormatCandidate[] = [];

  if (og.videoUrl) {
    const parsed = validateDownloaderUrl(og.videoUrl);
    if (parsed && isInstagramMediaHost(parsed.hostname)) {
      const { mimeType, container } = normalizeMimeAndContainer('', parsed.toString());
      candidates.push({
        directUrl: parsed.toString(),
        qualityTag: 'source',
        mimeType,
        container,
      });
    }
  }

  if (candidates.length === 0) {
    const match = /"video_url"\s*:\s*"([^"]+)"/.exec(html);
    if (match?.[1]) {
      try {
        const decoded = JSON.parse(`"${match[1]}"`) as unknown;
        if (typeof decoded === 'string') {
          const parsed = validateDownloaderUrl(decoded.trim());
          if (parsed && isInstagramMediaHost(parsed.hostname)) {
            candidates.push({
              directUrl: parsed.toString(),
              qualityTag: 'source',
              mimeType: 'video/mp4',
              container: 'MP4',
            });
          }
        }
      } catch {
        // ignore malformed JSON string
      }
    }
  }

  const lower = html.slice(0, 12000).toLowerCase();
  const looksLikeAuthWall =
    candidates.length === 0 &&
    /(login|log in to instagram|accounts\/login|challenge|verify)/i.test(lower);

  return {
    title: og.title,
    thumbnailUrl: og.thumbnailUrl,
    looksLikeAuthWall,
    candidates,
  };
}

async function tryOEmbed(
  endpoint: string,
  signal?: AbortSignal
): Promise<{ title: string; author: string; thumbnailUrl: string }> {
  try {
    const fetched = await safeFetchWithRedirects(endpoint, {
      accept: 'application/json',
      signal,
      maxRedirects: 2,
      userAgent: DESKTOP_UA,
    });
    if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
      fetched.response.resume();
      return { title: '', author: '', thumbnailUrl: '' };
    }
    const text = await readTextLimited(fetched.response, 256 * 1024, signal);
    const parsed = JSON.parse(text) as {
      title?: unknown;
      author_name?: unknown;
      thumbnail_url?: unknown;
    };
    return {
      title: typeof parsed.title === 'string' ? parsed.title.trim().slice(0, 140) : '',
      author: typeof parsed.author_name === 'string' ? parsed.author_name.trim().slice(0, 80) : '',
      thumbnailUrl:
        typeof parsed.thumbnail_url === 'string' ? safeThumbnailUrl(parsed.thumbnail_url) : '',
    };
  } catch {
    return { title: '', author: '', thumbnailUrl: '' };
  }
}

function platformLimitationMessage(
  platform: DownloaderPlatform,
  kind: 'auth_required' | 'blocked' | 'no_public_stream' | 'ciphered'
): string {
  const name = getPlatformLabel(platform);
  if (platform === 'youtube') {
    return 'YouTube restricts direct server downloads (sign-in, bot verification, or encrypted adaptive streams). WAQAS CHAT does not bypass YouTube security or DRM. You can only download YouTube videos when a direct public non-encrypted MP4 stream is exposed, or save your own video directly from YouTube Studio.';
  }
  if (platform === 'instagram') {
    return 'Instagram requires login and does not expose direct public video files for most Reels or posts. WAQAS CHAT respects Instagram login and access restrictions and cannot bypass them.';
  }
  if (kind === 'auth_required') {
    return `${name} requires login or verification for this video. Only public videos without login restrictions can be downloaded.`;
  }
  if (kind === 'blocked') {
    return `${name} blocked automated access to this video link. Try another public link or save the video directly from the ${name} app.`;
  }
  return `${name} did not expose a direct downloadable MP4/WebM video file for this link.`;
}

function dedupeAndSortFormats(candidates: ParsedFormatCandidate[]): ParsedFormatCandidate[] {
  const rank = (tag: DownloaderQualityTag) =>
    tag === '1080p' ? 4 : tag === '720p' ? 3 : tag === '480p' ? 2 : tag === '360p' ? 1 : 0;
  const seen = new Set<string>();
  const out: ParsedFormatCandidate[] = [];
  for (const c of candidates) {
    const key = `${c.qualityTag}:${c.container}:${c.directUrl}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  out.sort((a, b) => rank(b.qualityTag) - rank(a.qualityTag));
  return out.slice(0, 6);
}

export async function inspectDownloaderUrl(
  rawUrl: string,
  ownerUid: string,
  signal?: AbortSignal
): Promise<DownloaderInspectResponse> {
  const detected = detectDownloaderLink(rawUrl);
  if (!detected) {
    return {
      ok: false,
      downloadable: false,
      formats: [],
      code: 'unsupported_url',
      message: 'Please paste a public YouTube, TikTok, Facebook, Instagram, or direct MP4/WebM/MOV video link.',
    };
  }

  const baseInfo = {
    ok: true,
    platform: detected.platform,
    platformLabel: detected.platformLabel,
    kindLabel: detected.kindLabel,
    isShortOrReel: detected.isShortOrReel,
    url: detected.url,
  };

  // Direct public MP4 / WebM / MOV / 3GP link
  if (detected.platform === 'direct') {
    try {
      const probe = await safeFetchWithRedirects(detected.url, {
        accept: 'video/mp4,video/webm,video/quicktime,video/*;q=0.9,*/*;q=0.1',
        signal,
        maxRedirects: 5,
      });
      const contentType = String(probe.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const sizeBytesRaw = Number(probe.headers['content-length'] || 0);
      const sizeBytes =
        Number.isFinite(sizeBytesRaw) && sizeBytesRaw > 0 ? sizeBytesRaw : undefined;
      probe.response.destroy();

      if (probe.statusCode < 200 || probe.statusCode >= 300) {
        return {
          ...baseInfo,
          title: '',
          thumbnailUrl: '',
          downloadable: false,
          formats: [],
          code: 'no_public_stream',
          limitationReason: `The video server returned HTTP ${probe.statusCode}. Make sure this link points to a public video file.`,
        };
      }

      if (
        !contentType.startsWith('video/') &&
        !(contentType === 'application/octet-stream' && /\.(mp4|webm|mov|m4v|3gp)(\?|$)/i.test(probe.finalUrl))
      ) {
        return {
          ...baseInfo,
          title: '',
          thumbnailUrl: '',
          downloadable: false,
          formats: [],
          code: 'invalid_media',
          limitationReason: 'This URL did not return a valid video file (MP4, WebM, MOV, or 3GP).',
        };
      }

      if (sizeBytes && sizeBytes > MAX_DOWNLOADER_VIDEO_BYTES) {
        return {
          ...baseInfo,
          title: decodeURIComponent(new URL(probe.finalUrl).pathname.split('/').pop() || 'Video'),
          thumbnailUrl: '',
          downloadable: false,
          formats: [],
          code: 'too_large',
          limitationReason: `This video exceeds the ${Math.round(MAX_DOWNLOADER_VIDEO_BYTES / 1048576)} MB streaming limit.`,
        };
      }

      const { mimeType, container } = normalizeMimeAndContainer(contentType, probe.finalUrl);
      const fileTitle = decodeURIComponent(
        new URL(probe.finalUrl).pathname.split('/').pop() || 'Direct video'
      ).replace(/\.(mp4|webm|mov|m4v|3gp)$/i, '');

      const fmt = registerFormat({
        ownerUid,
        platform: 'direct',
        sourceUrl: detected.url,
        directUrl: probe.finalUrl,
        title: fileTitle.slice(0, 140),
        thumbnailUrl: '',
        qualityTag: 'source',
        qualityLabel: makeQualityLabel('source', container),
        mimeType,
        container,
        sizeBytes,
      });

      return {
        ...baseInfo,
        title: fileTitle.slice(0, 140),
        thumbnailUrl: '',
        downloadable: true,
        formats: [fmt],
      };
    } catch (err) {
      return {
        ...baseInfo,
        title: '',
        thumbnailUrl: '',
        downloadable: false,
        formats: [],
        code: 'network_error',
        limitationReason:
          err instanceof Error && err.message
            ? err.message
            : 'Could not reach the video URL.',
      };
    }
  }

  let title = '';
  let author = '';
  let durationSec: number | undefined;
  let thumbnailUrl = '';

  if (detected.platform === 'youtube') {
    const oembed = await tryOEmbed(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(detected.url)}&format=json`,
      signal
    );
    title = oembed.title;
    author = oembed.author;
    thumbnailUrl = oembed.thumbnailUrl;
  }

  const useDesktopUa =
    detected.platform === 'facebook' ||
    detected.platform === 'youtube' ||
    detected.platform === 'instagram';

  let fetched;
  try {
    fetched = await safeFetchWithRedirects(detected.url, {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      signal,
      userAgent: useDesktopUa ? DESKTOP_UA : MOBILE_UA,
      isCookieHostAllowed: detected.platform === 'tiktok' ? isTikTokMediaHost : undefined,
      requestHeaders:
        detected.platform === 'facebook'
          ? {
              'Sec-Fetch-Mode': 'navigate',
              'Sec-Fetch-Site': 'none',
              'Sec-Fetch-Dest': 'document',
            }
          : undefined,
    });
  } catch (err) {
    return {
      ...baseInfo,
      title,
      author,
      thumbnailUrl,
      downloadable: false,
      formats: [],
      code: 'network_error',
      limitationReason:
        err instanceof Error && /private|internal|public/i.test(err.message)
          ? err.message
          : platformLimitationMessage(detected.platform, 'blocked'),
    };
  }

  if (fetched.statusCode === 401 || fetched.statusCode === 403 || fetched.statusCode === 429) {
    fetched.response.resume();
    return {
      ...baseInfo,
      title,
      author,
      thumbnailUrl,
      downloadable: false,
      formats: [],
      code: fetched.statusCode === 401 ? 'auth_required' : 'blocked_by_platform',
      limitationReason: platformLimitationMessage(
        detected.platform,
        fetched.statusCode === 401 ? 'auth_required' : 'blocked'
      ),
    };
  }

  const finalParsed = validateDownloaderUrl(fetched.finalUrl);
  if (!finalParsed) {
    fetched.response.resume();
    return {
      ...baseInfo,
      title,
      author,
      thumbnailUrl,
      downloadable: false,
      formats: [],
      code: 'ssrf_blocked',
      limitationReason: 'Blocked redirect to a disallowed address.',
    };
  }

  const html = await readTextLimited(fetched.response, MAX_HTML_BYTES, signal);
  let candidates: ParsedFormatCandidate[] = [];
  let limitationKind: 'auth_required' | 'blocked' | 'no_public_stream' | 'ciphered' =
    'no_public_stream';

  if (detected.platform === 'youtube' && isYouTubeHost(finalParsed.hostname)) {
    const yt = extractYouTubeDownloadFormats(html);
    if (yt) {
      if (!title && yt.title) title = yt.title;
      if (!author && yt.author) author = yt.author;
      if (yt.durationSec) durationSec = yt.durationSec;
      if (!thumbnailUrl && yt.thumbnailUrl) thumbnailUrl = yt.thumbnailUrl;
      candidates = yt.candidates;
      if (candidates.length === 0) {
        limitationKind =
          yt.status === 'LOGIN_REQUIRED' || /sign in|bot/i.test(yt.reason)
            ? 'auth_required'
            : 'ciphered';
      }
    } else {
      limitationKind = 'ciphered';
    }
  } else if (detected.platform === 'tiktok' && isTikTokHost(finalParsed.hostname)) {
    const tt = extractTikTokDownloadFormats(html);
    if (tt?.isPrivate) {
      return {
        ...baseInfo,
        title: '',
        thumbnailUrl: '',
        downloadable: false,
        formats: [],
        code: 'auth_required',
        limitationReason: platformLimitationMessage('tiktok', 'auth_required'),
      };
    }
    if (tt) {
      if (tt.title) title = tt.title;
      if (tt.author) author = tt.author;
      if (tt.durationSec) durationSec = tt.durationSec;
      if (tt.thumbnailUrl) thumbnailUrl = tt.thumbnailUrl;
      candidates = tt.candidates;
    }
    if (!title || !thumbnailUrl) {
      const oembed = await tryOEmbed(
        `https://www.tiktok.com/oembed?url=${encodeURIComponent(fetched.finalUrl.split('?')[0] || detected.url)}`,
        signal
      );
      if (!title && oembed.title) title = oembed.title;
      if (!author && oembed.author) author = oembed.author;
      if (!thumbnailUrl && oembed.thumbnailUrl) thumbnailUrl = oembed.thumbnailUrl;
    }
  } else if (detected.platform === 'facebook' && isFacebookHost(finalParsed.hostname)) {
    const fb = extractFacebookDownloadFormats(html);
    if (fb.title) title = fb.title;
    if (fb.thumbnailUrl) thumbnailUrl = fb.thumbnailUrl;
    candidates = fb.candidates;
  } else if (detected.platform === 'instagram' && isInstagramHost(finalParsed.hostname)) {
    const ig = extractInstagramDownloadFormats(html, fetched.finalUrl);
    if (ig.title) title = ig.title;
    if (ig.thumbnailUrl) thumbnailUrl = ig.thumbnailUrl;
    candidates = ig.candidates;
    if (candidates.length === 0 && ig.looksLikeAuthWall) {
      limitationKind = 'auth_required';
    }
  }

  // Generic og:video fallback for same-platform trusted hosts
  if (candidates.length === 0) {
    const og = extractOgVideoFromHtml(html, fetched.finalUrl);
    if (!title && og.title && og.title !== 'Error Facebook' && og.title !== 'TikTok - Make Your Day') {
      title = og.title;
    }
    if (!thumbnailUrl && og.thumbnailUrl) thumbnailUrl = og.thumbnailUrl;
    if (og.videoUrl) {
      const parsedOg = validateDownloaderUrl(og.videoUrl);
      const trustedHost =
        parsedOg &&
        ((detected.platform === 'tiktok' && isTikTokMediaHost(parsedOg.hostname)) ||
          (detected.platform === 'facebook' && isFacebookMediaHost(parsedOg.hostname)) ||
          (detected.platform === 'youtube' && isYouTubeMediaHost(parsedOg.hostname)) ||
          (detected.platform === 'instagram' && isInstagramMediaHost(parsedOg.hostname)));
      if (parsedOg && trustedHost) {
        const { mimeType, container } = normalizeMimeAndContainer('', parsedOg.toString());
        candidates.push({
          directUrl: parsedOg.toString(),
          qualityTag: 'source',
          mimeType,
          container,
        });
      }
    } else if (og.looksLikeAuthWall) {
      limitationKind = 'auth_required';
    }
  }

  const finalCandidates = dedupeAndSortFormats(candidates);
  if (finalCandidates.length === 0) {
    return {
      ...baseInfo,
      title,
      author,
      durationSec,
      thumbnailUrl,
      downloadable: false,
      formats: [],
      code: limitationKind,
      limitationReason: platformLimitationMessage(detected.platform, limitationKind),
    };
  }

  const formats = finalCandidates.map((c) =>
    registerFormat({
      ownerUid,
      platform: detected.platform,
      sourceUrl: detected.url,
      directUrl: c.directUrl,
      title,
      thumbnailUrl,
      qualityTag: c.qualityTag,
      qualityLabel: makeQualityLabel(c.qualityTag, c.container, c.labelHint),
      mimeType: c.mimeType,
      container: c.container,
      sizeBytes: c.sizeBytes,
      scopedCookieHeader: detected.platform === 'tiktok' ? fetched.cookieHeader : undefined,
      referer:
        detected.platform === 'tiktok'
          ? 'https://www.tiktok.com/'
          : detected.platform === 'instagram'
            ? 'https://www.instagram.com/'
            : undefined,
    })
  );

  return {
    ...baseInfo,
    title,
    author,
    durationSec,
    thumbnailUrl,
    downloadable: true,
    formats,
  };
}

export async function openVerifiedDownloadStream(params: {
  formatId: string;
  ownerUid: string;
  signal?: AbortSignal;
}): Promise<
  | {
      ok: true;
      filename: string;
      mimeType: string;
      sizeBytes?: number;
      platform: DownloaderPlatform;
      qualityLabel: string;
      title: string;
      headChunk: Buffer;
      stream: http.IncomingMessage;
    }
  | {
      ok: false;
      httpStatus: number;
      code: string;
      message: string;
    }
> {
  const entry = getCachedDownloadFormat(params.formatId, params.ownerUid);
  if (!entry) {
    return {
      ok: false,
      httpStatus: 404,
      code: 'format_expired',
      message: 'This download link expired. Tap "Check Video" again to refresh available qualities.',
    };
  }

  let fetched;
  try {
    fetched = await safeFetchWithRedirects(entry.directUrl, {
      accept: 'video/mp4,video/webm,video/quicktime,video/*;q=0.9,*/*;q=0.1',
      signal: params.signal,
      scopedCookieHeader: entry.platform === 'tiktok' ? entry.scopedCookieHeader : undefined,
      referer: entry.referer,
      isCookieHostAllowed: entry.platform === 'tiktok' ? isTikTokMediaHost : undefined,
    });
  } catch (err) {
    return {
      ok: false,
      httpStatus: 502,
      code: 'network_error',
      message:
        err instanceof Error && err.message
          ? err.message
          : 'Could not start video stream from the source server.',
    };
  }

  if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
    fetched.response.resume();
    return {
      ok: false,
      httpStatus: fetched.statusCode === 401 || fetched.statusCode === 403 ? 403 : 502,
      code: fetched.statusCode === 401 || fetched.statusCode === 403 ? 'blocked_by_platform' : 'no_public_stream',
      message: platformLimitationMessage(
        entry.platform,
        fetched.statusCode === 401 ? 'auth_required' : 'blocked'
      ),
    };
  }

  const contentType = String(fetched.headers['content-type'] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const lenHeader = Number(fetched.headers['content-length'] || 0);
  const sizeBytes = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : entry.sizeBytes;
  if (sizeBytes && sizeBytes > MAX_DOWNLOADER_VIDEO_BYTES) {
    fetched.response.destroy();
    return {
      ok: false,
      httpStatus: 413,
      code: 'too_large',
      message: `This video is larger than the ${Math.round(MAX_DOWNLOADER_VIDEO_BYTES / 1048576)} MB limit.`,
    };
  }

  const allowedMime =
    contentType.startsWith('video/') ||
    (contentType === 'application/octet-stream' && /\.(mp4|webm|mov|m4v|3gp)(\?|$)/i.test(fetched.finalUrl));
  if (!allowedMime) {
    fetched.response.destroy();
    return {
      ok: false,
      httpStatus: 422,
      code: 'invalid_media',
      message: 'The source server did not return a valid playable video file.',
    };
  }

  // Peek first >= 16 bytes to verify video file magic header BEFORE sending HTTP 200
  const headChunk = await new Promise<Buffer | null>((resolve) => {
    const chunks: Buffer[] = [];
    let len = 0;
    let settled = false;

    const finish = (buf: Buffer | null) => {
      if (settled) return;
      settled = true;
      fetched.response.removeListener('data', onData);
      fetched.response.removeListener('end', onEnd);
      fetched.response.removeListener('error', onErr);
      resolve(buf);
    };

    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      len += chunk.length;
      if (len >= 24) {
        fetched.response.pause();
        finish(Buffer.concat(chunks));
      }
    };
    const onEnd = () => finish(len > 0 ? Buffer.concat(chunks) : null);
    const onErr = () => finish(null);

    fetched.response.on('data', onData);
    fetched.response.on('end', onEnd);
    fetched.response.on('error', onErr);
  });

  if (!headChunk || sniffMediaKindFromBuffer(headChunk) !== 'video') {
    fetched.response.destroy();
    return {
      ok: false,
      httpStatus: 422,
      code: 'invalid_media',
      message: 'Downloaded bytes were not a valid video file (blocked or HTML error page).',
    };
  }

  const { mimeType } = normalizeMimeAndContainer(contentType || entry.mimeType, fetched.finalUrl);
  const filename = buildDownloaderFilename(
    entry.platform,
    entry.title,
    entry.qualityTag,
    mimeType
  );

  return {
    ok: true,
    filename,
    mimeType,
    sizeBytes,
    platform: entry.platform,
    qualityLabel: entry.qualityLabel,
    title: entry.title,
    headChunk,
    stream: fetched.response,
  };
}
