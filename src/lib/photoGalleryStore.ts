import { listNearbyMessages } from './nearbyStore';
import { loadCachedInbox, loadCachedMessages } from './offlineStore';
import {
  AndroidBridgePhotoItem,
  deleteViaNativeAndroidBridge,
  readNativeAndroidStorageStats,
} from './nativeAndroidMediaBridge';
import { getExtensionFromName } from './videoCodecUtils';
import { PhotoLibraryItem } from '../types/photoGallery';

export function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number; message?: string };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014 ||
    (typeof e.message === 'string' && e.message.toLowerCase().includes('quota'))
  );
}

export interface PhotoStorageSummary {
  photoCount: number;
  totalPhotoBytes: number;
  storedBlobCount: number;
  availableBytes: number | null;
  totalQuotaBytes: number | null;
  source: 'android-statfs' | 'browser-quota' | 'unavailable';
  lowStorage: boolean;
}

export const ACCEPTED_IMAGE_EXTENSIONS = [
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'heic',
  'heif',
  'avif',
  'bmp',
];

export const IMAGE_PICKER_ACCEPT =
  'image/*,.jpg,.jpeg,.png,.webp,.gif,.heic,.heif,.avif,.bmp';

export const MEDIA_PICKER_ACCEPT = `${IMAGE_PICKER_ACCEPT},video/*,.mp4,.mkv,.avi,.mov,.webm,.3gp,.m4v,.ts,.mts,.m2ts,.ogv,.flv,.wmv,audio/*,.mp3,.m4a,.aac,.wav,.ogg,.opus,.flac,.wma`;

const DB_NAME = 'waqas-photo-gallery-db';
const DB_VERSION = 1;
const STORE_PHOTOS = 'photos';
const STORE_HANDLES = 'handles';
const STORE_BLOBS = 'blobs';

let dbPromise: Promise<IDBDatabase> | null = null;
const sessionPhotoRegistry = new Map<string, File | Blob>();

export function isLikelyImageFile(fileName: string, mimeType?: string): boolean {
  const mime = (mimeType || '').toLowerCase();
  if (mime.startsWith('image/')) {
    return !mime.includes('svg');
  }
  const ext = getExtensionFromName(fileName);
  return ACCEPTED_IMAGE_EXTENSIONS.includes(ext);
}

function openPhotoDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable in this browser.'));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PHOTOS)) {
        const s = db.createObjectStore(STORE_PHOTOS, { keyPath: 'id' });
        s.createIndex('takenAtMs', 'takenAtMs', { unique: false });
        s.createIndex('addedAtMs', 'addedAtMs', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_HANDLES)) {
        db.createObjectStore(STORE_HANDLES);
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS);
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

