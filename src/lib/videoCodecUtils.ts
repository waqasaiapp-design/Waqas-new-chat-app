import {
  CodecSupportStatus,
  VideoContainerFormat,
  VideoFormatInspection,
  VideoQualityTier,
} from '../types/videoPlayer';

export const ACCEPTED_VIDEO_EXTENSIONS = [
  'mp4',
  'mkv',
  'avi',
  'mov',
  'webm',
  '3gp',
  'm4v',
  'ts',
  'mts',
  'm2ts',
  'ogv',
  'flv',
  'wmv',
];

export const VIDEO_PICKER_ACCEPT =
  'video/*,.mp4,.mkv,.avi,.mov,.webm,.3gp,.m4v,.ts,.mts,.m2ts,.ogv,.flv,.wmv';

export function getExtensionFromName(fileName: string): string {
  const clean = fileName.trim().toLowerCase();
  const idx = clean.lastIndexOf('.');
  if (idx === -1 || idx === clean.length - 1) return '';
  return clean.slice(idx + 1);
}

export function isLikelyVideoFile(fileName: string, mimeType?: string): boolean {
  const mime = (mimeType || '').toLowerCase();
  if (mime.startsWith('video/')) return true;
  if (mime === 'application/ogg' || mime === 'application/x-matroska') return true;
  const ext = getExtensionFromName(fileName);
  return ACCEPTED_VIDEO_EXTENSIONS.includes(ext);
}

export function classifyVideoQualityTier(width: number, height: number): VideoQualityTier {
  const longSide = Math.max(width, height);
  const shortSide = Math.min(width, height);
  if (longSide <= 0 || shortSide <= 0) return 'Unknown';
  if (longSide >= 7680 || shortSide >= 4320) return '8K+';
  if (longSide >= 3800 || shortSide >= 2100) return '4K';
  if (longSide >= 2500 || shortSide >= 1400) return '2K';
  if (longSide >= 1900 || shortSide >= 1060) return 'Full HD 1080p';
  if (longSide >= 1260 || shortSide >= 700) return 'HD 720p';
  return 'SD';
}

export function normalizeContainerFromExtOrMime(
  ext: string,
  mimeType: string
): VideoContainerFormat {
  const e = ext.toLowerCase();
  const m = mimeType.toLowerCase();
  if (e === 'mp4' || m === 'video/mp4') return 'mp4';
  if (e === 'm4v' || m === 'video/x-m4v') return 'm4v';
  if (e === 'mkv' || m === 'video/x-matroska') return 'mkv';
  if (e === 'webm' || m === 'video/webm') return 'webm';
  if (e === 'mov' || m === 'video/quicktime') return 'mov';
  if (e === 'avi' || m === 'video/x-msvideo' || m === 'video/avi') return 'avi';
  if (e === '3gp' || m === 'video/3gpp') return '3gp';
  if (e === 'ts' || e === 'mts' || e === 'm2ts' || m === 'video/mp2t') return 'ts';
  if (e === 'ogv' || m === 'video/ogg') return 'ogv';
  if (e === 'flv' || m === 'video/x-flv') return 'flv';
  if (e === 'wmv' || m === 'video/x-ms-wmv') return 'wmv';
  return 'unknown';
}

function containerToProbeMime(container: VideoContainerFormat, fallbackMime: string): string {
  switch (container) {
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'mov':
      return 'video/quicktime';
    case 'mkv':
      return 'video/x-matroska';
    case 'webm':
      return 'video/webm';
    case 'avi':
      return 'video/x-msvideo';
    case '3gp':
      return 'video/3gpp';
    case 'ts':
      return 'video/mp2t';
    case 'ogv':
      return 'video/ogg';
    case 'flv':
      return 'video/x-flv';
    case 'wmv':
      return 'video/x-ms-wmv';
    default:
      return fallbackMime || 'video/mp4';
  }
}

function bytesToLatin1(buf: Uint8Array): string {
  let out = '';
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    out += b >= 32 && b <= 126 ? String.fromCharCode(b) : ' ';
  }
  return out;
}

