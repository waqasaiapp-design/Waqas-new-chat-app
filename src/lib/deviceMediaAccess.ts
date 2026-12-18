import {
  GrantedMediaRootRecord,
  MediaPermissionState,
} from '../types/photoGallery';
import {
  importPhotoFiles,
  isLikelyImageFile,
  pruneMissingPhotosForRoot,
  syncExternalAppPhotos,
  upsertNativeAndroidPhotos,
} from './photoGalleryStore';
import { isLikelyVideoFile } from './videoCodecUtils';
import {
  importVideoFiles,
  pruneMissingVideosForRoot,
  syncExternalAppVideos,
  upsertNativeAndroidVideos,
} from './videoLibraryStore';
import { isLikelyAudioFile } from './audioMetadataUtils';
import {
  importAudioFiles,
  pruneMissingAudioForRoot,
  syncExternalAppAudio,
  upsertNativeAndroidAudio,
} from './audioPlayerStore';
import {
  isNativeAndroidBridgeAvailable,
  readNativeAndroidMediaSnapshot,
  requestNativeAndroidPermissions,
} from './nativeAndroidMediaBridge';

const DB_NAME = 'waqas-media-access-db';
const DB_VERSION = 1;
const STORE_ROOTS = 'roots';

interface StoredRootHandleEntry {
  id: string;
  name: string;
  handle: FileSystemDirectoryHandle;
  grantedAtMs: number;
  lastScannedAtMs: number;
  videoCount: number;
  photoCount: number;
  audioCount?: number;
}

interface PickerWindow extends Window {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
    startIn?: string;
  }) => Promise<FileSystemDirectoryHandle>;
  showOpenFilePicker?: (options?: {
    multiple?: boolean;
    types?: Array<{ description?: string; accept: Record<string, string[]> }>;
  }) => Promise<FileSystemFileHandle[]>;
}

type PermissionCapableDirectoryHandle = FileSystemDirectoryHandle & {
  queryPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  values?: () => AsyncIterable<FileSystemHandle>;
};

let dbPromise: Promise<IDBDatabase> | null = null;
let activeSyncPromise: Promise<MediaSyncSummary> | null = null;

function openAccessDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB unavailable'));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ROOTS)) {
        db.createObjectStore(STORE_ROOTS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

export interface GrantedRootHandleEntry extends StoredRootHandleEntry {}

export async function listGrantedMediaRootHandles(): Promise<GrantedRootHandleEntry[]> {
  return listStoredRootEntries();
}

async function listStoredRootEntries(): Promise<StoredRootHandleEntry[]> {
  try {
    const db = await openAccessDb();
    return await new Promise<StoredRootHandleEntry[]>((resolve) => {
      const tx = db.transaction(STORE_ROOTS, 'readonly');
      const req = tx.objectStore(STORE_ROOTS).getAll();
      req.onsuccess = () => resolve((req.result as StoredRootHandleEntry[]) || []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

async function saveStoredRootEntry(entry: StoredRootHandleEntry): Promise<void> {
  const db = await openAccessDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_ROOTS, 'readwrite');
    const req = tx.objectStore(STORE_ROOTS).put(entry);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function removeMediaRoot(rootId: string): Promise<void> {
  const db = await openAccessDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_ROOTS, 'readwrite');
    const req = tx.objectStore(STORE_ROOTS).delete(rootId);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export function getBrowserMediaApiSupport(): {
  supportsDirectoryPicker: boolean;
  supportsOpenFilePicker: boolean;
  hasNativeAndroidBridge: boolean;
} {
  if (typeof window === 'undefined') {
    return {
      supportsDirectoryPicker: false,
      supportsOpenFilePicker: false,
      hasNativeAndroidBridge: false,
    };
  }
  const w = window as PickerWindow;
  return {
    supportsDirectoryPicker: typeof w.showDirectoryPicker === 'function',
    supportsOpenFilePicker: typeof w.showOpenFilePicker === 'function',
    hasNativeAndroidBridge: isNativeAndroidBridgeAvailable(),
  };
}

export async function getMediaAccessStatus(): Promise<{
  permissionState: MediaPermissionState;
  roots: GrantedMediaRootRecord[];
  supportsDirectoryPicker: boolean;
  hasNativeAndroidBridge: boolean;
}> {
  const { supportsDirectoryPicker, hasNativeAndroidBridge } = getBrowserMediaApiSupport();
  const stored = await listStoredRootEntries();
  const roots: GrantedMediaRootRecord[] = stored.map((r) => ({
    id: r.id,
    name: r.name,
    grantedAtMs: r.grantedAtMs,
    lastScannedAtMs: r.lastScannedAtMs,
    videoCount: r.videoCount,
    photoCount: r.photoCount,
    audioCount: r.audioCount || 0,
  }));

  if (hasNativeAndroidBridge) {
    const snap = readNativeAndroidMediaSnapshot();
    if (snap?.permissionGranted) {
      return {
        permissionState: 'granted',
        roots,
        supportsDirectoryPicker,
        hasNativeAndroidBridge: true,
      };
    }
    return {
      permissionState: 'not-granted',
      roots,
      supportsDirectoryPicker,
      hasNativeAndroidBridge: true,
    };
  }

  if (stored.length === 0) {
    return {
      permissionState: supportsDirectoryPicker ? 'not-granted' : 'unsupported',
      roots,
      supportsDirectoryPicker,
      hasNativeAndroidBridge: false,
    };
  }

  let hasGranted = false;
  let hasPrompt = false;
  for (const r of stored) {
    const dir = r.handle as PermissionCapableDirectoryHandle;
    try {
      const state = dir.queryPermission
        ? await dir.queryPermission({ mode: 'read' })
        : 'granted';
      if (state === 'granted') hasGranted = true;
      else hasPrompt = true;
    } catch {
      hasPrompt = true;
    }
  }

  return {
    permissionState: hasGranted ? 'granted' : hasPrompt ? 'needs-reprompt' : 'not-granted',
    roots,
    supportsDirectoryPicker,
    hasNativeAndroidBridge: false,
  };
}

export interface MediaSyncProgress {
  phase: 'scanning' | 'videos' | 'photos' | 'audio' | 'done';
  message: string;
  done: number;
  total: number;
}

export interface MediaSyncSummary {
  newVideos: number;
  newPhotos: number;
  newAudio: number;
  removedVideos: number;
  removedPhotos: number;
  removedAudio: number;
  scannedRoots: number;
  permissionState: MediaPermissionState;
}

async function walkDirectoryHandle(
  dir: FileSystemDirectoryHandle,
  relPath: string,
  depth: number,
  videos: { files: File[]; folders: string[]; handles: FileSystemFileHandle[] },
  photos: { files: File[]; folders: string[]; handles: FileSystemFileHandle[] },
  audio: { files: File[]; folders: string[]; handles: FileSystemFileHandle[] }
): Promise<void> {
  if (depth > 6) return;
  const pDir = dir as PermissionCapableDirectoryHandle;
  if (!pDir.values) return;

  for await (const entry of pDir.values()) {
    // Skip hidden dot folders like .thumbnails / .Trash / .Android
    if (entry.name.startsWith('.')) continue;

    if (entry.kind === 'file') {
      try {
        const fh = entry as FileSystemFileHandle;
        const file = await fh.getFile();
        if (isLikelyVideoFile(file.name, file.type)) {
          videos.files.push(file);
          videos.folders.push(relPath);
          videos.handles.push(fh);
        } else if (isLikelyImageFile(file.name, file.type)) {
          photos.files.push(file);
          photos.folders.push(relPath);
          photos.handles.push(fh);
        } else if (isLikelyAudioFile(file.name, file.type)) {
          audio.files.push(file);
          audio.folders.push(relPath);
          audio.handles.push(fh);
        }
      } catch {
        // Ignore unreadable single entry
      }
    } else if (entry.kind === 'directory') {
      await walkDirectoryHandle(
        entry as FileSystemDirectoryHandle,
        `${relPath}/${entry.name}`,
        depth + 1,
        videos,
        photos,
        audio
      );
    }
  }
}

export async function syncAllAccessibleMedia(params: {
  myUid?: string | null;
  onProgress?: (p: MediaSyncProgress) => void;
}): Promise<MediaSyncSummary> {
  if (activeSyncPromise) return activeSyncPromise;

  activeSyncPromise = (async () => {
    let newVideos = 0;
    let newPhotos = 0;
    let newAudio = 0;
    let removedVideos = 0;
    let removedPhotos = 0;
    let removedAudio = 0;
    let scannedRoots = 0;

    params.onProgress?.({
      phase: 'scanning',
      message: 'Syncing WAQAS SHARE & cached chat media...',
      done: 0,
      total: 0,
    });

    const [extVideos, extPhotos, extAudio] = await Promise.all([
      syncExternalAppVideos(params.myUid).catch(() => 0),
      syncExternalAppPhotos(params.myUid).catch(() => 0),
      syncExternalAppAudio(params.myUid).catch(() => 0),
    ]);
    newVideos += extVideos;
    newPhotos += extPhotos;
    newAudio += extAudio;

    // Sync Native Android MediaStore Bridge if WAQAS CHAT is running in APK / WebView host
    if (isNativeAndroidBridgeAvailable()) {
      const snap = readNativeAndroidMediaSnapshot();
      if (snap?.permissionGranted) {
        scannedRoots += 1;
        params.onProgress?.({
          phase: 'scanning',
          message: 'Scanning Android MediaStore library...',
          done: 0,
          total: 0,
        });
        const [nv, np, na] = await Promise.all([
          snap.videos ? upsertNativeAndroidVideos(snap.videos) : 0,
          snap.photos ? upsertNativeAndroidPhotos(snap.photos) : 0,
          snap.audio ? upsertNativeAndroidAudio(snap.audio) : 0,
        ]);
        newVideos += nv;
        newPhotos += np;
        newAudio += na;
      }
    }

    const storedRoots = await listStoredRootEntries();
    for (const root of storedRoots) {
      const dir = root.handle as PermissionCapableDirectoryHandle;
      let perm: PermissionState = 'granted';
      try {
        if (dir.queryPermission) {
          perm = await dir.queryPermission({ mode: 'read' });
        }
      } catch {
        perm = 'prompt';
      }
      if (perm !== 'granted') continue;

      scannedRoots += 1;
      params.onProgress?.({
        phase: 'scanning',
        message: `Scanning folder "${root.name}"...`,
        done: 0,
        total: 0,
      });

      const foundVideos = {
        files: [] as File[],
        folders: [] as string[],
        handles: [] as FileSystemFileHandle[],
      };
      const foundPhotos = {
        files: [] as File[],
        folders: [] as string[],
        handles: [] as FileSystemFileHandle[],
      };
      const foundAudio = {
        files: [] as File[],
        folders: [] as string[],
        handles: [] as FileSystemFileHandle[],
      };

      await walkDirectoryHandle(
        root.handle,
        root.name || 'Device Media',
        0,
        foundVideos,
        foundPhotos,
        foundAudio
      );

      if (foundVideos.files.length > 0) {
        const resV = await importVideoFiles({
          files: foundVideos.files,
          folderNames: foundVideos.folders,
          handles: foundVideos.handles,
          origin: 'folder-handle',
          rootFolderId: root.id,
          onProgress: (done, total) =>
            params.onProgress?.({
              phase: 'videos',
              message: `Indexing videos in ${root.name} (${done}/${total})...`,
              done,
              total,
            }),
        });
        newVideos += resV.added.length;
        removedVideos += await pruneMissingVideosForRoot(root.id, resV.activeIds);
      } else {
        removedVideos += await pruneMissingVideosForRoot(root.id, new Set());
      }

      if (foundPhotos.files.length > 0) {
        const resP = await importPhotoFiles({
          files: foundPhotos.files,
          folderNames: foundPhotos.folders,
          handles: foundPhotos.handles,
          origin: 'folder-handle',
          rootFolderId: root.id,
          onProgress: (done, total) =>
            params.onProgress?.({
              phase: 'photos',
              message: `Indexing photos in ${root.name} (${done}/${total})...`,
              done,
              total,
            }),
        });
        newPhotos += resP.added.length;
        removedPhotos += await pruneMissingPhotosForRoot(root.id, resP.activeIds);
      } else {
        removedPhotos += await pruneMissingPhotosForRoot(root.id, new Set());
      }

      if (foundAudio.files.length > 0) {
        const resA = await importAudioFiles({
          files: foundAudio.files,
          folderNames: foundAudio.folders,
          handles: foundAudio.handles,
          origin: 'folder-handle',
          rootFolderId: root.id,
          onProgress: (done, total) =>
            params.onProgress?.({
              phase: 'audio',
              message: `Indexing audio in ${root.name} (${done}/${total})...`,
              done,
              total,
            }),
        });
        newAudio += resA.added.length;
        removedAudio += await pruneMissingAudioForRoot(root.id, resA.activeIds);
      } else {
        removedAudio += await pruneMissingAudioForRoot(root.id, new Set());
      }

      await saveStoredRootEntry({
        ...root,
        lastScannedAtMs: Date.now(),
        videoCount: foundVideos.files.length,
        photoCount: foundPhotos.files.length,
        audioCount: foundAudio.files.length,
      }).catch(() => {});
    }

    const status = await getMediaAccessStatus();
    params.onProgress?.({
      phase: 'done',
      message: 'Media gallery up to date.',
      done: 1,
      total: 1,
    });

    return {
      newVideos,
      newPhotos,
      newAudio,
      removedVideos,
      removedPhotos,
      removedAudio,
      scannedRoots,
      permissionState: status.permissionState,
    };
  })().finally(() => {
    activeSyncPromise = null;
  });

  return activeSyncPromise;
}

export async function grantMediaFolderAccess(params: {
  myUid?: string | null;
  onProgress?: (p: MediaSyncProgress) => void;
}): Promise<{
  outcome: 'granted' | 'canceled' | 'unsupported';
  summary?: MediaSyncSummary;
  folderName?: string;
}> {
  if (isNativeAndroidBridgeAvailable()) {
    const ok = requestNativeAndroidPermissions();
    if (ok) {
      const summary = await syncAllAccessibleMedia({
        myUid: params.myUid,
        onProgress: params.onProgress,
      });
      return {
        outcome: 'granted',
        summary,
        folderName: 'Android MediaStore',
      };
    }
    return { outcome: 'canceled' };
  }

  const pickerWin = window as PickerWindow;
  if (typeof pickerWin.showDirectoryPicker !== 'function') {
    return { outcome: 'unsupported' };
  }

  try {
    const dirHandle = await pickerWin.showDirectoryPicker({
      id: 'waqas_media_gallery',
      mode: 'read',
      startIn: 'pictures',
    });

    const existing = await listStoredRootEntries();
    let matchedId = '';
    for (const root of existing) {
      try {
        if (await root.handle.isSameEntry(dirHandle)) {
          matchedId = root.id;
          break;
        }
      } catch {
        if (root.name === dirHandle.name) {
          matchedId = root.id;
          break;
        }
      }
    }

    const rootId = matchedId || `root_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    await saveStoredRootEntry({
      id: rootId,
      name: dirHandle.name || 'Device Media',
      handle: dirHandle,
      grantedAtMs: Date.now(),
      lastScannedAtMs: 0,
      videoCount: 0,
      photoCount: 0,
      audioCount: 0,
    });

    const summary = await syncAllAccessibleMedia({
      myUid: params.myUid,
      onProgress: params.onProgress,
    });

    return {
      outcome: 'granted',
      summary,
      folderName: dirHandle.name,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { outcome: 'canceled' };
    }
    return { outcome: 'unsupported' };
  }
}

export async function reauthorizeMediaRoots(params: {
  myUid?: string | null;
  onProgress?: (p: MediaSyncProgress) => void;
}): Promise<{ grantedCount: number; summary: MediaSyncSummary }> {
  if (isNativeAndroidBridgeAvailable()) {
    const ok = requestNativeAndroidPermissions();
    const summary = await syncAllAccessibleMedia(params);
    return { grantedCount: ok ? 1 : 0, summary };
  }

  const stored = await listStoredRootEntries();
  let grantedCount = 0;
  for (const r of stored) {
    const dir = r.handle as PermissionCapableDirectoryHandle;
    try {
      let state: PermissionState = dir.queryPermission
        ? await dir.queryPermission({ mode: 'read' })
        : 'granted';
      if (state !== 'granted' && dir.requestPermission) {
        state = await dir.requestPermission({ mode: 'read' });
      }
      if (state === 'granted') grantedCount += 1;
    } catch {
      // user declined
    }
  }
  const summary = await syncAllAccessibleMedia(params);
  return { grantedCount, summary };
}

/**
 * Fallback importer when a browser uses multi-file picker or <input webkitdirectory>:
 * Strictly separates Videos -> VIDEO GALLERY, Photos -> PHOTO GALLERY, Audio -> AUDIO PLAYER.
 */
export async function importMixedMediaFilesStrict(params: {
  files: File[];
  origin?: 'local-file' | 'folder-handle';
  onProgress?: (p: MediaSyncProgress) => void;
}): Promise<{
  addedVideos: number;
  addedPhotos: number;
  addedAudio: number;
  skippedCount: number;
  photoQuotaExceeded: boolean;
  photoFailedBlobCount: number;
}> {
  const videoFiles: File[] = [];
  const photoFiles: File[] = [];
  const audioFiles: File[] = [];
  let skippedCount = 0;

  for (const f of params.files) {
    if (isLikelyVideoFile(f.name, f.type)) {
      videoFiles.push(f);
    } else if (isLikelyImageFile(f.name, f.type)) {
      photoFiles.push(f);
    } else if (isLikelyAudioFile(f.name, f.type)) {
      audioFiles.push(f);
    } else {
      skippedCount += 1;
    }
  }

  let addedVideos = 0;
  let addedPhotos = 0;
  let addedAudio = 0;
  let photoQuotaExceeded = false;
  let photoFailedBlobCount = 0;

  if (videoFiles.length > 0) {
    const resV = await importVideoFiles({
      files: videoFiles,
      origin: params.origin || 'local-file',
      onProgress: (done, total) =>
        params.onProgress?.({
          phase: 'videos',
          message: `Adding videos to VIDEO GALLERY (${done}/${total})...`,
          done,
          total,
        }),
    });
    addedVideos = resV.added.length;
  }

  if (photoFiles.length > 0) {
    const resP = await importPhotoFiles({
      files: photoFiles,
      origin: params.origin || 'local-file',
      onProgress: (done, total) =>
        params.onProgress?.({
          phase: 'photos',
          message: `Adding photos to PHOTO GALLERY (${done}/${total})...`,
          done,
          total,
        }),
    });
    addedPhotos = resP.added.length;
    photoQuotaExceeded = resP.quotaExceeded;
    photoFailedBlobCount = resP.failedBlobCount;
  }

  if (audioFiles.length > 0) {
    const resA = await importAudioFiles({
      files: audioFiles,
      origin: params.origin || 'local-file',
      onProgress: (done, total) =>
        params.onProgress?.({
          phase: 'audio',
          message: `Adding audio tracks to AUDIO PLAYER (${done}/${total})...`,
          done,
          total,
        }),
    });
    addedAudio = resA.added.length;
  }

  return {
    addedVideos,
    addedPhotos,
    addedAudio,
    skippedCount,
    photoQuotaExceeded,
    photoFailedBlobCount,
  };
}
