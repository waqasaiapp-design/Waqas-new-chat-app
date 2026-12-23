import type { MusicTrack } from '../src/types/music';

export const AUDIUS_API_BASE = 'https://api.audius.co/v1';
export const AUDIUS_APP_NAME = 'WAQAS_CHAT';
export const AUDIUS_SOURCE_NAME = 'Audius Open Music';

const MAX_LIMIT = 30;
const DEFAULT_LIMIT = 20;
const FETCH_TIMEOUT_MS = 12_000;

interface AudiusArtworkMap {
  '150x150'?: string;
  '480x480'?: string;
  '1000x1000'?: string;
}

interface AudiusUser {
  name?: string;
  handle?: string;
}

export interface RawAudiusTrack {
  id?: string | number;
  title?: string;
  duration?: number;
  genre?: string;
  license?: string;
  permalink?: string;
  is_delete?: boolean;
  is_available?: boolean;
  is_streamable?: boolean;
  is_stream_gated?: boolean;
  stream_conditions?: unknown;
  user?: AudiusUser;
  artwork?: AudiusArtworkMap | null;
}

function sanitizeHttpsUrl(candidate: unknown): string | undefined {
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function buildAudiusStreamUrl(trackId: string): string {
  const safeId = encodeURIComponent(trackId.trim());
  return `${AUDIUS_API_BASE}/tracks/${safeId}/stream?app_name=${encodeURIComponent(AUDIUS_APP_NAME)}`;
}

/**
 * Strictly normalizes an Audius track while rejecting deleted, unavailable,
 * non-streamable, or stream-gated tracks.
 */
export function normalizeAudiusTrack(raw: RawAudiusTrack | null | undefined): MusicTrack | null {
  if (!raw || typeof raw !== 'object') return null;

  // Enforce legal / API playback availability rules
  if (raw.is_delete === true) return null;
  if (raw.is_available === false) return null;
  if (raw.is_streamable === false) return null;
  if (raw.is_stream_gated === true) return null;
  if (raw.stream_conditions !== null && raw.stream_conditions !== undefined) return null;

  const rawId = raw.id !== undefined && raw.id !== null ? String(raw.id).trim() : '';
  if (!rawId || !/^[A-Za-z0-9_-]{1,64}$/.test(rawId)) return null;

  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) return null;

  const artist =
    (typeof raw.user?.name === 'string' && raw.user.name.trim()) ||
    (typeof raw.user?.handle === 'string' && raw.user.handle.trim()) ||
    'Unknown Artist';

  const artistHandle =
    typeof raw.user?.handle === 'string' && raw.user.handle.trim()
      ? raw.user.handle.trim()
      : undefined;

  const durationSec =
    typeof raw.duration === 'number' && Number.isFinite(raw.duration) && raw.duration >= 0
      ? Math.round(raw.duration)
      : 0;

  const artworkUrl =
    sanitizeHttpsUrl(raw.artwork?.['480x480']) ||
    sanitizeHttpsUrl(raw.artwork?.['1000x1000']) ||
    sanitizeHttpsUrl(raw.artwork?.['150x150']);

  const permalinkPath =
    typeof raw.permalink === 'string' && raw.permalink.startsWith('/')
      ? raw.permalink
      : undefined;

  const streamUrl = buildAudiusStreamUrl(rawId);

  return {
    id: `audius:${rawId}`,
    title: title.slice(0, 180),
    artist: artist.slice(0, 140),
    artistHandle: artistHandle ? artistHandle.slice(0, 80) : undefined,
    artworkUrl,
    streamUrl,
    durationSec,
    genre: typeof raw.genre === 'string' && raw.genre.trim() ? raw.genre.trim().slice(0, 80) : undefined,
    license:
      typeof raw.license === 'string' && raw.license.trim() ? raw.license.trim().slice(0, 120) : undefined,
    permalink: permalinkPath ? `https://audius.co${permalinkPath}` : undefined,
    source: 'audius',
  };
}

function clampLimit(limit?: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit as number)));
}

async function fetchAudiusJson(url: string, fetchImpl: typeof fetch = fetch): Promise<{ data?: RawAudiusTrack[] }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'WAQAS-CHAT-MusicPlayer/1.0',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Audius API responded with HTTP ${response.status}.`);
    }

    const payload = (await response.json()) as { data?: unknown };
    if (!payload || !Array.isArray(payload.data)) {
      return { data: [] };
    }
    return { data: payload.data as RawAudiusTrack[] };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Music service request timed out. Please try again.');
    }
    throw err instanceof Error ? err : new Error('Failed to reach the music service.');
  } finally {
    clearTimeout(timeout);
  }
}

export async function searchFreeMusic(
  query: string,
  limit: number = DEFAULT_LIMIT,
  fetchImpl: typeof fetch = fetch
): Promise<MusicTrack[]> {
  const cleaned = String(query || '').trim();
  if (!cleaned) {
    return [];
  }
  const safeLimit = clampLimit(limit);
  const url = `${AUDIUS_API_BASE}/tracks/search?query=${encodeURIComponent(cleaned)}&app_name=${encodeURIComponent(
    AUDIUS_APP_NAME
  )}&limit=${safeLimit}`;

  const json = await fetchAudiusJson(url, fetchImpl);
  const tracks: MusicTrack[] = [];
  for (const item of json.data || []) {
    const normalized = normalizeAudiusTrack(item);
    if (normalized) tracks.push(normalized);
  }
  return tracks;
}

export async function fetchTrendingFreeMusic(
  limit: number = DEFAULT_LIMIT,
  fetchImpl: typeof fetch = fetch
): Promise<MusicTrack[]> {
  const safeLimit = clampLimit(limit);
  const url = `${AUDIUS_API_BASE}/tracks/trending?app_name=${encodeURIComponent(
    AUDIUS_APP_NAME
  )}&limit=${safeLimit}`;

  const json = await fetchAudiusJson(url, fetchImpl);
  const tracks: MusicTrack[] = [];
  for (const item of json.data || []) {
    const normalized = normalizeAudiusTrack(item);
    if (normalized) tracks.push(normalized);
  }
  return tracks;
}
