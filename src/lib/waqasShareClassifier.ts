import { isLikelyAudioFile, inferAudioMimeType } from './audioMetadataUtils';
import { isLikelyImageFile } from './photoGalleryStore';
import { getExtensionFromName, isLikelyVideoFile } from './videoCodecUtils';
import { ShareDiscoveredItem, ShareItemKind, ShareSubcategory } from '../types/waqasShare';

export const ACCEPTED_DOCUMENT_EXTENSIONS = [
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'csv',
  'ods',
  'odt',
  'ppt',
  'pptx',
  'odp',
  'txt',
  'md',
  'rtf',
  'log',
  'json',
  'xml',
  'epub',
];

export const ACCEPTED_ARCHIVE_EXTENSIONS = [
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'bz2',
  'xz',
];

export const ACCEPTED_APK_EXTENSIONS = ['apk', 'xapk', 'apks', 'apkm', 'aab'];

export const SHARE_PICKER_ACCEPTS = {
  photos: 'image/*,.jpg,.jpeg,.png,.webp,.gif,.heic,.heif,.avif,.bmp',
  videos: 'video/*,.mp4,.mkv,.avi,.mov,.webm,.3gp,.m4v,.ts,.mts,.m2ts,.ogv,.flv,.wmv',
  audio: 'audio/*,.mp3,.m4a,.aac,.wav,.ogg,.opus,.flac,.wma,.weba,.mka,.amr,.3ga',
  documents:
    '.pdf,.doc,.docx,.xls,.xlsx,.csv,.ods,.odt,.ppt,.pptx,.odp,.txt,.md,.rtf,.log,.json,.xml,.epub,.zip,.rar,.7z,.tar,.gz,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/zip,application/x-rar-compressed,text/plain',
  apk: '.apk,.xapk,.apks,.apkm,.aab,application/vnd.android.package-archive',
  all: '*/*',
} as const;

const SKIPPED_SEGMENT_SET = new Set([
  '.thumbnails',
  '.trash',
  '.trashed',
  '.cache',
  '.git',
  'node_modules',
  '.android',
  '.Statuses',
]);

/**
 * Skips restricted OS/system cache directories while preserving WhatsApp Media, Camera, Downloads, etc.
 */
export function shouldSkipRestrictedFolder(folderPath: string): boolean {
  const normalized = (folderPath || '').replace(/\\/g, '/').toLowerCase().trim();
  if (!normalized) return false;
  const wrapped = `/${normalized.replace(/^\/+|\/+$/g, '')}/`;
  if (
    wrapped.includes('/android/data/') ||
    wrapped.includes('/android/obb/') ||
    wrapped.startsWith('/data/data/') ||
    wrapped.startsWith('/system/') ||
    wrapped.startsWith('/proc/')
  ) {
    return true;
  }
  const segments = normalized.split('/').filter(Boolean);
  return segments.some((seg) => {
    if (SKIPPED_SEGMENT_SET.has(seg)) return true;
    // Skip dot folders (e.g. .thumbnails), except allow explicit WhatsApp .Links/.Shared only if needed
    return seg.startsWith('.') && seg !== '.links';
  });
}

