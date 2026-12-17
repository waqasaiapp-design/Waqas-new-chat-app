import { loadCachedInbox, loadCachedMessages } from './offlineStore';
import { listNearbyMessages } from './nearbyStore';
import {
  AndroidBridgeVideoItem,
  deleteViaNativeAndroidBridge,
} from './nativeAndroidMediaBridge';
import {
  classifyVideoQualityTier,
  getExtensionFromName,
  inspectVideoFormat,
  isLikelyVideoFile,
  normalizeContainerFromExtOrMime,
} from './videoCodecUtils';
import {
  VideoHistoryEntry,
  VideoLibraryItem,
  VideoPlayerSettings,
  VideoPlaylist,
} from '../types/videoPlayer';

const DB_NAME = 'waqas-video-player-db';
const DB_VERSION = 1;
const STORE_VIDEOS = 'videos';
const STORE_HANDLES = 'handles';
const STORE_BLOBS = 'blobs';
const STORE_PLAYLISTS = 'playlists';
const STORE_HISTORY = 'history';
const STORE_SETTINGS = 'settings';

let dbPromise: Promise<IDBDatabase> | null = null;
const sessionFileRegistry = new Map<string, File | Blob>();

function openVideoDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable in this browser.'));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_VIDEOS)) {
        const s = db.createObjectStore(STORE_VIDEOS, { keyPath: 'id' });
        s.createIndex('addedAtMs', 'addedAtMs', { unique: false });
        s.createIndex('lastPlayedAtMs', 'lastPlayedAtMs', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_HANDLES)) {
        db.createObjectStore(STORE_HANDLES);
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS);
      }
      if (!db.objectStoreNames.contains(STORE_PLAYLISTS)) {
        db.createObjectStore(STORE_PLAYLISTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        const h = db.createObjectStore(STORE_HISTORY, { keyPath: 'id' });
        h.createIndex('playedAtMs', 'playedAtMs', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export function getDefaultVideoPlayerSettings(): VideoPlayerSettings {
  return {
    defaultSpeed: 1,
    defaultOrientation: 'auto',
    defaultFitMode: 'fit',
    gesturesEnabled: true,
    brightnessGestureEnabled: true,
    volumeGestureEnabled: true,
    continueWatchingEnabled: true,
    subtitleSettings: {
      enabled: true,
      fontSizePx: 18,
      color: '#FFFFFF',
      backgroundOpacity: 0.65,
      bottomOffsetPct: 12,
      syncOffsetMs: 0,
    },
    audioSettings: {
      delayMs: 0,
      channelMode: 'original',
    },
  };
}

export async function loadVideoPlayerSettings(): Promise<VideoPlayerSettings> {
  const defaults = getDefaultVideoPlayerSettings();
  try {
    const db = await openVideoDb();
    return await new Promise<VideoPlayerSettings>((resolve) => {
      const tx = db.transaction(STORE_SETTINGS, 'readonly');
      const req = tx.objectStore(STORE_SETTINGS).get('player_settings');
      req.onsuccess = () => {
        const saved = req.result as Partial<VideoPlayerSettings> | undefined;
        resolve({
          ...defaults,
          ...(saved || {}),
          subtitleSettings: {
            ...defaults.subtitleSettings,
            ...(saved?.subtitleSettings || {}),
          },
          audioSettings: {
            ...defaults.audioSettings,
            ...(saved?.audioSettings || {}),
          },
        });
      };
      req.onerror = () => resolve(defaults);
    });
  } catch {
    return defaults;
  }
}

export async function saveVideoPlayerSettings(settings: VideoPlayerSettings): Promise<void> {
  const db = await openVideoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readwrite');
    const req = tx.objectStore(STORE_SETTINGS).put(settings, 'player_settings');
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function listLibraryVideos(): Promise<VideoLibraryItem[]> {
  try {
    const db = await openVideoDb();
    return await new Promise<VideoLibraryItem[]>((resolve) => {
      const tx = db.transaction(STORE_VIDEOS, 'readonly');
      const req = tx.objectStore(STORE_VIDEOS).getAll();
      req.onsuccess = () => {
        const list = (req.result as VideoLibraryItem[]) || [];
        resolve(list.sort((a, b) => b.addedAtMs - a.addedAtMs));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveLibraryVideo(item: VideoLibraryItem): Promise<void> {
  const db = await openVideoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_VIDEOS, 'readwrite');
    const req = tx.objectStore(STORE_VIDEOS).put(item);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function saveVideoFileHandle(id: string, handle: FileSystemFileHandle): Promise<void> {
  const db = await openVideoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HANDLES, 'readwrite');
    const req = tx.objectStore(STORE_HANDLES).put(handle, id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function getVideoFileHandle(id: string): Promise<FileSystemFileHandle | null> {
  try {
    const db = await openVideoDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_HANDLES, 'readonly');
      const req = tx.objectStore(STORE_HANDLES).get(id);
      req.onsuccess = () => resolve((req.result as FileSystemFileHandle) || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveVideoBlob(id: string, blob: Blob): Promise<void> {
  const db = await openVideoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BLOBS, 'readwrite');
    const req = tx.objectStore(STORE_BLOBS).put(blob, id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function getVideoBlob(id: string): Promise<Blob | null> {
  try {
    const db = await openVideoDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const req = tx.objectStore(STORE_BLOBS).get(id);
      req.onsuccess = () => resolve((req.result as Blob) || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export function registerSessionVideoFile(id: string, file: File | Blob): void {
  sessionFileRegistry.set(id, file);
}

export function hasSessionVideoFile(id: string): boolean {
  return sessionFileRegistry.has(id);
}

function drawVideoFrameToDataUrl(video: HTMLVideoElement): string {
  try {
    const width = video.videoWidth || 0;
    const height = video.videoHeight || 0;
    if (width <= 0 || height <= 0) return '';
    const maxW = 360;
    const scale = Math.min(1, maxW / width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', 0.78);
    return url && url.length > 100 ? url : '';
  } catch {
    return '';
  }
}

export async function probeVideoMetadataAndThumbnail(
  source: File | Blob | string
): Promise<{
  durationSec: number;
  width: number;
  height: number;
  thumbnailDataUrl: string;
}> {
  if (typeof document === 'undefined') {
    return { durationSec: 0, width: 0, height: 0, thumbnailDataUrl: '' };
  }

  const isObjUrl = typeof source !== 'string';
  const srcUrl = isObjUrl ? URL.createObjectURL(source) : source;
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  if (!isObjUrl && srcUrl.startsWith('http')) {
    video.crossOrigin = 'anonymous';
  }

  return new Promise((resolve) => {
    let settled = false;
    let bestThumb = '';

    const finish = (res: {
      durationSec: number;
      width: number;
      height: number;
      thumbnailDataUrl: string;
    }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      if (isObjUrl) {
        URL.revokeObjectURL(srcUrl);
      }
      resolve({
        ...res,
        thumbnailDataUrl: res.thumbnailDataUrl || bestThumb,
      });
    };

    const timer = window.setTimeout(() => {
      finish({
        durationSec: Number.isFinite(video.duration) ? video.duration : 0,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        thumbnailDataUrl: bestThumb,
      });
    }, 7500);

    video.onloadeddata = () => {
      // Grab initial decoded frame right away as safety net in case seeked stalls on mobile codecs
      const initial = drawVideoFrameToDataUrl(video);
      if (initial) bestThumb = initial;
    };

    video.onloadedmetadata = () => {
      const durationSec = Number.isFinite(video.duration) ? video.duration : 0;
      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      if (width === 0 || height === 0) {
        finish({ durationSec, width, height, thumbnailDataUrl: bestThumb });
        return;
      }
      const targetSeek = durationSec > 1.2 ? Math.min(1.5, durationSec * 0.15) : 0.1;
      try {
        video.currentTime = targetSeek;
      } catch {
        const fallback = drawVideoFrameToDataUrl(video);
        finish({ durationSec, width, height, thumbnailDataUrl: fallback || bestThumb });
      }
    };

    video.onseeked = () => {
      const durationSec = Number.isFinite(video.duration) ? video.duration : 0;
      const width = video.videoWidth || 0;
      const height = video.videoHeight || 0;
      const seekThumb = drawVideoFrameToDataUrl(video);
      if (seekThumb) bestThumb = seekThumb;
      finish({ durationSec, width, height, thumbnailDataUrl: bestThumb });
    };

    video.onerror = () => {
      finish({
        durationSec: Number.isFinite(video.duration) ? video.duration : 0,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        thumbnailDataUrl: bestThumb,
      });
    };

    video.src = srcUrl;
  });
}

export async function importVideoFiles(params: {
  files: File[];
  folderNames?: string[];
  handles?: Array<FileSystemFileHandle | undefined>;
  origin?: VideoLibraryItem['origin'];
  rootFolderId?: string;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ added: VideoLibraryItem[]; skippedCount: number; activeIds: Set<string> }> {
  const existing = await listLibraryVideos();
  const added: VideoLibraryItem[] = [];
  const activeIds = new Set<string>();
  let skippedCount = 0;

  for (let i = 0; i < params.files.length; i += 1) {
    const file = params.files[i];
    if (!isLikelyVideoFile(file.name, file.type)) {
      skippedCount += 1;
      params.onProgress?.(i + 1, params.files.length);
      continue;
    }

    const folderName =
      params.folderNames?.[i] ||
      ((file as File & { webkitRelativePath?: string }).webkitRelativePath
        ? (file as File & { webkitRelativePath?: string }).webkitRelativePath!
            .split('/')
            .slice(0, -1)
            .join('/') || 'Device Storage'
        : 'Selected Videos');

    const duplicate = existing.find(
      (item) =>
        item.fileName === file.name &&
        item.sizeBytes === file.size &&
        (item.folderName === folderName || !params.rootFolderId) &&
        item.origin !== 'converted'
    );

    const id =
      duplicate?.id || `vid_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    activeIds.add(id);

    registerSessionVideoFile(id, file);

    const handle = params.handles?.[i];
    if (handle) {
      await saveVideoFileHandle(id, handle).catch(() => {});
    }

    // Store converted outputs (<=150MB) or manually picked local videos without folder handles (<=35MB)
    const maxBlobLimit = params.origin === 'converted' ? 150 * 1024 * 1024 : 35 * 1024 * 1024;
    const shouldPersistBlob =
      !handle && file.size > 0 && file.size <= maxBlobLimit && !duplicate?.hasStoredBlob;
    if (shouldPersistBlob) {
      await saveVideoBlob(id, file).catch(() => {});
    }

    const reuseCachedMetadata = Boolean(
      duplicate &&
        duplicate.durationSec > 0 &&
        duplicate.thumbnailDataUrl &&
        duplicate.thumbnailDataUrl.length > 100 &&
        duplicate.origin !== 'converted'
    );

    const probe = reuseCachedMetadata
      ? {
          durationSec: duplicate!.durationSec,
          width: duplicate!.width,
          height: duplicate!.height,
          thumbnailDataUrl: duplicate!.thumbnailDataUrl,
        }
      : await probeVideoMetadataAndThumbnail(file);

    const inspection = reuseCachedMetadata
      ? {
          container: duplicate!.container,
          detectedVideoCodec: duplicate!.detectedVideoCodec,
          detectedAudioCodec: duplicate!.detectedAudioCodec,
          status: duplicate!.compatibilityStatus,
          reason: duplicate!.compatibilityReason,
          mimeType: duplicate!.mimeType,
        }
      : await inspectVideoFormat({
          blob: file,
          fileName: file.name,
          mimeType: file.type,
          width: probe.width,
          height: probe.height,
        });

    const ext = getExtensionFromName(file.name);
    const titleWithoutExt = file.name.replace(/\.[^.]+$/, '') || file.name;
    const fileMod =
      file.lastModified && file.lastModified > 0
        ? file.lastModified
        : duplicate?.fileModifiedAtMs || Date.now();

    const entry: VideoLibraryItem = {
      id,
      title: duplicate?.title || titleWithoutExt,
      fileName: file.name,
      folderName: duplicate?.folderName || folderName,
      origin: params.origin || duplicate?.origin || (handle ? 'folder-handle' : 'local-file'),
      sizeBytes: file.size,
      durationSec: probe.durationSec || duplicate?.durationSec || 0,
      width: probe.width || duplicate?.width || 0,
      height: probe.height || duplicate?.height || 0,
      qualityLabel: classifyVideoQualityTier(
        probe.width || duplicate?.width || 0,
        probe.height || duplicate?.height || 0
      ),
      mimeType: file.type || inspection.mimeType,
      extension: ext,
      container: inspection.container,
      detectedVideoCodec: inspection.detectedVideoCodec,
      detectedAudioCodec: inspection.detectedAudioCodec,
      compatibilityStatus: inspection.status,
      compatibilityReason: inspection.reason,
      thumbnailDataUrl: probe.thumbnailDataUrl || duplicate?.thumbnailDataUrl || '',
      addedAtMs: duplicate?.addedAtMs || Date.now(),
      fileModifiedAtMs: fileMod,
      lastPlayedAtMs: duplicate?.lastPlayedAtMs || null,
      lastPositionSec: duplicate?.lastPositionSec || 0,
      playCount: duplicate?.playCount || 0,
      isFavorite: duplicate?.isFavorite || false,
      hasStoredHandle: Boolean(handle) || duplicate?.hasStoredHandle,
      hasStoredBlob: shouldPersistBlob || duplicate?.hasStoredBlob,
      rootFolderId: params.rootFolderId || duplicate?.rootFolderId,
    };

    await saveLibraryVideo(entry);
    if (!duplicate) {
      added.push(entry);
    }
    params.onProgress?.(i + 1, params.files.length);
  }

  return { added, skippedCount, activeIds };
}

export async function upsertNativeAndroidVideos(items: AndroidBridgeVideoItem[]): Promise<number> {
  const existing = await listLibraryVideos();
  let newlyAdded = 0;
  const activeAndroidIds = new Set<string>();

  for (const raw of items) {
    activeAndroidIds.add(raw.id);
    const id = `and_vid_${raw.id}`;
    const prev = existing.find((v) => v.id === id || v.androidMediaId === raw.id);
    const ext = getExtensionFromName(raw.fileName) || 'mp4';
    const entry: VideoLibraryItem = {
      id,
      title: raw.title || prev?.title || raw.fileName.replace(/\.[^.]+$/, '') || 'Video',
      fileName: raw.fileName,
      folderName: raw.folderName || 'Device Videos',
      origin: 'android-mediastore',
      sizeBytes: raw.sizeBytes || prev?.sizeBytes || 0,
      durationSec: raw.durationSec || prev?.durationSec || 0,
      width: raw.width || prev?.width || 0,
      height: raw.height || prev?.height || 0,
      qualityLabel: classifyVideoQualityTier(
        raw.width || prev?.width || 0,
        raw.height || prev?.height || 0
      ),
      mimeType: raw.mimeType || 'video/mp4',
      extension: ext,
      container: normalizeContainerFromExtOrMime(ext, raw.mimeType || ''),
      detectedVideoCodec: prev?.detectedVideoCodec || 'Hardware / MediaStore',
      detectedAudioCodec: prev?.detectedAudioCodec || 'AAC / Android',
      compatibilityStatus: 'supported',
      compatibilityReason: 'Discovered directly from Android MediaStore.',
      thumbnailDataUrl: raw.thumbnailDataUrl || prev?.thumbnailDataUrl || '',
      addedAtMs: prev?.addedAtMs || raw.modifiedAtMs || Date.now(),
      fileModifiedAtMs: raw.modifiedAtMs || prev?.fileModifiedAtMs || Date.now(),
      lastPlayedAtMs: prev?.lastPlayedAtMs || null,
      lastPositionSec: prev?.lastPositionSec || 0,
      playCount: prev?.playCount || 0,
      isFavorite: prev?.isFavorite || false,
      remoteUrl: raw.playUri,
      androidMediaId: raw.id,
    };
    await saveLibraryVideo(entry);
    if (!prev) newlyAdded += 1;
  }

  for (const prev of existing) {
    if (
      prev.origin === 'android-mediastore' &&
      prev.androidMediaId &&
      !activeAndroidIds.has(prev.androidMediaId)
    ) {
      await deleteVideoItem(prev.id).catch(() => {});
    }
  }

  return newlyAdded;
}

export async function pruneMissingVideosForRoot(
  rootFolderId: string,
  presentIds: Set<string>
): Promise<number> {
  const existing = await listLibraryVideos();
  const stale = existing.filter(
    (v) => v.rootFolderId === rootFolderId && !presentIds.has(v.id)
  );
  if (stale.length === 0) return 0;

  for (const item of stale) {
    await deleteVideoItem(item.id).catch(() => {});
  }
  return stale.length;
}

export async function saveDownloadedOrRemoteVideoToLibrary(params: {
  fileName: string;
  remoteUrl?: string;
  blob?: Blob;
  folderName?: string;
  origin?: 'chat-download' | 'waqas-share';
  sourceConvId?: string;
}): Promise<VideoLibraryItem> {
  const existing = await listLibraryVideos();
  const matched = existing.find(
    (v) =>
      (params.remoteUrl && v.remoteUrl === params.remoteUrl) ||
      (v.fileName === params.fileName && params.blob && v.sizeBytes === params.blob.size)
  );
  const id = matched?.id || `vid_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

  let savedBlob = false;
  if (params.blob) {
    registerSessionVideoFile(id, params.blob);
    if (params.blob.size <= 150 * 1024 * 1024) {
      await saveVideoBlob(id, params.blob).catch(() => {});
      savedBlob = true;
    }
  }

  const probeSource = params.blob || params.remoteUrl || '';
  const probe = probeSource
    ? await probeVideoMetadataAndThumbnail(probeSource)
    : { durationSec: 0, width: 0, height: 0, thumbnailDataUrl: '' };

  const inspection = await inspectVideoFormat({
    blob: params.blob,
    fileName: params.fileName,
    mimeType: params.blob?.type,
    width: probe.width,
    height: probe.height,
  });

  const entry: VideoLibraryItem = {
    id,
    title: matched?.title || params.fileName.replace(/\.[^.]+$/, '') || 'Video',
    fileName: params.fileName,
    folderName: params.folderName || 'WAQAS Downloads',
    origin: params.origin || 'chat-download',
    sizeBytes: params.blob?.size || matched?.sizeBytes || 0,
    durationSec: probe.durationSec || matched?.durationSec || 0,
    width: probe.width || matched?.width || 0,
    height: probe.height || matched?.height || 0,
    qualityLabel: classifyVideoQualityTier(
      probe.width || matched?.width || 0,
      probe.height || matched?.height || 0
    ),
    mimeType: params.blob?.type || inspection.mimeType,
    extension: getExtensionFromName(params.fileName),
    container: inspection.container,
    detectedVideoCodec: inspection.detectedVideoCodec,
    detectedAudioCodec: inspection.detectedAudioCodec,
    compatibilityStatus: inspection.status,
    compatibilityReason: inspection.reason,
    thumbnailDataUrl: probe.thumbnailDataUrl || matched?.thumbnailDataUrl || '',
    addedAtMs: matched?.addedAtMs || Date.now(),
    lastPlayedAtMs: matched?.lastPlayedAtMs || null,
    lastPositionSec: matched?.lastPositionSec || 0,
    playCount: matched?.playCount || 0,
    isFavorite: matched?.isFavorite || false,
    hasStoredBlob: savedBlob || matched?.hasStoredBlob,
    remoteUrl: params.remoteUrl || matched?.remoteUrl,
    sourceConvId: params.sourceConvId || matched?.sourceConvId,
  };

  await saveLibraryVideo(entry);
  return entry;
}

/**
 * Discovers received WAQAS SHARE videos and locally cached chat videos
 * directly from existing local IndexedDB stores without needing Firebase or internet.
 */
export async function syncExternalAppVideos(myUid?: string | null): Promise<number> {
  const existing = await listLibraryVideos();
  let newlyAdded = 0;

  // 1. Sync WAQAS NEARBY SHARE received/shared videos from offline DB
  try {
    const nearbyMsgs = await listNearbyMessages();
    for (const msg of nearbyMsgs) {
      if (!msg.mediaDataUrl) continue;
      const name = msg.mediaName || `waqas_share_${msg.id}.mp4`;
      const mime = msg.mediaMime || '';
      if (!isLikelyVideoFile(name, mime)) continue;

      const already = existing.find((v) => v.nearbyMessageId === msg.id);
      if (already) continue;

      const id = `share_${msg.id}`;
      const ext = getExtensionFromName(name);
      const container = normalizeContainerFromExtOrMime(ext, mime);
      const inspection = await inspectVideoFormat({
        fileName: name,
        mimeType: mime,
      });

      const probe = msg.mediaDataUrl.startsWith('data:video/')
        ? await probeVideoMetadataAndThumbnail(msg.mediaDataUrl).catch(() => ({
            durationSec: 0,
            width: 0,
            height: 0,
            thumbnailDataUrl: '',
          }))
        : { durationSec: 0, width: 0, height: 0, thumbnailDataUrl: '' };

      const entry: VideoLibraryItem = {
        id,
        title: name.replace(/\.[^.]+$/, '') || 'WAQAS Share Video',
        fileName: name,
        folderName: 'WAQAS SHARE',
        origin: 'waqas-share',
        sizeBytes: msg.mediaSize || 0,
        durationSec: probe.durationSec,
        width: probe.width,
        height: probe.height,
        qualityLabel: classifyVideoQualityTier(probe.width, probe.height),
        mimeType: mime || 'video/mp4',
        extension: ext,
        container,
        detectedVideoCodec: inspection.detectedVideoCodec,
        detectedAudioCodec: inspection.detectedAudioCodec,
        compatibilityStatus: inspection.status,
        compatibilityReason: inspection.reason,
        thumbnailDataUrl: probe.thumbnailDataUrl,
        addedAtMs: msg.timestamp || Date.now(),
        fileModifiedAtMs: msg.timestamp || Date.now(),
        lastPlayedAtMs: null,
        lastPositionSec: 0,
        playCount: 0,
        isFavorite: false,
        nearbyMessageId: msg.id,
        remoteUrl: msg.mediaDataUrl,
      };
      await saveLibraryVideo(entry);
      existing.push(entry);
      newlyAdded += 1;
    }
  } catch {
    // Ignore if nearby store empty
  }

  // 2. Sync cached chat videos (offline-friendly metadata from local IndexedDB chat cache)
  if (myUid) {
    try {
      const inbox = await loadCachedInbox(myUid);
      for (const conv of inbox) {
        const msgs = await loadCachedMessages(conv.convId);
        for (const m of msgs) {
          if (!m.mediaUrl || m.deletedForEveryone || m.viewOnce) continue;
          const fileName = m.mediaName || `chat_video_${m.id}.mp4`;
          const isVid =
            m.type === 'video' || isLikelyVideoFile(fileName, m.mediaMime || '');
          if (!isVid) continue;

          const already = existing.find(
            (v) => v.remoteUrl === m.mediaUrl || v.id === `chat_${m.id}`
          );
          if (already) continue;

          const ext = getExtensionFromName(fileName);
          const container = normalizeContainerFromExtOrMime(ext, m.mediaMime || '');
          const inspection = await inspectVideoFormat({
            fileName,
            mimeType: m.mediaMime || 'video/mp4',
          });
          const isIncoming = m.senderId !== myUid;

          const entry: VideoLibraryItem = {
            id: `chat_${m.id}`,
            title: fileName.replace(/\.[^.]+$/, '') || 'Chat Video',
            fileName,
            folderName: conv.title || (isIncoming ? 'Received Chats' : 'Sent Chats'),
            origin: isIncoming ? 'waqas-share' : 'chat-download',
            sizeBytes: m.mediaSize || 0,
            durationSec: 0,
            width: 0,
            height: 0,
            qualityLabel: 'Unknown',
            mimeType: m.mediaMime || 'video/mp4',
            extension: ext,
            container,
            detectedVideoCodec: inspection.detectedVideoCodec,
            detectedAudioCodec: inspection.detectedAudioCodec,
            compatibilityStatus: inspection.status,
            compatibilityReason: inspection.reason,
            thumbnailDataUrl: '',
            addedAtMs: Date.now(),
            lastPlayedAtMs: null,
            lastPositionSec: 0,
            playCount: 0,
            isFavorite: false,
            remoteUrl: m.mediaUrl,
            sourceConvId: conv.convId,
          };
          await saveLibraryVideo(entry);
          existing.push(entry);
          newlyAdded += 1;
        }
      }
    } catch {
      // Ignore if chat cache empty
    }
  }

  return newlyAdded;
}

export type ResolvedPlayableVideo =
  | {
      ok: true;
      url: string;
      blob?: Blob;
      revokeOnCleanup: boolean;
      isOfflineReady: boolean;
    }
  | {
      ok: false;
      needsReselect?: boolean;
      reason: string;
    };

export async function resolvePlayableVideoSource(
  item: VideoLibraryItem
): Promise<ResolvedPlayableVideo> {
  // 1. Session File/Blob reference (in-session picked files, zero RAM copy)
  const memFile = sessionFileRegistry.get(item.id);
  if (memFile) {
    return {
      ok: true,
      url: URL.createObjectURL(memFile),
      blob: memFile,
      revokeOnCleanup: true,
      isOfflineReady: true,
    };
  }

  // 2. Stored FileSystemFileHandle (Chromium / Android Chrome persistent permission)
  if (item.hasStoredHandle) {
    const handle = await getVideoFileHandle(item.id);
    if (handle) {
      try {
        const permHandle = handle as FileSystemFileHandle & {
          queryPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
          requestPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
        };
        let state: PermissionState = 'granted';
        if (permHandle.queryPermission) {
          state = await permHandle.queryPermission({ mode: 'read' });
        }
        if (state !== 'granted' && permHandle.requestPermission) {
          state = await permHandle.requestPermission({ mode: 'read' });
        }
        if (state === 'granted') {
          const file = await handle.getFile();
          sessionFileRegistry.set(item.id, file);
          return {
            ok: true,
            url: URL.createObjectURL(file),
            blob: file,
            revokeOnCleanup: true,
            isOfflineReady: true,
          };
        }
        return {
          ok: false,
          needsReselect: true,
          reason: 'Storage read permission for this file handle was denied. Tap "Relink File" to grant access.',
        };
      } catch {
        // File might have been moved or renamed outside browser
      }
    }
  }

  // 3. Stored local IndexedDB Blob (saved downloads / converted outputs)
  if (item.hasStoredBlob) {
    const blob = await getVideoBlob(item.id);
    if (blob) {
      sessionFileRegistry.set(item.id, blob);
      return {
        ok: true,
        url: URL.createObjectURL(blob),
        blob,
        revokeOnCleanup: true,
        isOfflineReady: true,
      };
    }
  }

  // 4. WAQAS NEARBY SHARE local offline data URL
  if (item.nearbyMessageId) {
    const msgs = await listNearbyMessages();
    const found = msgs.find((m) => m.id === item.nearbyMessageId);
    if (found?.mediaDataUrl) {
      return {
        ok: true,
        url: found.mediaDataUrl,
        revokeOnCleanup: false,
        isOfflineReady: true,
      };
    }
  }

  // 5. Remote/data URL (chat video, data URL, or Android MediaStore URI)
  if (item.remoteUrl) {
    if (
      item.remoteUrl.startsWith('data:') ||
      item.remoteUrl.startsWith('blob:') ||
      item.origin === 'android-mediastore'
    ) {
      return {
        ok: true,
        url: item.remoteUrl,
        revokeOnCleanup: false,
        isOfflineReady: true,
      };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return {
        ok: false,
        reason:
          'This chat video was not downloaded for offline playback yet. Connect to the internet once or save it to Offline Downloads first.',
      };
    }
    return {
      ok: true,
      url: item.remoteUrl,
      revokeOnCleanup: false,
      isOfflineReady: false,
    };
  }

  return {
    ok: false,
    needsReselect: true,
    reason:
      'Browser security clears standard file-picker handles after a page reload. Re-select this video once to resume playback (or use "Scan Folder" on Chromium/Android for persistent access).',
  };
}

export async function updatePlaybackProgress(params: {
  videoId: string;
  positionSec: number;
  durationSec: number;
  width?: number;
  height?: number;
  thumbnailDataUrl?: string;
  recordHistory?: boolean;
}): Promise<void> {
  const list = await listLibraryVideos();
  const target = list.find((v) => v.id === params.videoId);
  if (!target) return;

  const now = Date.now();
  const effectiveDuration = params.durationSec > 0 ? params.durationSec : target.durationSec;
  const nearEnd = effectiveDuration > 10 && params.positionSec >= effectiveDuration - 3;
  const cleanPos = nearEnd ? 0 : Math.max(0, params.positionSec);

  const w = params.width && params.width > 0 ? params.width : target.width;
  const h = params.height && params.height > 0 ? params.height : target.height;

  const updated: VideoLibraryItem = {
    ...target,
    durationSec: effectiveDuration,
    width: w,
    height: h,
    qualityLabel: classifyVideoQualityTier(w, h),
    thumbnailDataUrl: params.thumbnailDataUrl || target.thumbnailDataUrl,
    lastPlayedAtMs: now,
    lastPositionSec: cleanPos,
    playCount: params.recordHistory ? target.playCount + 1 : target.playCount,
  };
  await saveLibraryVideo(updated);

  if (params.recordHistory) {
    const db = await openVideoDb();
    const histEntry: VideoHistoryEntry = {
      id: `hist_${now}_${target.id}`,
      videoId: target.id,
      title: target.title,
      fileName: target.fileName,
      playedAtMs: now,
      positionSec: cleanPos,
      durationSec: effectiveDuration,
      qualityLabel: updated.qualityLabel,
      thumbnailDataUrl: updated.thumbnailDataUrl,
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_HISTORY, 'readwrite');
      const req = tx.objectStore(STORE_HISTORY).put(histEntry);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }
}

export async function toggleFavoriteVideo(videoId: string): Promise<boolean> {
  const list = await listLibraryVideos();
  const target = list.find((v) => v.id === videoId);
  if (!target) return false;
  const next = !target.isFavorite;
  await saveLibraryVideo({ ...target, isFavorite: next });
  return next;
}

export async function renameVideoItem(
  videoId: string,
  newName: string
): Promise<{ ok: boolean; renamedOnDisk: boolean; message: string }> {
  const clean = newName.trim().slice(0, 140);
  if (!clean) {
    return { ok: false, renamedOnDisk: false, message: 'Video name cannot be empty.' };
  }
  const list = await listLibraryVideos();
  const target = list.find((v) => v.id === videoId);
  if (!target) {
    return { ok: false, renamedOnDisk: false, message: 'Video not found.' };
  }

  let renamedOnDisk = false;
  let message = 'Library title updated.';
  const ext = target.extension ? `.${target.extension}` : '';
  const targetDiskName = clean.toLowerCase().endsWith(ext.toLowerCase()) ? clean : `${clean}${ext}`;

  const handle = await getVideoFileHandle(videoId);
  if (handle) {
    const movable = handle as FileSystemFileHandle & {
      move?: (newName: string) => Promise<void>;
      requestPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
    };
    if (typeof movable.move === 'function') {
      try {
        if (movable.requestPermission) {
          const perm = await movable.requestPermission({ mode: 'readwrite' });
          if (perm !== 'granted') {
            throw new Error('Write permission denied');
          }
        }
        await movable.move(targetDiskName);
        renamedOnDisk = true;
        message = `Renamed actual file on storage to "${targetDiskName}".`;
      } catch {
        message =
          'Renamed in WAQAS VIDEO PLAYER library (browser/OS denied direct disk file rename permission).';
      }
    } else {
      message =
        'Renamed in WAQAS VIDEO PLAYER library (direct disk file move() is not exposed by this browser).';
    }
  }

  await saveLibraryVideo({
    ...target,
    title: clean.replace(/\.[^.]+$/, '') || clean,
    fileName: renamedOnDisk ? targetDiskName : target.fileName,
  });

  return { ok: true, renamedOnDisk, message };
}

export async function deleteVideoItem(videoId: string): Promise<void> {
  const existing = await listLibraryVideos();
  const target = existing.find((v) => v.id === videoId);
  if (target?.androidMediaId) {
    deleteViaNativeAndroidBridge('video', target.androidMediaId);
  }

  sessionFileRegistry.delete(videoId);
  const db = await openVideoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_VIDEOS, STORE_HANDLES, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_VIDEOS).delete(videoId);
    tx.objectStore(STORE_HANDLES).delete(videoId);
    tx.objectStore(STORE_BLOBS).delete(videoId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  const playlists = await listPlaylists();
  for (const pl of playlists) {
    if (pl.videoIds.includes(videoId)) {
      await savePlaylist({
        ...pl,
        videoIds: pl.videoIds.filter((id) => id !== videoId),
        updatedAtMs: Date.now(),
      });
    }
  }
}

export async function listPlaylists(): Promise<VideoPlaylist[]> {
  try {
    const db = await openVideoDb();
    return await new Promise<VideoPlaylist[]>((resolve) => {
      const tx = db.transaction(STORE_PLAYLISTS, 'readonly');
      const req = tx.objectStore(STORE_PLAYLISTS).getAll();
      req.onsuccess = () => {
        const list = (req.result as VideoPlaylist[]) || [];
        resolve(list.sort((a, b) => b.updatedAtMs - a.updatedAtMs));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function savePlaylist(playlist: VideoPlaylist): Promise<void> {
  const db = await openVideoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PLAYLISTS, 'readwrite');
    const req = tx.objectStore(STORE_PLAYLISTS).put(playlist);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function deletePlaylist(playlistId: string): Promise<void> {
  const db = await openVideoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PLAYLISTS, 'readwrite');
    const req = tx.objectStore(STORE_PLAYLISTS).delete(playlistId);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function listVideoHistory(limitCount = 100): Promise<VideoHistoryEntry[]> {
  try {
    const db = await openVideoDb();
    return await new Promise<VideoHistoryEntry[]>((resolve) => {
      const tx = db.transaction(STORE_HISTORY, 'readonly');
      const req = tx.objectStore(STORE_HISTORY).getAll();
      req.onsuccess = () => {
        const list = ((req.result as VideoHistoryEntry[]) || []).sort(
          (a, b) => b.playedAtMs - a.playedAtMs
        );
        resolve(list.slice(0, limitCount));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function clearVideoHistory(): Promise<void> {
  const db = await openVideoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite');
    const req = tx.objectStore(STORE_HISTORY).clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function deleteHistoryEntry(historyId: string): Promise<void> {
  const db = await openVideoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite');
    const req = tx.objectStore(STORE_HISTORY).delete(historyId);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
