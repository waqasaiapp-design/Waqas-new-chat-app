import {
  buildYouTubeThumbnail,
  formatVideoDuration,
  parseIsoDurationToSeconds,
  YouTubeVideoItem,
  YT_VIDEO_ID_RE,
} from '../src/lib/youtubeUtils';

interface CachedSearch {
  expiresAtMs: number;
  data: YouTubeSearchResponse;
}

export interface YouTubeSearchResponse {
  items: YouTubeVideoItem[];
  nextPageToken?: string;
  query: string;
  provider: 'youtube-data-api-v3';
}

export interface YouTubeServiceError extends Error {
  status: number;
  code: string;
  googleReason?: string;
}

interface GoogleErrorBody {
  error?: {
    code?: number;
    status?: string;
    message?: string;
    errors?: Array<{
      reason?: string;
      domain?: string;
      message?: string;
    }>;
  };
}

const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const searchCache = new Map<string, CachedSearch>();
const URDU_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

function createServiceError(
  message: string,
  status: number,
  code: string,
  googleReason?: string
): YouTubeServiceError {
  const err = new Error(message) as YouTubeServiceError;
  err.status = status;
  err.code = code;
  if (googleReason) err.googleReason = googleReason;
  return err;
}

function getYouTubeApiKey(): string {
  return (
    process.env.YOUTUBE_API_KEY ||
    process.env.YOUTUBE_DATA_API_KEY ||
    process.env.GOOGLE_YOUTUBE_API_KEY ||
    ''
  ).trim();
}

export function isYouTubeApiConfigured(): boolean {
  return Boolean(getYouTubeApiKey());
}

export function getYouTubeApiStatus() {
  const configured = isYouTubeApiConfigured();
  return {
    configured,
    provider: 'youtube-data-api-v3',
    playbackAvailable: true,
    searchAvailable: configured,
    missingEnvVar: configured ? null : 'YOUTUBE_API_KEY',
    message: configured
      ? 'Official YouTube Data API v3 key is configured on the server.'
      : 'YOUTUBE_API_KEY is not configured on the server. Add a valid Google Cloud API key with YouTube Data API v3 enabled to Railway Variables (or AI Studio Settings > Secrets) to enable keyword and channel search. Direct YouTube video URL/ID playback works immediately.',
  };
}

export function classifyGoogleYouTubeError(
  httpStatus: number,
  body: GoogleErrorBody,
  context: 'search' | 'video'
): YouTubeServiceError {
  const reason = body?.error?.errors?.[0]?.reason || '';
  const apiStatus = body?.error?.status || '';
  const rawMessage = (body?.error?.message || '').trim();
  const lowerMsg = rawMessage.toLowerCase();
  const lowerReason = reason.toLowerCase();

  // Quota & rate limit errors
  if (
    lowerReason === 'quotaexceeded' ||
    lowerReason === 'dailylimitexceeded' ||
    lowerReason === 'dailylimitexceededunreg' ||
    lowerReason === 'ratelimitexceeded' ||
    lowerReason === 'userratelimitexceeded' ||
    lowerMsg.includes('quota')
  ) {
    return createServiceError(
      rawMessage ||
        'YouTube Data API v3 daily quota has been exceeded. Wait until quota resets or increase quota in Google Cloud Console.',
      429,
      'youtube_quota_exceeded',
      reason || 'quotaExceeded'
    );
  }

  // API not enabled in Google Cloud project
  if (
    lowerReason === 'accessnotconfigured' ||
    lowerReason === 'servicedisabled' ||
    lowerMsg.includes('has not been used in project') ||
    lowerMsg.includes('is disabled') ||
    lowerMsg.includes('youtube data api v3 has not been used')
  ) {
    return createServiceError(
      rawMessage ||
        'YouTube Data API v3 is not enabled for this Google Cloud API key project. Enable "YouTube Data API v3" in Google Cloud Console > APIs & Services > Library.',
      503,
      'youtube_api_disabled',
      reason || 'accessNotConfigured'
    );
  }

  // Invalid / malformed API key
  if (
    lowerReason === 'keyinvalid' ||
    lowerReason === 'keyexpired' ||
    apiStatus === 'INVALID_ARGUMENT' ||
    lowerMsg.includes('api key not valid') ||
    lowerMsg.includes('api key expired')
  ) {
    return createServiceError(
      rawMessage ||
        'The configured YOUTUBE_API_KEY is invalid or expired. Verify the key in Google Cloud Console and update server environment variables.',
      503,
      'youtube_key_invalid',
      reason || 'keyInvalid'
    );
  }

  // API key restrictions (HTTP referrer / IP / API service restriction)
  if (
    lowerReason === 'iprefererblocked' ||
    lowerReason === 'forbidden' ||
    lowerMsg.includes('requests from referer') ||
    lowerMsg.includes('requests to this api youtube') ||
    lowerMsg.includes('api_key_service_blocked') ||
    lowerMsg.includes('api_key_http_referrer_blocked') ||
    lowerMsg.includes('api_key_ip_address_blocked')
  ) {
    return createServiceError(
      rawMessage ||
        'The configured YOUTUBE_API_KEY is blocked by Google Cloud restrictions (referrer, IP, or API restriction). For server-side usage, allow YouTube Data API v3 and remove browser HTTP referrer restrictions.',
      503,
      'youtube_key_restricted',
      reason || 'forbidden'
    );
  }

  if (httpStatus === 400) {
    return createServiceError(
      rawMessage || `YouTube rejected the ${context} request as invalid (HTTP 400).`,
      400,
      'invalid_query',
      reason || 'badRequest'
    );
  }

  return createServiceError(
    rawMessage || `YouTube ${context} failed with HTTP ${httpStatus}.`,
    httpStatus >= 400 && httpStatus < 600 ? httpStatus : 502,
    context === 'search' ? 'youtube_search_error' : 'youtube_video_error',
    reason || undefined
  );
}

