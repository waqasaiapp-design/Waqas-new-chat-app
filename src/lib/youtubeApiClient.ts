import { auth, ensureFreshVerifiedToken } from './firebase';
import type { YouTubeVideoItem } from './youtubeUtils';

export interface YouTubeApiStatus {
  configured: boolean;
  provider: string;
  playbackAvailable: boolean;
  searchAvailable: boolean;
  missingEnvVar?: string | null;
  message: string;
}

export interface YouTubeSearchResult {
  items: YouTubeVideoItem[];
  nextPageToken?: string;
  query: string;
  provider: string;
}

export class YouTubeApiClientError extends Error {
  status: number;
  code: string;
  reason?: string;

  constructor(message: string, status: number, code: string, reason?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

interface ApiErrorPayload {
  ok?: boolean;
  message?: string;
  error?: string;
  code?: string;
  reason?: string;
}

async function getAuthHeaders(forceRefresh = false): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new YouTubeApiClientError(
      'Please sign in to WAQAS CHAT before searching YouTube.',
      401,
      'unauthorized'
    );
  }
  await ensureFreshVerifiedToken(user);
  const token = await user.getIdToken(forceRefresh);
  if (!token) {
    throw new YouTubeApiClientError(
      'Could not obtain a valid login token. Please sign out and sign in again.',
      401,
      'unauthorized'
    );
  }
  return {
    Authorization: `Bearer ${token}`,
  };
}

function mapClientErrorCode(status: number, code?: string): string {
  if (code) return code;
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  if (status === 504) return 'youtube_timeout';
  if (status === 503) return 'youtube_api_unconfigured';
  return 'search_error';
}

async function fetchJsonWithAuthRetry<T>(url: string, fallbackMessage: string): Promise<T> {
  let headers: Record<string, string>;
  try {
    headers = await getAuthHeaders(false);
  } catch (err) {
    if (err instanceof YouTubeApiClientError) throw err;
    throw new YouTubeApiClientError(
      err instanceof Error ? err.message : 'Authentication check failed.',
      401,
      'unauthorized'
    );
  }

  let res: Response;
  try {
    res = await fetch(url, { headers, cache: 'no-store' });
  } catch (err) {
    throw new YouTubeApiClientError(
      err instanceof Error
        ? `Network error contacting server: ${err.message}`
        : 'Network error contacting server. Please check your internet connection.',
      0,
      'network_error'
    );
  }

  // Retry once with a force-refreshed Firebase ID token if token expired server-side
  if (res.status === 401 && auth.currentUser) {
    try {
      const freshHeaders = await getAuthHeaders(true);
      res = await fetch(url, { headers: freshHeaders, cache: 'no-store' });
    } catch {
      // Fall through to report the original 401 response clearly
    }
  }

  const rawText = await res.text().catch(() => '');
  let data: (T & ApiErrorPayload) | null = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText) as T & ApiErrorPayload;
    } catch {
      data = null;
    }
  }

  if (!res.ok || !data || data.ok === false) {
    const serverMessage = (data?.message || data?.error || '').trim();
    const code = mapClientErrorCode(res.status, data?.code);
    const derivedMessage =
      serverMessage ||
      (res.status === 401
        ? 'Authentication expired or invalid (HTTP 401). Please sign in again.'
        : res.status === 403
          ? 'Email verification is required to access YouTube search (HTTP 403).'
          : res.status === 429
            ? 'Too many requests or YouTube API quota reached (HTTP 429).'
            : `${fallbackMessage} (HTTP ${res.status})`);
    throw new YouTubeApiClientError(derivedMessage, res.status, code, data?.reason);
  }

  return data;
}

export async function fetchYouTubeApiStatus(): Promise<YouTubeApiStatus> {
  const data = await fetchJsonWithAuthRetry<Partial<YouTubeApiStatus>>(
    '/api/youtube/status',
    'Could not check YouTube API status'
  );
  return {
    configured: Boolean(data.configured),
    provider: data.provider || 'youtube-data-api-v3',
    playbackAvailable: data.playbackAvailable !== false,
    searchAvailable: Boolean(data.searchAvailable),
    missingEnvVar: data.missingEnvVar ?? null,
    message: data.message || '',
  };
}

export async function searchYouTubeVideos(params: {
  query: string;
  pageToken?: string;
  maxResults?: number;
  languageHint?: string;
}): Promise<YouTubeSearchResult> {
  const qs = new URLSearchParams({
    q: params.query.trim(),
    maxResults: String(params.maxResults || 12),
  });
  if (params.pageToken) qs.set('pageToken', params.pageToken);
  if (params.languageHint) qs.set('lang', params.languageHint);

  const data = await fetchJsonWithAuthRetry<Partial<YouTubeSearchResult>>(
    `/api/youtube/search?${qs.toString()}`,
    'YouTube search request failed'
  );
  return {
    items: Array.isArray(data.items) ? data.items : [],
    nextPageToken: data.nextPageToken,
    query: data.query || params.query,
    provider: data.provider || 'youtube-data-api-v3',
  };
}

export async function fetchYouTubeVideoDetails(videoId: string): Promise<YouTubeVideoItem> {
  const data = await fetchJsonWithAuthRetry<{ video?: YouTubeVideoItem }>(
    `/api/youtube/video/${encodeURIComponent(videoId)}`,
    'Could not load YouTube video details'
  );
  if (!data.video) {
    throw new YouTubeApiClientError(
      'YouTube video details were empty.',
      404,
      'video_not_found'
    );
  }
  return data.video;
}
