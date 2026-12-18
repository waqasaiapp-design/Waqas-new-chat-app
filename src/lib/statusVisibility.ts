import { InboxEntry, StatusPrivacyMode, StatusUpdate } from '../types/chat';

export function getEffectiveStatusPrivacyMode(
  st: Pick<StatusUpdate, 'privacy' | 'privacyMode'>
): StatusPrivacyMode {
  if (st.privacyMode) return st.privacyMode;
  return st.privacy === 'everyone' ? 'everyone' : 'contacts';
}

export function parseDirectPeerUid(
  entry: Pick<InboxEntry, 'type' | 'peerUid' | 'convId'>,
  myUid: string
): string | null {
  if (entry.type !== 'direct') return null;
  if (entry.peerUid && entry.peerUid !== myUid) {
    return entry.peerUid;
  }
  if (typeof entry.convId === 'string' && entry.convId.includes('__')) {
    const parts = entry.convId.split('__');
    if (parts.length === 2 && parts.includes(myUid)) {
      const other = parts[0] === myUid ? parts[1] : parts[0];
      return other && other !== myUid ? other : null;
    }
  }
  return null;
}

export function buildStatusAudience(params: {
  ownerUid: string;
  privacyMode: StatusPrivacyMode;
  contactUids: string[];
  allowedViewerUids: string[];
  directPeerUids: string[];
  blockedUids: string[];
  excludedUids?: string[];
  includedUids?: string[];
}): {
  excludedUids: string[];
  includedUids: string[];
  visibleTo: string[];
} {
  const { ownerUid, privacyMode } = params;
  const blockedSet = new Set(params.blockedUids.filter((u) => Boolean(u) && u !== ownerUid));

  const cleanExcluded = Array.from(
    new Set((params.excludedUids || []).filter((u) => Boolean(u) && u !== ownerUid))
  )
    .sort()
    .slice(0, 200);
  const excludedSet = new Set(cleanExcluded);

  const cleanIncluded = Array.from(
    new Set(
      (params.includedUids || []).filter(
        (u) => Boolean(u) && u !== ownerUid && !blockedSet.has(u)
      )
    )
  )
    .sort()
    .slice(0, 200);

  if (privacyMode === 'only') {
    return {
      excludedUids: [],
      includedUids: cleanIncluded,
      visibleTo: cleanIncluded.slice(0, 500),
    };
  }

  const friendUnion = Array.from(
    new Set(
      [...params.contactUids, ...params.allowedViewerUids, ...params.directPeerUids].filter(
        (u) => Boolean(u) && u !== ownerUid && !blockedSet.has(u)
      )
    )
  ).sort();

  if (privacyMode === 'everyone') {
    return {
      excludedUids: [],
      includedUids: [],
      visibleTo: friendUnion.slice(0, 500),
    };
  }

  if (privacyMode === 'except') {
    return {
      excludedUids: cleanExcluded,
      includedUids: [],
      visibleTo: friendUnion.filter((u) => !excludedSet.has(u)).slice(0, 500),
    };
  }

  return {
    excludedUids: [],
    includedUids: [],
    visibleTo: friendUnion.slice(0, 500),
  };
}

export function canViewerSeeStatus(params: {
  status: StatusUpdate;
  viewerUid: string;
  nowMs: number;
  myBlockedUids: Set<string>;
  blockedByAuthorMap: Record<string, boolean>;
  contactUids: Set<string>;
  allowedByAuthorMap: Record<string, boolean>;
  directPeerUids: Set<string>;
}): boolean {
  const {
    status,
    viewerUid,
    nowMs,
    myBlockedUids,
    blockedByAuthorMap,
    contactUids,
    allowedByAuthorMap,
    directPeerUids,
  } = params;

  if (!viewerUid || status.uid === viewerUid) return false;
  if (typeof status.expiresAtMs !== 'number' || status.expiresAtMs <= nowMs) return false;
  if (myBlockedUids.has(status.uid) || blockedByAuthorMap[status.uid] === true) return false;

  const mode = getEffectiveStatusPrivacyMode(status);
  if (mode === 'everyone') return true;

  if (mode === 'only') {
    return Array.isArray(status.includedUids) && status.includedUids.includes(viewerUid);
  }

  if (
    mode === 'except' &&
    Array.isArray(status.excludedUids) &&
    status.excludedUids.includes(viewerUid)
  ) {
    return false;
  }

  if (Array.isArray(status.visibleTo) && status.visibleTo.includes(viewerUid)) {
    return true;
  }

  return (
    contactUids.has(status.uid) ||
    allowedByAuthorMap[status.uid] === true ||
    directPeerUids.has(status.uid)
  );
}

export const STATUS_ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/3gpp',
  'video/3gpp2',
  'video/x-m4v',
  'video/mpeg',
  'video/x-msvideo',
]);

const MIME_ALIAS_MAP: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'video/3gp': 'video/3gpp',
  'video/3g2': 'video/3gpp2',
  'video/mkv': 'video/x-matroska',
  'video/mp4v-es': 'video/mp4',
  'video/avi': 'video/x-msvideo',
};

const EXTENSION_MIME_MAP: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  qt: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  '3gp': 'video/3gpp',
  '3gpp': 'video/3gpp',
  '3g2': 'video/3gpp2',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  avi: 'video/x-msvideo',
};

export function resolveStatusMediaMime(file: { name?: string; type?: string }): string {
  const raw = (file.type || '').split(';')[0].trim().toLowerCase();
  const normalized = MIME_ALIAS_MAP[raw] || raw;
  if (
    normalized &&
    normalized !== 'application/octet-stream' &&
    STATUS_ALLOWED_MIME_TYPES.has(normalized)
  ) {
    return normalized;
  }
  const ext = (file.name || '').split('.').pop()?.toLowerCase().trim() || '';
  if (ext && EXTENSION_MIME_MAP[ext]) {
    return EXTENSION_MIME_MAP[ext];
  }
  return normalized;
}

export function isVideoMediaFile(file: { name?: string; type?: string }): boolean {
  return resolveStatusMediaMime(file).startsWith('video/');
}