function classifyNetworkFetchError(err: unknown, context: 'search' | 'video'): YouTubeServiceError {
  if (err && typeof err === 'object' && 'status' in err && 'code' in err) {
    return err as YouTubeServiceError;
  }
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  const name = e?.name || '';
  const msg = e?.message || '';
  const causeCode = e?.cause?.code || '';

  if (name === 'TimeoutError' || name === 'AbortError' || msg.toLowerCase().includes('timed out')) {
    return createServiceError(
      `Connection to YouTube Data API timed out during ${context}. Please check server internet connectivity and retry.`,
      504,
      'youtube_timeout'
    );
  }

  return createServiceError(
    `Network error contacting YouTube Data API during ${context}${causeCode ? ` (${causeCode})` : msg ? `: ${msg}` : '.'}`,
    502,
    'youtube_network_error'
  );
}

interface RawYtVideoResource {
  id?: string;
  snippet?: {
    title?: string;
    channelTitle?: string;
    channelId?: string;
    publishedAt?: string;
    thumbnails?: {
      high?: { url?: string };
      medium?: { url?: string };
      default?: { url?: string };
    };
  };
  contentDetails?: {
    duration?: string;
  };
  statistics?: {
    viewCount?: string;
  };
  status?: {
    embeddable?: boolean;
  };
}

function mapVideoResource(v: RawYtVideoResource): YouTubeVideoItem | null {
  const id = String(v.id || '').trim();
  if (!YT_VIDEO_ID_RE.test(id)) return null;
  const durationSeconds = parseIsoDurationToSeconds(v.contentDetails?.duration);
  const views = v.statistics?.viewCount ? Number(v.statistics.viewCount) : undefined;
  const thumb =
    v.snippet?.thumbnails?.high?.url ||
    v.snippet?.thumbnails?.medium?.url ||
    v.snippet?.thumbnails?.default?.url ||
    buildYouTubeThumbnail(id);

  return {
    videoId: id,
    title: String(v.snippet?.title || `YouTube Video (${id})`).slice(0, 200),
    channelTitle: String(v.snippet?.channelTitle || 'YouTube').slice(0, 120),
    channelId: v.snippet?.channelId ? String(v.snippet.channelId) : undefined,
    thumbnailUrl: thumb,
    durationSeconds,
    durationFormatted: durationSeconds > 0 ? formatVideoDuration(durationSeconds) : '',
    publishedAt: v.snippet?.publishedAt,
    viewCount: Number.isFinite(views) ? views : undefined,
    embeddable: v.status?.embeddable !== false,
  };
}