export async function listLibraryPhotos(): Promise<PhotoLibraryItem[]> {
  try {
    const db = await openPhotoDb();
    return await new Promise<PhotoLibraryItem[]>((resolve) => {
      const tx = db.transaction(STORE_PHOTOS, 'readonly');
      const req = tx.objectStore(STORE_PHOTOS).getAll();
      req.onsuccess = () => {
        const list = (req.result as PhotoLibraryItem[]) || [];
        resolve(list.sort((a, b) => (b.takenAtMs || b.addedAtMs) - (a.takenAtMs || a.addedAtMs)));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveLibraryPhoto(item: PhotoLibraryItem): Promise<void> {
  const db = await openPhotoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PHOTOS, 'readwrite');
    const req = tx.objectStore(STORE_PHOTOS).put(item);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function savePhotoFileHandle(id: string, handle: FileSystemFileHandle): Promise<void> {
  const db = await openPhotoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HANDLES, 'readwrite');
    const req = tx.objectStore(STORE_HANDLES).put(handle, id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function getPhotoFileHandle(id: string): Promise<FileSystemFileHandle | null> {
  try {
    const db = await openPhotoDb();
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

async function savePhotoBlob(id: string, blob: Blob): Promise<void> {
  const db = await openPhotoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BLOBS, 'readwrite');
    const req = tx.objectStore(STORE_BLOBS).put(blob, id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function getPhotoBlob(id: string): Promise<Blob | null> {
  try {
    const db = await openPhotoDb();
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

export function registerSessionPhotoFile(id: string, file: File | Blob): void {
  sessionPhotoRegistry.set(id, file);
}

export async function probeImageMetadataAndThumbnail(
  source: File | Blob | string
): Promise<{ width: number; height: number; thumbnailDataUrl: string }> {
  if (typeof document === 'undefined') {
    return { width: 0, height: 0, thumbnailDataUrl: '' };
  }

  // Fast path: createImageBitmap respects EXIF orientation and avoids DOM Image memory churn
  if (typeof source !== 'string' && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(source, {
        imageOrientation: 'from-image',
      }).catch(() => createImageBitmap(source));
      const w = bitmap.width || 0;
      const h = bitmap.height || 0;
      let thumbnailDataUrl = '';
      if (w > 0 && h > 0) {
        const maxDim = 420;
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          thumbnailDataUrl = canvas.toDataURL('image/jpeg', 0.8);
        }
      }
      bitmap.close();
      if (w > 0 && thumbnailDataUrl) {
        return { width: w, height: h, thumbnailDataUrl };
      }
    } catch {
      // Fall through to HTMLImageElement decoder
    }
  }

  const isObjUrl = typeof source !== 'string';
  const srcUrl = isObjUrl ? URL.createObjectURL(source) : source;

  try {
    return await new Promise((resolve) => {
      let settled = false;
      const img = new Image();
      if (!isObjUrl && srcUrl.startsWith('http')) {
        img.crossOrigin = 'anonymous';
      }

      const finish = (res: { width: number; height: number; thumbnailDataUrl: string }) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        if (isObjUrl) {
          URL.revokeObjectURL(srcUrl);
        }
        resolve(res);
      };

      const timer = window.setTimeout(() => {
        finish({ width: 0, height: 0, thumbnailDataUrl: '' });
      }, 4500);

      img.onload = () => {
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        let thumbnailDataUrl = '';
        try {
          if (w > 0 && h > 0) {
            const maxDim = 420;
            const scale = Math.min(1, maxDim / Math.max(w, h));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(w * scale));
            canvas.height = Math.max(1, Math.round(h * scale));
            const ctx = canvas.getContext('2d');
            if (ctx) {
              ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
              thumbnailDataUrl = canvas.toDataURL('image/jpeg', 0.8);
            }
          }
        } catch {
          thumbnailDataUrl = '';
        }
        finish({ width: w, height: h, thumbnailDataUrl });
      };

      img.onerror = () => {
        finish({ width: 0, height: 0, thumbnailDataUrl: '' });
      };

      img.src = srcUrl;
    });
  } catch {
    if (isObjUrl) URL.revokeObjectURL(srcUrl);
    return { width: 0, height: 0, thumbnailDataUrl: '' };
  }
}

export async function importPhotoFiles(params: {
  files: File[];
  folderNames?: string[];
  handles?: Array<FileSystemFileHandle | undefined>;
  origin?: PhotoLibraryItem['origin'];
  rootFolderId?: string;
  onProgress?: (done: number, total: number) => void;
}): Promise<{
  added: PhotoLibraryItem[];
  skippedCount: number;
  activeIds: Set<string>;
  quotaExceeded: boolean;
  failedBlobCount: number;
}> {
  const existing = await listLibraryPhotos();
  const added: PhotoLibraryItem[] = [];
  const activeIds = new Set<string>();
  let skippedCount = 0;
  let quotaExceeded = false;
  let failedBlobCount = 0;

  for (let i = 0; i < params.files.length; i += 1) {
    const file = params.files[i];
    if (!isLikelyImageFile(file.name, file.type)) {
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
            .join('/') || 'Device Photos'
        : 'Camera / Selected');

    const duplicate = existing.find(
      (item) =>
        item.fileName === file.name &&
        item.sizeBytes === file.size &&
        (item.folderName === folderName || !params.rootFolderId)
    );

    const id =
      duplicate?.id || `pho_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    activeIds.add(id);

    registerSessionPhotoFile(id, file);

    const handle = params.handles?.[i];
    if (handle) {
      await savePhotoFileHandle(id, handle).catch(() => {});
    }

    // Persist local photos (<=25MB) when browser does not expose persistent FileSystemFileHandle (e.g. Android)
    let savedBlob = Boolean(duplicate?.hasStoredBlob);
    if (!handle && file.size > 0 && file.size <= 25 * 1024 * 1024 && !savedBlob) {
      if (quotaExceeded) {
        failedBlobCount += 1;
      } else {
        try {
          await savePhotoBlob(id, file);
          savedBlob = true;
        } catch (err) {
          failedBlobCount += 1;
          if (isQuotaExceededError(err)) {
            quotaExceeded = true;
          }
        }
      }
    }

    const canReuseMeta = Boolean(
      duplicate &&
        duplicate.width > 0 &&
        duplicate.thumbnailDataUrl &&
        duplicate.thumbnailDataUrl.length > 100
    );
    const probe = canReuseMeta
      ? {
          width: duplicate!.width,
          height: duplicate!.height,
          thumbnailDataUrl: duplicate!.thumbnailDataUrl,
        }
      : await probeImageMetadataAndThumbnail(file);

    const ext = getExtensionFromName(file.name);
    const titleWithoutExt = file.name.replace(/\.[^.]+$/, '') || file.name;
    const takenAtMs =
      file.lastModified && file.lastModified > 0
        ? file.lastModified
        : duplicate?.takenAtMs || Date.now();

    const entry: PhotoLibraryItem = {
      id,
      title: duplicate?.title || titleWithoutExt,
      fileName: file.name,
      folderName: duplicate?.folderName || folderName,
      origin: params.origin || duplicate?.origin || (handle ? 'folder-handle' : 'local-file'),
      sizeBytes: file.size,
      width: probe.width || duplicate?.width || 0,
      height: probe.height || duplicate?.height || 0,
      mimeType: file.type || (ext ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : 'image/jpeg'),
      extension: ext,
      thumbnailDataUrl: probe.thumbnailDataUrl || duplicate?.thumbnailDataUrl || '',
      takenAtMs,
      addedAtMs: duplicate?.addedAtMs || Date.now(),
      isFavorite: duplicate?.isFavorite || false,
      hasStoredHandle: Boolean(handle) || duplicate?.hasStoredHandle,
      hasStoredBlob: savedBlob,
      rootFolderId: params.rootFolderId || duplicate?.rootFolderId,
    };

    await saveLibraryPhoto(entry).catch((err) => {
      if (isQuotaExceededError(err)) {
        quotaExceeded = true;
      }
    });
    if (!duplicate) {
      added.push(entry);
    }
    params.onProgress?.(i + 1, params.files.length);
  }

  return { added, skippedCount, activeIds, quotaExceeded, failedBlobCount };
}

export async function upsertNativeAndroidPhotos(items: AndroidBridgePhotoItem[]): Promise<number> {
  const existing = await listLibraryPhotos();
  let newlyAdded = 0;
  const activeAndroidIds = new Set<string>();

  for (const raw of items) {
    activeAndroidIds.add(raw.id);
    const id = `and_pho_${raw.id}`;
    const prev = existing.find((p) => p.id === id || p.androidMediaId === raw.id);
    const entry: PhotoLibraryItem = {
      id,
      title: raw.title || prev?.title || raw.fileName.replace(/\.[^.]+$/, '') || 'Photo',
      fileName: raw.fileName,
      folderName: raw.folderName || 'Device Photos',
      origin: 'android-mediastore',
      sizeBytes: raw.sizeBytes || prev?.sizeBytes || 0,
      width: raw.width || prev?.width || 0,
      height: raw.height || prev?.height || 0,
      mimeType: raw.mimeType || 'image/jpeg',
      extension: getExtensionFromName(raw.fileName) || 'jpg',
      thumbnailDataUrl: raw.thumbnailDataUrl || prev?.thumbnailDataUrl || '',
      takenAtMs: raw.takenAtMs || prev?.takenAtMs || Date.now(),
      addedAtMs: prev?.addedAtMs || raw.takenAtMs || Date.now(),
      isFavorite: prev?.isFavorite || false,
      remoteUrl: raw.photoUri,
      androidMediaId: raw.id,
    };
    await saveLibraryPhoto(entry);
    if (!prev) newlyAdded += 1;
  }

  for (const prev of existing) {
    if (
      prev.origin === 'android-mediastore' &&
      prev.androidMediaId &&
      !activeAndroidIds.has(prev.androidMediaId)
    ) {
      await deletePhotoItem(prev).catch(() => {});
    }
  }

  return newlyAdded;
}

export async function pruneMissingPhotosForRoot(
  rootFolderId: string,
  presentIds: Set<string>
): Promise<number> {
  const existing = await listLibraryPhotos();
  const stale = existing.filter(
    (p) => p.rootFolderId === rootFolderId && !presentIds.has(p.id)
  );
  if (stale.length === 0) return 0;

  const db = await openPhotoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_PHOTOS, STORE_HANDLES, STORE_BLOBS], 'readwrite');
    for (const item of stale) {
      sessionPhotoRegistry.delete(item.id);
      tx.objectStore(STORE_PHOTOS).delete(item.id);
      tx.objectStore(STORE_HANDLES).delete(item.id);
      tx.objectStore(STORE_BLOBS).delete(item.id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return stale.length;
}

export async function syncExternalAppPhotos(myUid?: string | null): Promise<number> {
  const existing = await listLibraryPhotos();
  let newlyAdded = 0;

  try {
    const nearbyMsgs = await listNearbyMessages();
    for (const msg of nearbyMsgs) {
      if (!msg.mediaDataUrl) continue;
      const name = msg.mediaName || `waqas_share_${msg.id}.jpg`;
      const mime = msg.mediaMime || '';
      if (!isLikelyImageFile(name, mime)) continue;

      if (existing.some((p) => p.nearbyMessageId === msg.id)) continue;

      const entry: PhotoLibraryItem = {
        id: `share_img_${msg.id}`,
        title: name.replace(/\.[^.]+$/, '') || 'WAQAS Share Photo',
        fileName: name,
        folderName: 'WAQAS SHARE',
        origin: 'waqas-share',
        sizeBytes: msg.mediaSize || 0,
        width: 0,
        height: 0,
        mimeType: mime || 'image/jpeg',
        extension: getExtensionFromName(name) || 'jpg',
        thumbnailDataUrl: msg.mediaDataUrl.startsWith('data:image/') ? msg.mediaDataUrl : '',
        takenAtMs: msg.timestamp || Date.now(),
        addedAtMs: msg.timestamp || Date.now(),
        isFavorite: false,
        nearbyMessageId: msg.id,
        remoteUrl: msg.mediaDataUrl,
      };
      await saveLibraryPhoto(entry);
      existing.push(entry);
      newlyAdded += 1;
    }
  } catch {
    // ignore
  }

  if (myUid) {
    try {
      const inbox = await loadCachedInbox(myUid);
      for (const conv of inbox) {
        const msgs = await loadCachedMessages(conv.convId);
        for (const m of msgs) {
          if (!m.mediaUrl || m.deletedForEveryone || m.viewOnce) continue;
          const fileName = m.mediaName || `chat_photo_${m.id}.jpg`;
          const isImg =
            m.type === 'image' || isLikelyImageFile(fileName, m.mediaMime || '');
          if (!isImg) continue;

          if (existing.some((p) => p.remoteUrl === m.mediaUrl || p.id === `chat_img_${m.id}`)) {
            continue;
          }
          const isIncoming = m.senderId !== myUid;
          const tsVal =
            typeof (m.createdAt as { toMillis?: () => number })?.toMillis === 'function'
              ? (m.createdAt as { toMillis: () => number }).toMillis()
              : typeof m.createdAt === 'number'
                ? m.createdAt
                : Date.now();

          const entry: PhotoLibraryItem = {
            id: `chat_img_${m.id}`,
            title: fileName.replace(/\.[^.]+$/, '') || 'Chat Photo',
            fileName,
            folderName: conv.title || (isIncoming ? 'Received Chats' : 'Sent Chats'),
            origin: isIncoming ? 'waqas-share' : 'chat-download',
            sizeBytes: m.mediaSize || 0,
            width: 0,
            height: 0,
            mimeType: m.mediaMime || 'image/jpeg',
            extension: getExtensionFromName(fileName) || 'jpg',
            thumbnailDataUrl: '',
            takenAtMs: tsVal,
            addedAtMs: Date.now(),
            isFavorite: false,
            remoteUrl: m.mediaUrl,
            sourceConvId: conv.convId,
          };
          await saveLibraryPhoto(entry);
          existing.push(entry);
          newlyAdded += 1;
        }
      }
    } catch {
      // ignore
    }
  }

  return newlyAdded;
}

export async function saveOfflinePhotoBlob(
  item: PhotoLibraryItem,
  blob: Blob
): Promise<PhotoLibraryItem> {
  registerSessionPhotoFile(item.id, blob);
  let savedBlob = false;
  if (blob.size > 0 && blob.size <= 35 * 1024 * 1024) {
    try {
      await savePhotoBlob(item.id, blob);
      savedBlob = true;
    } catch {
      savedBlob = false;
    }
  }
  const probe = await probeImageMetadataAndThumbnail(blob);
  const updated: PhotoLibraryItem = {
    ...item,
    sizeBytes: blob.size || item.sizeBytes,
    width: probe.width || item.width,
    height: probe.height || item.height,
    thumbnailDataUrl: probe.thumbnailDataUrl || item.thumbnailDataUrl,
    hasStoredBlob: savedBlob || item.hasStoredBlob,
  };
  await saveLibraryPhoto(updated);
  return updated;
}

export async function getPhotoStorageSummary(
  photos?: PhotoLibraryItem[]
): Promise<PhotoStorageSummary> {
  const list = photos || (await listLibraryPhotos());
  let totalPhotoBytes = 0;
  let storedBlobCount = 0;
  for (const p of list) {
    totalPhotoBytes += p.sizeBytes || 0;
    if (p.hasStoredBlob) storedBlobCount += 1;
  }

  let availableBytes: number | null = null;
  let totalQuotaBytes: number | null = null;
  let source: PhotoStorageSummary['source'] = 'unavailable';

  const nativeStats = readNativeAndroidStorageStats();
  if (nativeStats) {
    availableBytes = nativeStats.availableBytes;
    totalQuotaBytes = nativeStats.totalBytes;
    source = 'android-statfs';
  } else if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number' && Number.isFinite(est.quota)) {
        const usage = typeof est.usage === 'number' && Number.isFinite(est.usage) ? est.usage : 0;
        totalQuotaBytes = est.quota;
        availableBytes = Math.max(0, est.quota - usage);
        source = 'browser-quota';
      }
    } catch {
      // ignore unsupported estimate
    }
  }

  const lowStorage =
    availableBytes !== null &&
    (availableBytes < 150 * 1024 * 1024 ||
      (totalQuotaBytes !== null && totalQuotaBytes > 0 && availableBytes / totalQuotaBytes < 0.08));

  return {
    photoCount: list.length,
    totalPhotoBytes,
    storedBlobCount,
    availableBytes,
    totalQuotaBytes,
    source,
    lowStorage,
  };
}

export async function repairMissingPhotoThumbnail(
  item: PhotoLibraryItem
): Promise<string | null> {
  if (item.thumbnailDataUrl) return item.thumbnailDataUrl;
  const mem = sessionPhotoRegistry.get(item.id);
  const blob = mem || (item.hasStoredBlob ? await getPhotoBlob(item.id) : null);
  if (!blob) return null;
  try {
    const probe = await probeImageMetadataAndThumbnail(blob);
    if (!probe.thumbnailDataUrl) return null;
    await saveLibraryPhoto({
      ...item,
      width: probe.width || item.width,
      height: probe.height || item.height,
      thumbnailDataUrl: probe.thumbnailDataUrl,
    }).catch(() => {});
    return probe.thumbnailDataUrl;
  } catch {
    return null;
  }
}

export type ResolvedPlayablePhoto =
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

export async function resolvePlayablePhotoSource(
  item: PhotoLibraryItem
): Promise<ResolvedPlayablePhoto> {
  const memFile = sessionPhotoRegistry.get(item.id);
  if (memFile) {
    return {
      ok: true,
      url: URL.createObjectURL(memFile),
      blob: memFile,
      revokeOnCleanup: true,
      isOfflineReady: true,
    };
  }

  if (item.hasStoredHandle) {
    const handle = await getPhotoFileHandle(item.id);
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
          sessionPhotoRegistry.set(item.id, file);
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
          reason:
            'Folder/file read permission expired after restart. Tap "Re-allow Folder Access" or relink.',
        };
      } catch {
        // File might have been moved/deleted on disk
      }
    }
  }

  if (item.hasStoredBlob) {
    const blob = await getPhotoBlob(item.id);
    if (blob) {
      sessionPhotoRegistry.set(item.id, blob);
      return {
        ok: true,
        url: URL.createObjectURL(blob),
        blob,
        revokeOnCleanup: true,
        isOfflineReady: true,
      };
    }
  }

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
          'This chat photo is not cached offline yet. Reconnect once or save it for offline viewing.',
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
      'Browser security cleared transient file access after reload. Grant Folder Access on Chromium/Android for persistent offline discovery.',
  };
}

export async function toggleFavoritePhoto(photoId: string): Promise<boolean> {
  const list = await listLibraryPhotos();
  const target = list.find((p) => p.id === photoId);
  if (!target) return false;
  const next = !target.isFavorite;
  await saveLibraryPhoto({ ...target, isFavorite: next });
  return next;
}

export async function deletePhotoItem(
  item: PhotoLibraryItem
): Promise<{ deletedFromDisk: boolean; message: string }> {
  let deletedFromDisk = false;
  let message = 'Photo removed from PHOTO GALLERY.';

  if (item.androidMediaId) {
    deletedFromDisk = deleteViaNativeAndroidBridge('photo', item.androidMediaId);
    if (deletedFromDisk) {
      message = `Requested Android MediaStore delete for "${item.fileName}".`;
    }
  } else {
    const handle = await getPhotoFileHandle(item.id);
    if (handle) {
      const removable = handle as FileSystemFileHandle & {
        remove?: () => Promise<void>;
        requestPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
      };
      if (typeof removable.remove === 'function') {
        try {
          if (removable.requestPermission) {
            const perm = await removable.requestPermission({ mode: 'readwrite' });
            if (perm !== 'granted') throw new Error('Write permission denied');
          }
          await removable.remove();
          deletedFromDisk = true;
          message = `Deleted "${item.fileName}" from device storage and PHOTO GALLERY.`;
        } catch {
          message =
            'Removed from PHOTO GALLERY (browser/OS restricted direct deletion from device storage).';
        }
      }
    }
  }

  sessionPhotoRegistry.delete(item.id);
  const db = await openPhotoDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_PHOTOS, STORE_HANDLES, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_PHOTOS).delete(item.id);
    tx.objectStore(STORE_HANDLES).delete(item.id);
    tx.objectStore(STORE_BLOBS).delete(item.id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  return { deletedFromDisk, message };
}
