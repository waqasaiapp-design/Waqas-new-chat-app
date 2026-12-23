export const BLOCKED_MUSIC_HOSTS = [
  'youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'googlevideo.com',
  'ytimg.com',
  'music.youtube.com',
  'vimeo.com',
  'tiktok.com',
  'instagram.com',
  'facebook.com',
  'fb.watch',
  'spotify.com',
  'open.spotify.com',
  'soundcloud.com',
  'music.apple.com',
  'itunes.apple.com',
  'deezer.com',
  'tidal.com',
  'netflix.com',
  'dailymotion.com',
  'twitch.tv',
] as const;

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  // IPv4 private / loopback / link-local ranges
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }

  // IPv6 unique local / link-local
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
    return true;
  }

  return false;
}

export function isBlockedProtectedMusicHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  return BLOCKED_MUSIC_HOSTS.some(
    (blocked) => normalized === blocked || normalized.endsWith(`.${blocked}`)
  );
}

export interface DirectMusicUrlValidation {
  ok: boolean;
  url?: string;
  reason?: string;
}

/**
 * Validates that a user-provided direct audio URL uses HTTPS, points to a public host,
 * and is NOT from YouTube or another protected/subscription media platform.
 */
export function isPermittedDirectMusicUrl(rawUrl: string): DirectMusicUrlValidation {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { ok: false, reason: 'Please paste a direct HTTPS audio URL.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Invalid URL format. Example: https://example.com/song.mp3' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Only secure HTTPS direct audio URLs are permitted.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URLs with embedded credentials are not allowed.' };
  }

  if (isBlockedProtectedMusicHost(parsed.hostname)) {
    return {
      ok: false,
      reason:
        'YouTube and protected streaming platform links are not allowed. Paste a legitimate direct audio file URL (.mp3, .m4a, .ogg, .wav, .aac, .flac).',
    };
  }

  if (isPrivateOrLocalHostname(parsed.hostname)) {
    return { ok: false, reason: 'Local or private network URLs are not permitted.' };
  }

  return { ok: true, url: parsed.toString() };
}

export function extractTrackTitleFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1] || parsed.hostname;
    const decoded = decodeURIComponent(last)
      .replace(/\.(mp3|m4a|ogg|opus|wav|aac|flac|webm)$/i, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return decoded.length > 0 ? decoded.slice(0, 120) : 'Direct Audio Track';
  } catch {
    return 'Direct Audio Track';
  }
}

export function formatMusicDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}