export async function searchYouTubeVideosOfficial(params: {
  query: string;
  pageToken?: string;
  maxResults?: number;
  languageHint?: string;
}): Promise<YouTubeSearchResponse> {
  const apiKey = getYouTubeApiKey();
  if (!apiKey) {
    throw createServiceError(
      'YouTube Data API v3 is not configured on the server (missing YOUTUBE_API_KEY). Add a valid Google Cloud API key with YouTube Data API v3 enabled in Railway Variables or AI Studio Settings > Secrets. Direct YouTube video URL/ID playback is already available.',
      503,
      'youtube_api_unconfigured'
    );
  }

  const q = params.query.trim().slice(0, 120);
  if (!q) {
    throw createServiceError('Please enter a search query.', 400, 'invalid_query');
  }

  const maxResults = Math.max(1, Math.min(20, Number(params.maxResults || 12) || 12));
  const pageToken = (params.pageToken || '').trim().slice(0, 64);
  const relevanceLanguage =
    URDU_SCRIPT_RE.test(q) || params.languageHint === 'ur' ? 'ur' : '';

  const cacheKey = `${q.toLowerCase()}|${pageToken}|${maxResults}|${relevanceLanguage}`;
  const cached = searchCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.data;
  }

  try {
    const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
    searchUrl.searchParams.set('part', 'snippet');
    searchUrl.searchParams.set('type', 'video');
    searchUrl.searchParams.set('videoEmbeddable', 'true');
    searchUrl.searchParams.set('safeSearch', 'moderate');
    searchUrl.searchParams.set('maxResults', String(maxResults));
    searchUrl.searchParams.set('q', q);
    if (relevanceLanguage) {
      searchUrl.searchParams.set('relevanceLanguage', relevanceLanguage);
    }
    if (pageToken) searchUrl.searchParams.set('pageToken', pageToken);
    searchUrl.searchParams.set('key', apiKey);

    const searchRes = await fetch(searchUrl.toString(), { signal: AbortSignal.timeout(12_000) });
    if (!searchRes.ok) {
      const body = (await searchRes.json().catch(() => ({}))) as GoogleErrorBody;
      throw classifyGoogleYouTubeError(searchRes.status, body, 'search');
    }

    const searchJson = (await searchRes.json()) as {
      items?: Array<{ id?: { videoId?: string } }>;
      nextPageToken?: string;
    };
    const videoIds = (searchJson.items || [])
      .map((item) => String(item.id?.videoId || '').trim())
      .filter((id) => YT_VIDEO_ID_RE.test(id));

    if (videoIds.length === 0) {
      const empty: YouTubeSearchResponse = {
        items: [],
        nextPageToken: searchJson.nextPageToken,
        query: q,
        provider: 'youtube-data-api-v3',
      };
      return empty;
    }

    const videosUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
    videosUrl.searchParams.set('part', 'snippet,contentDetails,status,statistics');
    videosUrl.searchParams.set('id', videoIds.join(','));
    videosUrl.searchParams.set('key', apiKey);

    const videosRes = await fetch(videosUrl.toString(), { signal: AbortSignal.timeout(12_000) });
    if (!videosRes.ok) {
      const body = (await videosRes.json().catch(() => ({}))) as GoogleErrorBody;
      throw classifyGoogleYouTubeError(videosRes.status, body, 'video');
    }

    const videosJson = (await videosRes.json()) as { items?: RawYtVideoResource[] };
    const byId = new Map<string, YouTubeVideoItem>();
    for (const raw of videosJson.items || []) {
      const mapped = mapVideoResource(raw);
      if (mapped) byId.set(mapped.videoId, mapped);
    }

    const ordered = videoIds
      .map((id) => byId.get(id))
      .filter((item): item is YouTubeVideoItem => Boolean(item));

    const response: YouTubeSearchResponse = {
      items: ordered,
      nextPageToken: searchJson.nextPageToken,
      query: q,
      provider: 'youtube-data-api-v3',
    };

    if (searchCache.size > 100) {
      const oldest = searchCache.keys().next().value;
      if (oldest) searchCache.delete(oldest);
    }
    searchCache.set(cacheKey, { expiresAtMs: Date.now() + SEARCH_CACHE_TTL_MS, data: response });
    return response;
  } catch (err) {
    throw classifyNetworkFetchError(err, 'search');
  }
}

export async function fetchYouTubeVideoById(videoId: string): Promise<YouTubeVideoItem> {
  if (!YT_VIDEO_ID_RE.test(videoId)) {
    throw createServiceError('Invalid YouTube video ID.', 400, 'invalid_query');
  }
  const apiKey = getYouTubeApiKey();
  if (!apiKey) {
    // Return official oEmbed metadata if publicly available (no scraping, official YouTube endpoint)
    try {
      const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(
        `https://www.youtube.com/watch?v=${videoId}`
      )}&format=json`;
      const res = await fetch(oembedUrl, { signal: AbortSignal.timeout(8_000) });
      if (res.ok) {
        const data = (await res.json()) as {
          title?: string;
          author_name?: string;
          thumbnail_url?: string;
        };
        return {
          videoId,
          title: String(data.title || `YouTube Video (${videoId})`).slice(0, 200),
          channelTitle: String(data.author_name || 'YouTube').slice(0, 120),
          thumbnailUrl: data.thumbnail_url || buildYouTubeThumbnail(videoId),
          durationSeconds: 0,
          durationFormatted: '',
          embeddable: true,
        };
      }
    } catch {
      // Fallback to basic metadata; real title/duration still loads from official IFrame API
    }
    return {
      videoId,
      title: `YouTube Video (${videoId})`,
      channelTitle: 'YouTube',
      thumbnailUrl: buildYouTubeThumbnail(videoId),
      durationSeconds: 0,
      durationFormatted: '',
      embeddable: true,
    };
  }

  try {
    const videosUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
    videosUrl.searchParams.set('part', 'snippet,contentDetails,status,statistics');
    videosUrl.searchParams.set('id', videoId);
    videosUrl.searchParams.set('key', apiKey);

    const res = await fetch(videosUrl.toString(), { signal: AbortSignal.timeout(12_000) });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as GoogleErrorBody;
      throw classifyGoogleYouTubeError(res.status, body, 'video');
    }
    const json = (await res.json()) as { items?: RawYtVideoResource[] };
    const mapped = json.items?.[0] ? mapVideoResource(json.items[0]) : null;
    if (!mapped) {
      throw createServiceError('YouTube video was not found or is private.', 404, 'video_not_found');
    }
    return mapped;
  } catch (err) {
    throw classifyNetworkFetchError(err, 'video');
  }
}