export function inferShareMimeType(fileName: string, explicitMime?: string): string {
  const clean = (explicitMime || '').split(';')[0].trim();
  if (clean && clean !== 'application/octet-stream') return clean;
  const ext = getExtensionFromName(fileName);
  if (isLikelyAudioFile(fileName, clean)) return inferAudioMimeType(fileName, clean);
  if (isLikelyImageFile(fileName, clean)) {
    if (ext === 'png') return 'image/png';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'bmp') return 'image/bmp';
    if (ext === 'avif') return 'image/avif';
    return 'image/jpeg';
  }
  if (isLikelyVideoFile(fileName, clean)) {
    if (ext === 'webm') return 'video/webm';
    if (ext === 'mkv') return 'video/x-matroska';
    if (ext === 'mov') return 'video/quicktime';
    if (ext === 'avi') return 'video/x-msvideo';
    if (ext === '3gp') return 'video/3gpp';
    return 'video/mp4';
  }
  switch (ext) {
    case 'pdf':
      return 'application/pdf';
    case 'doc':
      return 'application/msword';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'odt':
      return 'application/vnd.oasis.opendocument.text';
    case 'xls':
      return 'application/vnd.ms-excel';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'csv':
      return 'text/csv';
    case 'ods':
      return 'application/vnd.oasis.opendocument.spreadsheet';
    case 'ppt':
      return 'application/vnd.ms-powerpoint';
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case 'odp':
      return 'application/vnd.oasis.opendocument.presentation';
    case 'zip':
      return 'application/zip';
    case 'rar':
      return 'application/vnd.rar';
    case '7z':
      return 'application/x-7z-compressed';
    case 'tar':
      return 'application/x-tar';
    case 'gz':
      return 'application/gzip';
    case 'apk':
    case 'xapk':
    case 'apks':
    case 'apkm':
      return 'application/vnd.android.package-archive';
    case 'epub':
      return 'application/epub+zip';
    case 'txt':
    case 'log':
    case 'md':
      return 'text/plain';
    case 'json':
      return 'application/json';
    case 'xml':
      return 'application/xml';
    default:
      return clean || 'application/octet-stream';
  }
}

