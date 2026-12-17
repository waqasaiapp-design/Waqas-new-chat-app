import { getExtensionFromName } from './videoCodecUtils';

export const ACCEPTED_AUDIO_EXTENSIONS = [
  'mp3',
  'm4a',
  'aac',
  'wav',
  'ogg',
  'opus',
  'flac',
  'wma',
  'weba',
  'mka',
  'amr',
  '3ga',
];

export const AUDIO_PICKER_ACCEPT =
  'audio/*,.mp3,.m4a,.aac,.wav,.ogg,.opus,.flac,.wma,.weba,.mka,.amr,.3ga';

export function isLikelyAudioFile(fileName: string, mimeType?: string): boolean {
  const mime = (mimeType || '').toLowerCase();
  if (mime.startsWith('audio/')) return true;
  if (mime === 'application/x-flac') return true;
  const ext = getExtensionFromName(fileName);
  return ACCEPTED_AUDIO_EXTENSIONS.includes(ext);
}

export function inferAudioMimeType(fileName: string, explicitMime?: string): string {
  const m = (explicitMime || '').split(';')[0].trim().toLowerCase();
  if (m && m.startsWith('audio/')) return m;
  const ext = getExtensionFromName(fileName);
  switch (ext) {
    case 'mp3':
      return 'audio/mpeg';
    case 'm4a':
    case 'aac':
      return 'audio/mp4';
    case 'wav':
      return 'audio/wav';
    case 'ogg':
      return 'audio/ogg';
    case 'opus':
      return 'audio/opus';
    case 'flac':
      return 'audio/flac';
    case 'wma':
      return 'audio/x-ms-wma';
    case 'weba':
      return 'audio/webm';
    default:
      return 'audio/mpeg';
  }
}

export function checkAudioBrowserPlayability(
  fileName: string,
  mimeType?: string
): { supported: boolean; reason?: string } {
  const ext = getExtensionFromName(fileName);
  const mime = inferAudioMimeType(fileName, mimeType);
  if (typeof document === 'undefined') return { supported: true };
  const audio = document.createElement('audio');
  const can = audio.canPlayType(mime);
  if (can === 'probably' || can === 'maybe') {
    return { supported: true };
  }
  if (ext === 'wma') {
    return {
      supported: false,
      reason:
        'WMA (Windows Media Audio) is proprietary and not supported by most Chrome/Android web browsers without native decoding.',
    };
  }
  return {
    supported: false,
    reason: `This browser reported limited native support for ${ext.toUpperCase() || mime}.`,
  };
}

