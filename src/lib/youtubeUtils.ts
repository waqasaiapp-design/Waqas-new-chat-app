export interface YouTubeVideoItem {
  videoId: string;
  title: string;
  channelTitle: string;
  channelId?: string;
  thumbnailUrl: string;
  durationSeconds: number;
  durationFormatted: string;
  publishedAt?: string;
  viewCount?: number;
  embeddable: boolean;
}

export interface YouTubeHistoryItem extends YouTubeVideoItem {
  lastPositionSec: number;
  playedAtMs: number;
}

export interface YouTubePlaylist {
  id: string;
  name: string;
  videos: YouTubeVideoItem[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface YouTubeLibraryState {
  history: YouTubeHistoryItem[];
  favorites: YouTubeVideoItem[];
  playlists: YouTubePlaylist[];
}

export const YT_VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

/** Extracts a strictly validated 11-character YouTube video ID from a URL or raw ID. */
export function extractYouTubeVideoId(input: string): string | null {
  const raw = (input || '').trim();
  if (!raw) return null;
  if (YT_VIDEO_ID_RE.test(raw)) return raw;

  try {
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');

    if (host === 'youtu.be') {
      const candidate = parsed.pathname.split('/').filter(Boolean)[0] || '';
      return YT_VIDEO_ID_RE.test(candidate) ? candidate : null;
    }

    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      const vParam = parsed.searchParams.get('v');
      if (vParam && YT_VIDEO_ID_RE.test(vParam)) return vParam;

      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live' || parts[0] === 'v')) {
        return YT_VIDEO_ID_RE.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Parses ISO-8601 duration strings returned by YouTube Data API v3 (e.g. PT1H4M12S). */
export function parseIsoDurationToSeconds(iso?: string): number {
  if (!iso || typeof iso !== 'string') return 0;
  const match = iso.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!match) return 0;
  const days = Number(match[1] || 0);
  const hours = Number(match[2] || 0);
  const minutes = Number(match[3] || 0);
  const seconds = Number(match[4] || 0);
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

export function formatVideoDuration(totalSec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSec) ? totalSec : 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatViewCount(views?: number): string {
  if (typeof views !== 'number' || !Number.isFinite(views) || views < 0) return '';
  if (views >= 1_000_000_000) return `${(views / 1_000_000_000).toFixed(1)}B`;
  if (views >= 1_000_000) return `${(views / 1_000_000).toFixed(1)}M`;
  if (views >= 1_000) return `${(views / 1_000).toFixed(1)}K`;
  return String(Math.floor(views));
}

export function buildYouTubeThumbnail(videoId: string): string {
  if (!YT_VIDEO_ID_RE.test(videoId)) return '';
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

export function buildSafeYouTubeWatchUrl(videoId: string): string {
  if (!YT_VIDEO_ID_RE.test(videoId)) return 'https://www.youtube.com';
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

// Per-user local library storage (zero changes to existing Firestore schema)
function libraryStorageKey(uid: string): string {
  return `waqas_yt_library_${uid || 'guest'}`;
}

export function loadYouTubeLibrary(uid: string): YouTubeLibraryState {
  try {
    const raw = localStorage.getItem(libraryStorageKey(uid));
    if (!raw) return { history: [], favorites: [], playlists: [] };
    const parsed = JSON.parse(raw) as Partial<YouTubeLibraryState>;
    return {
      history: Array.isArray(parsed.history) ? parsed.history.slice(0, 100) : [],
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites.slice(0, 200) : [],
      playlists: Array.isArray(parsed.playlists) ? parsed.playlists.slice(0, 50) : [],
    };
  } catch {
    return { history: [], favorites: [], playlists: [] };
  }
}

export function saveYouTubeLibrary(uid: string, state: YouTubeLibraryState): void {
  try {
    localStorage.setItem(
      libraryStorageKey(uid),
      JSON.stringify({
        history: state.history.slice(0, 100),
        favorites: state.favorites.slice(0, 200),
        playlists: state.playlists.slice(0, 50),
      })
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function upsertHistoryItem(
  state: YouTubeLibraryState,
  video: YouTubeVideoItem,
  lastPositionSec = 0
): YouTubeLibraryState {
  const existing = state.history.find((h) => h.videoId === video.videoId);
  const entry: YouTubeHistoryItem = {
    ...existing,
    ...video,
    title: video.title && !video.title.startsWith('YouTube Video (') ? video.title : existing?.title || video.title,
    channelTitle:
      video.channelTitle && video.channelTitle !== 'YouTube'
        ? video.channelTitle
        : existing?.channelTitle || video.channelTitle,
    durationSeconds: video.durationSeconds || existing?.durationSeconds || 0,
    durationFormatted:
      video.durationSeconds > 0
        ? formatVideoDuration(video.durationSeconds)
        : existing?.durationFormatted || video.durationFormatted,
    lastPositionSec: lastPositionSec > 0 ? Math.floor(lastPositionSec) : existing?.lastPositionSec || 0,
    playedAtMs: Date.now(),
  };
  return {
    ...state,
    history: [entry, ...state.history.filter((h) => h.videoId !== video.videoId)].slice(0, 100),
  };
}