function detectContainerFromBytes(head: Uint8Array, fallback: VideoContainerFormat): VideoContainerFormat {
  if (head.length >= 12) {
    // ISO BMFF (MP4 / MOV / 3GP / M4V)
    if (head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
      const brand = String.fromCharCode(head[8], head[9], head[10], head[11]).toLowerCase();
      if (brand.startsWith('qt')) return 'mov';
      if (brand.startsWith('3gp') || brand.startsWith('3g2')) return '3gp';
      if (brand === 'm4v ') return 'm4v';
      return 'mp4';
    }
    // EBML header -> Matroska / WebM
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      const ascii = bytesToLatin1(head.slice(0, 128)).toLowerCase();
      if (ascii.includes('webm')) return 'webm';
      if (ascii.includes('matroska')) return 'mkv';
      return fallback === 'webm' ? 'webm' : 'mkv';
    }
    // RIFF ... AVI
    if (
      head[0] === 0x52 &&
      head[1] === 0x49 &&
      head[2] === 0x46 &&
      head[3] === 0x46 &&
      head[8] === 0x41 &&
      head[9] === 0x56 &&
      head[10] === 0x49
    ) {
      return 'avi';
    }
    // OggS
    if (head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53) {
      return 'ogv';
    }
    // FLV
    if (head[0] === 0x46 && head[1] === 0x4c && head[2] === 0x56 && head[3] === 0x01) {
      return 'flv';
    }
    // ASF / WMV GUID: 30 26 B2 75 8E 66 CF 11
    if (
      head[0] === 0x30 &&
      head[1] === 0x26 &&
      head[2] === 0xb2 &&
      head[3] === 0x75 &&
      head[4] === 0x8e &&
      head[5] === 0x66
    ) {
      return 'wmv';
    }
  }
  // MPEG-TS sync byte 0x47 every 188 bytes
  if (head.length >= 377 && head[0] === 0x47 && head[188] === 0x47 && head[376] === 0x47) {
    return 'ts';
  }
  return fallback;
}

function detectCodecsFromHeaderText(
  text: string,
  container: VideoContainerFormat
): { videoCodec: string; audioCodec: string; codecStringForProbe: string } {
  let videoCodec = 'Unknown';
  let audioCodec = 'Unknown';
  let videoProbe = '';
  let audioProbe = '';

  // Video codecs (ISO BMFF, Matroska CodecID, AVI FourCC, Ogg)
  if (text.includes('V_MPEGH/ISO/HEVC') || /\b(hev1|hvc1|HEVC)\b/.test(text)) {
    videoCodec = 'H.265 / HEVC';
    videoProbe = 'hev1.1.6.L93.B0';
  } else if (text.includes('V_MPEG4/ISO/AVC') || /\b(avc1|avc3|H264|h264|X264)\b/.test(text)) {
    videoCodec = 'H.264 / AVC';
    videoProbe = 'avc1.42E01E';
  } else if (text.includes('V_AV1') || /\bav01\b/.test(text)) {
    videoCodec = 'AV1';
    videoProbe = 'av01.0.04M.08';
  } else if (text.includes('V_VP9') || /\b(vp09|VP90)\b/.test(text)) {
    videoCodec = 'VP9';
    videoProbe = 'vp09.00.10.08';
  } else if (text.includes('V_VP8') || /\b(vp08|VP80)\b/.test(text)) {
    videoCodec = 'VP8';
    videoProbe = 'vp8';
  } else if (
    text.includes('V_MPEG4/ISO/ASP') ||
    /\b(mp4v|XVID|xvid|DIVX|DX50|FMP4)\b/.test(text)
  ) {
    videoCodec = 'MPEG-4 Part 2';
    videoProbe = 'mp4v.20.8';
  } else if (/\b(s263|h263|H263)\b/.test(text)) {
    videoCodec = 'H.263';
    videoProbe = 's263';
  } else if (text.includes('theora')) {
    videoCodec = 'Theora';
    videoProbe = 'theora';
  } else if (container === 'wmv' || /\bWMV[123]\b/.test(text)) {
    videoCodec = 'WMV / VC-1';
  } else if (container === 'flv') {
    videoCodec = 'Sorenson Spark / FLV';
  }

  // Audio codecs
  if (text.includes('A_EAC3') || text.includes('ec-3')) {
    audioCodec = 'E-AC3';
    audioProbe = 'ec-3';
  } else if (text.includes('A_AC3') || text.includes('ac-3')) {
    audioCodec = 'AC3';
    audioProbe = 'ac-3';
  } else if (text.includes('A_OPUS') || /\bOpus\b/.test(text)) {
    audioCodec = 'Opus';
    audioProbe = 'opus';
  } else if (text.includes('A_VORBIS') || text.includes('vorbis')) {
    audioCodec = 'Vorbis';
    audioProbe = 'vorbis';
  } else if (text.includes('A_FLAC') || text.includes('fLaC')) {
    audioCodec = 'FLAC';
    audioProbe = 'flac';
  } else if (text.includes('A_AAC') || /\bmp4a\b/.test(text)) {
    audioCodec = 'AAC';
    audioProbe = 'mp4a.40.2';
  } else if (text.includes('A_MPEG/L3') || text.includes('.mp3') || /\bmp3 \b/.test(text)) {
    audioCodec = 'MP3';
    audioProbe = 'mp3';
  } else if (text.includes('A_PCM') || /\b(sowt|twos|lpcm)\b/.test(text)) {
    audioCodec = 'WAV / PCM';
  }

  const codecs = [videoProbe, audioProbe].filter(Boolean).join(', ');
  return { videoCodec, audioCodec, codecStringForProbe: codecs };
}

