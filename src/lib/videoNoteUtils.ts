export const VIDEO_NOTE_MAX_SECONDS = 60;
export const VIDEO_NOTE_PREFIX = 'video-note-';

export function isVideoNoteMessage(msg: { type?: string; mediaName?: string }): boolean {
  return (
    msg.type === 'video' &&
    typeof msg.mediaName === 'string' &&
    msg.mediaName.startsWith(VIDEO_NOTE_PREFIX)
  );
}

export function normalizeVideoMime(rawMime: string, fallbackExt = 'webm'): string {
  const base = (rawMime || '').split(';')[0].trim().toLowerCase();
  if (base === 'video/mp4' || base === 'video/webm' || base === 'video/quicktime' || base === 'video/3gpp') {
    return base;
  }
  return fallbackExt === 'mp4' ? 'video/mp4' : 'video/webm';
}

export function extensionForVideoMime(rawMime: string): 'mp4' | 'webm' {
  const base = (rawMime || '').split(';')[0].trim().toLowerCase();
  if (base.includes('mp4') || base.includes('quicktime')) return 'mp4';
  return 'webm';
}

export function buildVideoNoteFilename(rawMime: string, nowMs = Date.now()): string {
  const ext = extensionForVideoMime(rawMime);
  return `${VIDEO_NOTE_PREFIX}${nowMs}.${ext}`;
}

export function formatVideoNoteDuration(sec?: number): string {
  const safe = Number.isFinite(sec) && (sec as number) > 0 ? Math.floor(sec as number) : 0;
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${mins}:${rem < 10 ? '0' : ''}${rem}`;
}

/**
 * Generates a square JPEG thumbnail URL for Cloudinary-hosted video notes.
 * Strips existing delivery codec transforms so the poster transform does not conflict.
 */
export function videoNotePosterUrl(url?: string): string {
  if (!url) return '';
  if (!url.startsWith('https://res.cloudinary.com/') || !url.includes('/video/upload/')) {
    return '';
  }
  return url
    .replace('/video/upload/f_mp4,vc_h264/', '/video/upload/')
    .replace('/video/upload/', '/video/upload/so_0,w_480,h_480,c_fill,f_jpg/')
    .replace(/\.[a-z0-9]+(\?.*)?$/i, '.jpg');
}

export function supportsVideoNoteRecording(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') &&
    typeof MediaRecorder !== 'undefined'
  );
}

export function pickSupportedVideoNoteMime(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isApple = /iPad|iPhone|iPod|Safari/i.test(ua) && !/Chrome|Android/i.test(ua);

  const candidates = isApple
    ? [
        'video/mp4;codecs=avc1,mp4a.40.2',
        'video/mp4',
        'video/webm;codecs=vp8,opus',
        'video/webm',
      ]
    : [
        'video/webm;codecs=vp8,opus',
        'video/webm;codecs=vp9,opus',
        'video/webm',
        'video/mp4;codecs=avc1,mp4a.40.2',
        'video/mp4',
      ];

  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // ignore invalid candidate checks
    }
  }
  return '';
}

export function mapCameraPermissionError(err: unknown): string {
  const name = (err as { name?: string })?.name || '';
  const msg = ((err as { message?: string })?.message || '').toLowerCase();
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || msg.includes('permission')) {
    return 'Camera or microphone permission was denied. Please allow access in your browser/app settings and try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No camera or microphone was found on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Camera or microphone is already in use by another app. Close it and try again.';
  }
  if (name === 'OverconstrainedError') {
    return 'The selected camera is unavailable on this device. Switching to the default camera.';
  }
  return 'Could not start camera recording. Please check permissions and try again.';
}