function decodeTextBytes(bytes: Uint8Array, encodingByte: number): string {
  try {
    if (encodingByte === 1 || encodingByte === 2) {
      // UTF-16 with or without BOM
      const isUtf16BE =
        encodingByte === 2 || (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff);
      const decoder = new TextDecoder(isUtf16BE ? 'utf-16be' : 'utf-16le');
      const offset =
        bytes.length >= 2 &&
        ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
          ? 2
          : 0;
      return decoder.decode(bytes.subarray(offset)).split('\0')[0].trim();
    }
    if (encodingByte === 3) {
      return new TextDecoder('utf-8').decode(bytes).split('\0')[0].trim();
    }
    // ISO-8859-1 fallback
    return new TextDecoder('iso-8859-1').decode(bytes).split('\0')[0].trim();
  } catch {
    return '';
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, i + chunk);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function parseId3v2(buf: Uint8Array): {
  title?: string;
  artist?: string;
  album?: string;
  artworkDataUrl?: string;
} {
  if (buf.length < 10 || buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) {
    return {};
  }
  const majorVer = buf[3];
  const flags = buf[5];
  const tagSize =
    ((buf[6] & 0x7f) << 21) |
    ((buf[7] & 0x7f) << 14) |
    ((buf[8] & 0x7f) << 7) |
    (buf[9] & 0x7f);

  let pos = 10;
  if ((flags & 0x40) !== 0 && pos + 4 <= buf.length) {
    const extSize =
      majorVer === 4
        ? ((buf[pos] & 0x7f) << 21) |
          ((buf[pos + 1] & 0x7f) << 14) |
          ((buf[pos + 2] & 0x7f) << 7) |
          (buf[pos + 3] & 0x7f)
        : (buf[pos] << 24) | (buf[pos + 1] << 16) | (buf[pos + 2] << 8) | buf[pos + 3];
    pos += extSize;
  }

  const end = Math.min(buf.length, 10 + tagSize);
  let title: string | undefined;
  let artist: string | undefined;
  let album: string | undefined;
  let artworkDataUrl: string | undefined;

  while (pos + 10 <= end && majorVer >= 3) {
    const frameId = String.fromCharCode(buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]);
    if (!/^[A-Z0-9]{4}$/.test(frameId)) break;

    const frameSize =
      majorVer === 4
        ? ((buf[pos + 4] & 0x7f) << 21) |
          ((buf[pos + 5] & 0x7f) << 14) |
          ((buf[pos + 6] & 0x7f) << 7) |
          (buf[pos + 7] & 0x7f)
        : ((buf[pos + 4] << 24) >>> 0) + (buf[pos + 5] << 16) + (buf[pos + 6] << 8) + buf[pos + 7];

    pos += 10;
    if (frameSize <= 0 || pos + frameSize > buf.length) break;

    const payload = buf.subarray(pos, pos + frameSize);
    pos += frameSize;

    if (frameId === 'TIT2' && payload.length > 1) {
      title = decodeTextBytes(payload.subarray(1), payload[0]) || title;
    } else if ((frameId === 'TPE1' || frameId === 'TPE2') && payload.length > 1 && !artist) {
      artist = decodeTextBytes(payload.subarray(1), payload[0]) || artist;
    } else if (frameId === 'TALB' && payload.length > 1) {
      album = decodeTextBytes(payload.subarray(1), payload[0]) || album;
    } else if (frameId === 'APIC' && !artworkDataUrl && payload.length > 16) {
      const encoding = payload[0];
      let cursor = 1;
      let mime = '';
      while (cursor < payload.length && payload[cursor] !== 0) {
        mime += String.fromCharCode(payload[cursor]);
        cursor += 1;
      }
      cursor += 1; // skip null
      cursor += 1; // skip picture type byte
      // Skip description null terminator
      if (encoding === 1 || encoding === 2) {
        while (cursor + 1 < payload.length) {
          if (payload[cursor] === 0 && payload[cursor + 1] === 0) {
            cursor += 2;
            break;
          }
          cursor += 2;
        }
      } else {
        while (cursor < payload.length && payload[cursor] !== 0) {
          cursor += 1;
        }
        cursor += 1;
      }

      if (cursor < payload.length) {
        const imgBytes = payload.subarray(cursor);
        if (imgBytes.length > 64 && imgBytes.length <= 1_500_000) {
          const cleanMime = mime.includes('/') ? mime : 'image/jpeg';
          try {
            artworkDataUrl = `data:${cleanMime};base64,${uint8ToBase64(imgBytes)}`;
          } catch {
            // ignore corrupted image payload
          }
        }
      }
    }
  }

  return { title, artist, album, artworkDataUrl };
}

function readU32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) >>> 0) +
    (buf[offset + 1] << 16) +
    (buf[offset + 2] << 8) +
    buf[offset + 3]
  );
}

