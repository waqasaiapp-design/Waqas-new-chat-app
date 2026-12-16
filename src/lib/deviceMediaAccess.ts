import {
  GrantedMediaRootRecord,
  MediaPermissionState,
} from '../types/photoGallery';
import {
  importPhotoFiles,
  isLikelyImageFile,
  pruneMissingPhotosForRoot,
  syncExternalAppPhotos,
} from './photoGalleryStore';
import { isLikelyVideoFile } from './videoCodecUtils';
import {
  importVideoFiles,
  pruneMissingVideosForRoot,
  syncExternalAppVideos,
} from './videoLibraryStore';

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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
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
} {
  if (typeof window === 'undefined') {
    return { supportsDirectoryPicker: false, supportsOpenFilePicker: false };
  }
  const w = window as PickerWindow;
  return {
    supportsDirectoryPicker: typeof w.showDirectoryPicker === 'function',
    supportsOpenFilePicker: typeof w.showOpenFilePicker === 'function',
  };
}

export async function getMediaAccessStatus(): Promise<{
  permissionState: MediaPermissionState;
  roots: GrantedMediaRootRecord[];
  supportsDirectoryPicker: boolean;
}> {
  const { supportsDirectoryPicker } = getBrowserMediaApiSupport();
  const stored = await listStoredRootEntries();
  const roots: GrantedMediaRootRecord[] = stored.map((r) => ({
    id: r.id,
    name: r.name,
    grantedAtMs: r.grantedAtMs,
    lastScannedAtMs: r.lastScannedAtMs,
    videoCount: r.videoCount,
    photoCount: r.photoCount,
  }));

  if (stored.length === 0) {
    return {
      permissionState: supportsDirectoryPicker ? 'not-granted' : 'unsupported',
      roots,
      supportsDirectoryPicker,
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
  };
}

export interface MediaSyncProgress {
  phase: 'scanning' | 'videos' | 'photos' | 'done';
  message: string;
  done: number;
  total: number;
}

export interface MediaSyncSummary {
  newVideos: number;
  newPhotos: number;
  removedVideos: number;
  removedPhotos: number;
  scannedRoots: number;
  permissionState: MediaPermissionState;
}

async function walkDirectoryHandle(
  dir: FileSystemDirectoryHandle,
  relPath: string,
  depth: number,
  videos: { files: File[]; folders: string[]; handles: FileSystemFileHandle[] },
  photos: { files: File[]; folders: string[]; handles: FileSystemFileHandle[] }
): Promise<void> {
  if (depth > 5) return;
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
        photos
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
    let removedVideos = 0;
    let removedPhotos = 0;
    let scannedRoots = 0;

    params.onProgress?.({
      phase: 'scanning',
      message: 'Syncing WAQAS SHARE & cached chat media...',
      done: 0,
      total: 0,
    });

    const [extVideos, extPhotos] = await Promise.all([
      syncExternalAppVideos(params.myUid).catch(() => 0),
      syncExternalAppPhotos(params.myUid).catch(() => 0),
    ]);
    newVideos += extVideos;
    newPhotos += extPhotos;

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

      await walkDirectoryHandle(root.handle, root.name || 'Device Media', 0, foundVideos, foundPhotos);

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

      await saveStoredRootEntry({
        ...root,
        lastScannedAtMs: Date.now(),
        videoCount: foundVideos.files.length,
        photoCount: foundPhotos.files.length,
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
      removedVideos,
      removedPhotos,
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
    // In some embedded iframes / browsers showDirectoryPicker throws SecurityError
    return { outcome: 'unsupported' };
  }
}

export async function reauthorizeMediaRoots(params: {
  myUid?: string | null;
  onProgress?: (p: MediaSyncProgress) => void;
}): Promise<{ grantedCount: number; summary: MediaSyncSummary }> {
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
      // user declined this root
    }
  }
  const summary = await syncAllAccessibleMedia(params);
  return { grantedCount, summary };
}

/**
 * Fallback importer when a browser only exposes <input webkitdirectory> or multi-file picker:
 * Strictly separates videos into VIDEO GALLERY and images into PHOTO GALLERY.
 */
export async function importMixedMediaFilesStrict(params: {
  files: File[];
  origin?: 'local-file' | 'folder-handle';
  onProgress?: (p: MediaSyncProgress) => void;
}): Promise<{ addedVideos: number; addedPhotos: number; skippedCount: number }> {
  const videoFiles: File[] = [];
  const photoFiles: File[] = [];
  let skippedCount = 0;

  for (const f of params.files) {
    if (isLikelyVideoFile(f.name, f.type)) {
      videoFiles.push(f);
    } else if (isLikelyImageFile(f.name, f.type)) {
      photoFiles.push(f);
    } else {
      skippedCount += 1;
    }
  }

  let addedVideos = 0;
  let addedPhotos = 0;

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
  }

  return { addedVideos, addedPhotos, skippedCount };
}