export async function inspectVideoFormat(params: {
  blob?: Blob;
  fileName: string;
  mimeType?: string;
  width?: number;
  height?: number;
}): Promise<VideoFormatInspection> {
  const ext = getExtensionFromName(params.fileName);
  const initialMime = (params.mimeType || '').split(';')[0].trim().toLowerCase();
  let container = normalizeContainerFromExtOrMime(ext, initialMime);
  let detectedVideoCodec = 'Unknown';
  let detectedAudioCodec = 'Unknown';
  let codecProbe = '';

  if (params.blob && params.blob.size > 0) {
    try {
      const headLen = Math.min(65536, params.blob.size);
      const headBuf = new Uint8Array(await params.blob.slice(0, headLen).arrayBuffer());
      container = detectContainerFromBytes(headBuf, container);
      let scanText = bytesToLatin1(headBuf);

      // Many MP4 / MOV files store the `moov` atom (codec boxes) at the end of the file
      if (params.blob.size > headLen) {
        const tailStart = Math.max(headLen, params.blob.size - 65536);
        const tailBuf = new Uint8Array(await params.blob.slice(tailStart).arrayBuffer());
        scanText += ' ' + bytesToLatin1(tailBuf);
      }

      const detected = detectCodecsFromHeaderText(scanText, container);
      detectedVideoCodec = detected.videoCodec;
      detectedAudioCodec = detected.audioCodec;
      codecProbe = detected.codecStringForProbe;
    } catch {
      // Ignore header slice failure; rely on MIME & HTMLVideoElement check
    }
  }

  const baseMime = containerToProbeMime(container, initialMime);
  const fullMime = codecProbe ? `${baseMime}; codecs="${codecProbe}"` : baseMime;
  const mseSupported =
    typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function'
      ? MediaSource.isTypeSupported(fullMime) || MediaSource.isTypeSupported(baseMime)
      : false;

  let canPlayType: '' | 'maybe' | 'probably' = '';
  if (typeof document !== 'undefined') {
    const v = document.createElement('video');
    const exactPlay = v.canPlayType(fullMime);
    const containerPlay = v.canPlayType(baseMime);
    canPlayType = exactPlay || containerPlay;
  }

  let mcSupported: boolean | null = null;
  let mcSmooth: boolean | null = null;
  let mcPower: boolean | null = null;
  if (
    typeof navigator !== 'undefined' &&
    'mediaCapabilities' in navigator &&
    typeof navigator.mediaCapabilities?.decodingInfo === 'function' &&
    codecProbe
  ) {
    try {
      const info = await navigator.mediaCapabilities.decodingInfo({
        type: 'file',
        video: {
          contentType: fullMime,
          width: params.width && params.width > 0 ? params.width : 1920,
          height: params.height && params.height > 0 ? params.height : 1080,
          bitrate: 8_000_000,
          framerate: 30,
        },
      });
      mcSupported = info.supported;
      mcSmooth = info.smooth;
      mcPower = info.powerEfficient;
    } catch {
      // ignore invalid codec syntax in MediaCapabilities
    }
  }

  let status: CodecSupportStatus = 'unknown';
  let reason = '';

  if (container === 'flv' || container === 'wmv') {
    status = canPlayType === 'probably' ? 'supported' : 'unsupported';
    reason =
      status === 'unsupported'
        ? `${container.toUpperCase()} container and legacy proprietary codecs are not natively supported by web browsers.`
        : 'Browser reports playback support.';
  } else if (detectedAudioCodec === 'AC3' || detectedAudioCodec === 'E-AC3') {
    status = canPlayType === 'probably' && mcSupported !== false ? 'probably-supported' : 'unlikely';
    reason =
      'Dolby AC3 / E-AC3 audio is blocked by most web browsers due to patent/licensing limits (video may play silently or fail).';
  } else if (detectedVideoCodec === 'MPEG-4 Part 2' && container === 'avi') {
    status = canPlayType ? 'probably-supported' : 'unsupported';
    reason =
      status === 'unsupported'
        ? 'AVI with DivX/Xvid (MPEG-4 Part 2) is usually unsupported by browser HTML5 decoders.'
        : 'Container reports partial browser support.';
  } else if (detectedVideoCodec === 'H.265 / HEVC') {
    if (mcSupported === true || canPlayType === 'probably') {
      status = 'supported';
      reason = 'Device hardware/browser reports H.265 (HEVC) decoding support.';
    } else {
      status = 'unlikely';
      reason =
        'H.265 / HEVC depends on device hardware & browser OS support; some Chromium/Linux/older Android builds lack HEVC decoding.';
    }
  } else if (canPlayType === 'probably' || mcSupported === true) {
    status = 'supported';
    reason = 'Container and detected codecs are natively supported by this browser.';
  } else if (canPlayType === 'maybe') {
    status = 'probably-supported';
    reason =
      container === 'mkv'
        ? 'Matroska (MKV) plays in Chromium/Android when tracks use H.264/VP9/AV1 + AAC/Opus/MP3.'
        : 'Container is recognized; actual playability depends on internal stream codecs.';
  } else {
    status = 'unlikely';
    reason = `Browser did not report native support for ${baseMime}${codecProbe ? ` (${codecProbe})` : ''}.`;
  }

  return {
    container,
    extension: ext,
    mimeType: fullMime,
    detectedVideoCodec,
    detectedAudioCodec,
    canPlayType,
    mseSupported,
    mediaCapabilitiesSupported: mcSupported,
    mediaCapabilitiesSmooth: mcSmooth,
    mediaCapabilitiesPowerEfficient: mcPower,
    status,
    reason,
  };
}

export function describeMediaError(err: MediaError | null, inspection?: VideoFormatInspection | null): string {
  const codecHint = inspection
    ? ` [Container: ${inspection.container.toUpperCase()}, Video: ${inspection.detectedVideoCodec}, Audio: ${inspection.detectedAudioCodec}]`
    : '';
  if (!err) {
    return `Playback failed.${codecHint}`;
  }
  switch (err.code) {
    case MediaError.MEDIA_ERR_ABORTED:
      return `Playback was aborted before completion.${codecHint}`;
    case MediaError.MEDIA_ERR_NETWORK:
      return `Network error interrupted streaming this video.${codecHint}`;
    case MediaError.MEDIA_ERR_DECODE:
      return `Video decoding failed — the stream codec or bitrate exceeds this browser's decoder support.${codecHint}`;
    case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
      return `Format or codec not supported by this browser/device.${codecHint}${
        inspection?.reason ? ` ${inspection.reason}` : ''
      }`;
    default:
      return `Unexpected playback error (code ${err.code}).${codecHint}`;
  }
}