function parseMp4Ilst(buf: Uint8Array): {
  title?: string;
  artist?: string;
  album?: string;
  artworkDataUrl?: string;
} {
  // Scan ISO BMFF atoms in head buffer for \xa9nam, \xa9ART, \xa9alb, covr
  const len = buf.length;
  if (len < 16 || buf[4] !== 0x66 || buf[5] !== 0x74 || buf[6] !== 0x79 || buf[7] !== 0x70) {
    return {};
  }

  let title: string | undefined;
  let artist: string | undefined;
  let album: string | undefined;
  let artworkDataUrl: string | undefined;

  const decoder = new TextDecoder('utf-8');
  for (let i = 0; i + 24 < len; i += 1) {
    const isNam = buf[i] === 0xa9 && buf[i + 1] === 0x6e && buf[i + 2] === 0x61 && buf[i + 3] === 0x6d;
    const isArt = buf[i] === 0xa9 && buf[i + 1] === 0x41 && buf[i + 2] === 0x52 && buf[i + 3] === 0x54;
    const isAlb = buf[i] === 0xa9 && buf[i + 1] === 0x61 && buf[i + 2] === 0x6c && buf[i + 3] === 0x62;
    const isCovr = buf[i] === 0x63 && buf[i + 1] === 0x6f && buf[i + 2] === 0x76 && buf[i + 3] === 0x72;

    if (!isNam && !isArt && !isAlb && !isCovr) continue;
    if (i < 4) continue;

    const atomSize = readU32BE(buf, i - 4);
    if (atomSize < 16 || i - 4 + atomSize > len) continue;

    // Look for 'data' sub-atom inside this ilst item
    const atomEnd = i - 4 + atomSize;
    for (let j = i + 4; j + 16 < atomEnd; j += 1) {
      if (
        buf[j + 4] === 0x64 &&
        buf[j + 5] === 0x61 &&
        buf[j + 6] === 0x74 &&
        buf[j + 7] === 0x61
      ) {
        const dataAtomSize = readU32BE(buf, j);
        if (dataAtomSize <= 16 || j + dataAtomSize > atomEnd) break;
        const typeIndicator = readU32BE(buf, j + 8);
        const valueBytes = buf.subarray(j + 16, j + dataAtomSize);

        if (isNam && !title && (typeIndicator === 1 || typeIndicator === 0)) {
          title = decoder.decode(valueBytes).trim();
        } else if (isArt && !artist && (typeIndicator === 1 || typeIndicator === 0)) {
          artist = decoder.decode(valueBytes).trim();
        } else if (isAlb && !album && (typeIndicator === 1 || typeIndicator === 0)) {
          album = decoder.decode(valueBytes).trim();
        } else if (isCovr && !artworkDataUrl && valueBytes.length > 64 && valueBytes.length <= 1_500_000) {
          const mime = typeIndicator === 14 ? 'image/png' : 'image/jpeg';
          try {
            artworkDataUrl = `data:${mime};base64,${uint8ToBase64(valueBytes)}`;
          } catch {
            // ignore
          }
        }
        break;
      }
    }
  }

  return { title, artist, album, artworkDataUrl };
}

export async function extractAudioTagsAndArtwork(
  blob: Blob
): Promise<{
  title?: string;
  artist?: string;
  album?: string;
  artworkDataUrl: string;
}> {
  try {
    // Only inspect up to first 600KB to keep memory instant even on large FLAC/WAV files
    const sliceLen = Math.min(600 * 1024, blob.size);
    const head = new Uint8Array(await blob.slice(0, sliceLen).arrayBuffer());

    const id3 = parseId3v2(head);
    if (id3.title || id3.artist || id3.album || id3.artworkDataUrl) {
      return {
        title: id3.title,
        artist: id3.artist,
        album: id3.album,
        artworkDataUrl: id3.artworkDataUrl || '',
      };
    }

    const mp4 = parseMp4Ilst(head);
    if (mp4.title || mp4.artist || mp4.album || mp4.artworkDataUrl) {
      return {
        title: mp4.title,
        artist: mp4.artist,
        album: mp4.album,
        artworkDataUrl: mp4.artworkDataUrl || '',
      };
    }

    return { artworkDataUrl: '' };
  } catch {
    return { artworkDataUrl: '' };
  }
}

export async function probeAudioDurationSec(source: File | Blob | string): Promise<number> {
  if (typeof document === 'undefined') return 0;
  const isObjUrl = typeof source !== 'string';
  const srcUrl = isObjUrl ? URL.createObjectURL(source) : source;
  const audio = document.createElement('audio');
  audio.preload = 'metadata';

  return new Promise((resolve) => {
    let settled = false;
    const finish = (sec: number) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      audio.removeAttribute('src');
      audio.load();
      if (isObjUrl) URL.revokeObjectURL(srcUrl);
      resolve(sec);
    };

    const timer = window.setTimeout(() => finish(0), 4000);
    audio.onloadedmetadata = () => {
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
      finish(dur);
    };
    audio.onerror = () => finish(0);
    audio.src = srcUrl;
  });
}