export function classifyFileItem(params: {
  fileName: string;
  mimeType?: string;
  folderPath?: string;
}): { kind: ShareItemKind; subcategory: ShareSubcategory } {
  const name = (params.fileName || '').trim();
  const ext = getExtensionFromName(name);
  const mime = (params.mimeType || '').toLowerCase();
  const pathLower = (params.folderPath || '').replace(/\\/g, '/').toLowerCase();

  // 1. Photos
  if (isLikelyImageFile(name, mime)) {
    if (pathLower.includes('screenshot')) {
      return { kind: 'photo', subcategory: 'screenshots' };
    }
    if (pathLower.includes('whatsapp') || (name.toLowerCase().startsWith('img-') && pathLower.includes('wa'))) {
      return { kind: 'photo', subcategory: 'whatsapp-images' };
    }
    if (pathLower.includes('dcim/camera') || pathLower.endsWith('/camera') || pathLower === 'camera') {
      return { kind: 'photo', subcategory: 'camera-photos' };
    }
    if (pathLower.includes('download')) {
      return { kind: 'photo', subcategory: 'downloads-photos' };
    }
    return { kind: 'photo', subcategory: 'other-photos' };
  }

  // 2. Videos
  if (isLikelyVideoFile(name, mime)) {
    if (
      pathLower.includes('screenrecord') ||
      pathLower.includes('screen record') ||
      pathLower.includes('screen_record') ||
      name.toLowerCase().includes('screenrecord') ||
      name.toLowerCase().includes('screen_recording')
    ) {
      return { kind: 'video', subcategory: 'screen-recordings' };
    }
    if (pathLower.includes('whatsapp')) {
      return { kind: 'video', subcategory: 'whatsapp-videos' };
    }
    if (pathLower.includes('dcim/camera') || pathLower.endsWith('/camera') || pathLower === 'camera') {
      return { kind: 'video', subcategory: 'camera-videos' };
    }
    if (pathLower.includes('download')) {
      return { kind: 'video', subcategory: 'downloaded-videos' };
    }
    return { kind: 'video', subcategory: 'other-videos' };
  }

  // 3. Audio
  if (isLikelyAudioFile(name, mime)) {
    if (
      pathLower.includes('voice note') ||
      pathLower.includes('whatsapp voice') ||
      pathLower.includes('voice message') ||
      name.toLowerCase().startsWith('ptt-')
    ) {
      return { kind: 'audio', subcategory: 'voice-messages' };
    }
    if (
      pathLower.includes('recording') ||
      pathLower.includes('recorder') ||
      pathLower.includes('callrecord') ||
      pathLower.includes('sounds')
    ) {
      return { kind: 'audio', subcategory: 'voice-recordings' };
    }
    if (pathLower.includes('download')) {
      return { kind: 'audio', subcategory: 'downloads-audio' };
    }
    if (pathLower.includes('music') || pathLower.includes('songs') || pathLower.includes('audio')) {
      return { kind: 'audio', subcategory: 'music' };
    }
    return { kind: 'audio', subcategory: 'other-audio' };
  }

  // 4. APK installers
  if (
    ACCEPTED_APK_EXTENSIONS.includes(ext) ||
    mime === 'application/vnd.android.package-archive'
  ) {
    if (pathLower.includes('download') || pathLower.includes('waqas share')) {
      return { kind: 'apk', subcategory: 'downloaded-apks' };
    }
    return { kind: 'apk', subcategory: 'apk-installers' };
  }

  // 5. Archives
  if (
    ACCEPTED_ARCHIVE_EXTENSIONS.includes(ext) ||
    mime.includes('zip') ||
    mime.includes('rar') ||
    mime.includes('7z') ||
    mime.includes('tar') ||
    mime.includes('compressed')
  ) {
    return { kind: 'archive', subcategory: 'archives' };
  }

  // 6. Documents
  if (ext === 'pdf' || mime === 'application/pdf') {
    return { kind: 'document', subcategory: 'pdf' };
  }
  if (
    ext === 'doc' ||
    ext === 'docx' ||
    ext === 'odt' ||
    ext === 'rtf' ||
    mime.includes('msword') ||
    mime.includes('wordprocessingml') ||
    mime.includes('opendocument.text')
  ) {
    return { kind: 'document', subcategory: 'word' };
  }
  if (
    ext === 'xls' ||
    ext === 'xlsx' ||
    ext === 'csv' ||
    ext === 'ods' ||
    mime.includes('excel') ||
    mime.includes('spreadsheet')
  ) {
    return { kind: 'document', subcategory: 'excel' };
  }
  if (
    ext === 'ppt' ||
    ext === 'pptx' ||
    ext === 'odp' ||
    mime.includes('powerpoint') ||
    mime.includes('presentation')
  ) {
    return { kind: 'document', subcategory: 'powerpoint' };
  }
  if (
    ext === 'txt' ||
    ext === 'md' ||
    ext === 'log' ||
    ext === 'json' ||
    ext === 'xml' ||
    ext === 'epub' ||
    mime.startsWith('text/')
  ) {
    return { kind: 'document', subcategory: 'text' };
  }

  return { kind: 'other', subcategory: 'other-files' };
}

export function isDownloadShareItem(item: ShareDiscoveredItem): boolean {
  if (item.sourceOrigin === 'waqas-share-received') return true;
  if (
    item.subcategory === 'downloads-photos' ||
    item.subcategory === 'downloaded-videos' ||
    item.subcategory === 'downloads-audio' ||
    item.subcategory === 'downloaded-apks'
  ) {
    return true;
  }
  const p = `${item.folderPath || ''} ${item.folderName || ''}`.toLowerCase();
  return p.includes('download');
}

export function buildShareFingerprint(params: {
  sourceOrigin: string;
  packageName?: string;
  androidMediaId?: string;
  folderPath?: string;
  fileName: string;
  sizeBytes: number;
}): string {
  if (params.packageName) {
    return `pkg:${params.packageName}`;
  }
  if (params.androidMediaId) {
    return `and:${params.sourceOrigin}:${params.androidMediaId}`;
  }
  const cleanFolder = (params.folderPath || 'root').replace(/\\/g, '/').toLowerCase();
  return `file:${cleanFolder}/${params.fileName.toLowerCase()}:${params.sizeBytes}`;
}

export function formatShareBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatShareDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}
