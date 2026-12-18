import {
  ShareDiscoveredItem,
  ShareRootRecord,
  ShareStorageEstimate,
  ShareTransferHistoryRecord,
  ShareTransferSessionState,
} from '../types/waqasShare';
import { readNativeAndroidStorageStats } from './nativeAndroidMediaBridge';

const DB_NAME = 'waqas-share-db';
const DB_VERSION = 1;
const STORE_ITEMS = 'items';
const STORE_HANDLES = 'handles';
const STORE_BLOBS = 'blobs';
const STORE_ROOTS = 'roots';
const STORE_HISTORY = 'history';
const STORE_SESSIONS = 'sessions';

export interface StoredShareRootEntry extends ShareRootRecord {
  handle: FileSystemDirectoryHandle;
}

let dbPromise: Promise<IDBDatabase> | null = null;
const sessionFileMap = new Map<string, File | Blob>();

function openShareDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable in this environment.'));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ITEMS)) {
        const s = db.createObjectStore(STORE_ITEMS, { keyPath: 'id' });
        s.createIndex('fingerprint', 'fingerprint', { unique: false });
        s.createIndex('kind', 'kind', { unique: false });
        s.createIndex('rootFolderId', 'rootFolderId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_HANDLES)) {
        db.createObjectStore(STORE_HANDLES);
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS);
      }
      if (!db.objectStoreNames.contains(STORE_ROOTS)) {
        db.createObjectStore(STORE_ROOTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        const h = db.createObjectStore(STORE_HISTORY, { keyPath: 'id' });
        h.createIndex('completedAtMs', 'completedAtMs', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
        db.createObjectStore(STORE_SESSIONS, { keyPath: 'sessionId' });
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

export function registerShareSessionFile(itemId: string, file: File | Blob): void {
  sessionFileMap.set(itemId, file);
}

export function getShareSessionFile(itemId: string): File | Blob | undefined {
  return sessionFileMap.get(itemId);
}

export async function listShareItems(): Promise<ShareDiscoveredItem[]> {
  try {
    const db = await openShareDb();
    return await new Promise<ShareDiscoveredItem[]>((resolve) => {
      const tx = db.transaction(STORE_ITEMS, 'readonly');
      const req = tx.objectStore(STORE_ITEMS).getAll();
      req.onsuccess = () => {
        const list = (req.result as ShareDiscoveredItem[]) || [];
        resolve(list.sort((a, b) => (b.modifiedAtMs || b.addedAtMs) - (a.modifiedAtMs || a.addedAtMs)));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveShareItem(item: ShareDiscoveredItem): Promise<void> {
  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_ITEMS, 'readwrite');
    const req = tx.objectStore(STORE_ITEMS).put(item);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function saveShareItemsBatch(items: ShareDiscoveredItem[]): Promise<void> {
  if (items.length === 0) return;
  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_ITEMS, 'readwrite');
    const store = tx.objectStore(STORE_ITEMS);
    for (const item of items) {
      store.put(item);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteShareItemsBatch(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_ITEMS, STORE_HANDLES, STORE_BLOBS], 'readwrite');
    for (const id of ids) {
      sessionFileMap.delete(id);
      tx.objectStore(STORE_ITEMS).delete(id);
      tx.objectStore(STORE_HANDLES).delete(id);
      tx.objectStore(STORE_BLOBS).delete(id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveShareFileHandle(
  itemId: string,
  handle: FileSystemFileHandle
): Promise<void> {
  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HANDLES, 'readwrite');
    const req = tx.objectStore(STORE_HANDLES).put(handle, itemId);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function getShareFileHandle(
  itemId: string
): Promise<FileSystemFileHandle | null> {
  try {
    const db = await openShareDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_HANDLES, 'readonly');
      const req = tx.objectStore(STORE_HANDLES).get(itemId);
      req.onsuccess = () => resolve((req.result as FileSystemFileHandle) || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveShareBlob(itemId: string, blob: Blob): Promise<void> {
  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BLOBS, 'readwrite');
    const req = tx.objectStore(STORE_BLOBS).put(blob, itemId);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function getShareBlob(itemId: string): Promise<Blob | null> {
  try {
    const db = await openShareDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const req = tx.objectStore(STORE_BLOBS).get(itemId);
      req.onsuccess = () => resolve((req.result as Blob) || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function listShareRoots(): Promise<StoredShareRootEntry[]> {
  try {
    const db = await openShareDb();
    return await new Promise<StoredShareRootEntry[]>((resolve) => {
      const tx = db.transaction(STORE_ROOTS, 'readonly');
      const req = tx.objectStore(STORE_ROOTS).getAll();
      req.onsuccess = () => resolve((req.result as StoredShareRootEntry[]) || []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveShareRoot(entry: StoredShareRootEntry): Promise<void> {
  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_ROOTS, 'readwrite');
    const req = tx.objectStore(STORE_ROOTS).put(entry);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function deleteShareRoot(rootId: string): Promise<void> {
  const existing = await listShareItems();
  const staleIds = existing.filter((it) => it.rootFolderId === rootId).map((it) => it.id);
  await deleteShareItemsBatch(staleIds);

  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_ROOTS, 'readwrite');
    const req = tx.objectStore(STORE_ROOTS).delete(rootId);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function listShareHistory(limitCount = 100): Promise<ShareTransferHistoryRecord[]> {
  try {
    const db = await openShareDb();
    return await new Promise<ShareTransferHistoryRecord[]>((resolve) => {
      const tx = db.transaction(STORE_HISTORY, 'readonly');
      const req = tx.objectStore(STORE_HISTORY).getAll();
      req.onsuccess = () => {
        const list = ((req.result as ShareTransferHistoryRecord[]) || []).sort(
          (a, b) => b.completedAtMs - a.completedAtMs
        );
        resolve(list.slice(0, limitCount));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function appendShareHistory(record: ShareTransferHistoryRecord): Promise<void> {
  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite');
    const req = tx.objectStore(STORE_HISTORY).put(record);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function clearShareHistory(): Promise<void> {
  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite');
    const req = tx.objectStore(STORE_HISTORY).clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function saveShareTransferSessionState(
  session: ShareTransferSessionState
): Promise<void> {
  const db = await openShareDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_SESSIONS, 'readwrite');
    const req = tx.objectStore(STORE_SESSIONS).put(session);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function listShareTransferSessions(): Promise<ShareTransferSessionState[]> {
  try {
    const db = await openShareDb();
    return await new Promise<ShareTransferSessionState[]>((resolve) => {
      const tx = db.transaction(STORE_SESSIONS, 'readonly');
      const req = tx.objectStore(STORE_SESSIONS).getAll();
      req.onsuccess = () => {
        const list = (req.result as ShareTransferSessionState[]) || [];
        resolve(list.sort((a, b) => b.updatedAtMs - a.updatedAtMs));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

/**
 * Pure incremental reconciliation helper:
 * - Preserves cached metadata (thumbnails, sha256) if size & modifiedAtMs unchanged
 * - Detects renames/moves by matching androidMediaId or handle identity or (size + modifiedAtMs)
 * - Removes deleted items cleanly without creating duplicate entries
 */
export function reconcileShareLibraryPartition(params: {
  existingPartition: ShareDiscoveredItem[];
  incomingEntries: ShareDiscoveredItem[];
}): {
  toUpsert: ShareDiscoveredItem[];
  toDeleteIds: string[];
  addedCount: number;
  updatedCount: number;
  removedCount: number;
} {
  const byFingerprint = new Map<string, ShareDiscoveredItem>();
  const byAndroidId = new Map<string, ShareDiscoveredItem>();
  const bySizeAndMtime = new Map<string, ShareDiscoveredItem[]>();

  for (const prev of params.existingPartition) {
    byFingerprint.set(prev.fingerprint, prev);
    if (prev.androidMediaId) {
      byAndroidId.set(prev.androidMediaId, prev);
    }
    const smKey = `${prev.kind}:${prev.sizeBytes}:${prev.modifiedAtMs}`;
    const arr = bySizeAndMtime.get(smKey) || [];
    arr.push(prev);
    bySizeAndMtime.set(smKey, arr);
  }

  const matchedPrevIds = new Set<string>();
  const seenIncomingFingerprints = new Set<string>();
  const toUpsert: ShareDiscoveredItem[] = [];
  let addedCount = 0;
  let updatedCount = 0;

  for (const raw of params.incomingEntries) {
    if (seenIncomingFingerprints.has(raw.fingerprint)) {
      continue; // prevent intra-batch duplicate
    }
    seenIncomingFingerprints.add(raw.fingerprint);

    let prev = byFingerprint.get(raw.fingerprint);
    if (!prev && raw.androidMediaId) {
      prev = byAndroidId.get(raw.androidMediaId);
    }
    if (!prev && raw.sizeBytes > 0 && raw.modifiedAtMs > 0) {
      const candidates = bySizeAndMtime.get(`${raw.kind}:${raw.sizeBytes}:${raw.modifiedAtMs}`) || [];
      prev = candidates.find((c) => !matchedPrevIds.has(c.id));
    }

    if (prev) {
      matchedPrevIds.add(prev.id);
      const changed =
        prev.fileName !== raw.fileName ||
        prev.folderPath !== raw.folderPath ||
        prev.sizeBytes !== raw.sizeBytes ||
        prev.modifiedAtMs !== raw.modifiedAtMs ||
        prev.subcategory !== raw.subcategory ||
        (raw.thumbnailDataUrl && raw.thumbnailDataUrl !== prev.thumbnailDataUrl) ||
        (raw.iconDataUrl && raw.iconDataUrl !== prev.iconDataUrl);

      if (changed || prev.fingerprint !== raw.fingerprint) {
        toUpsert.push({
          ...raw,
          id: prev.id,
          addedAtMs: prev.addedAtMs,
          thumbnailDataUrl: raw.thumbnailDataUrl || prev.thumbnailDataUrl,
          iconDataUrl: raw.iconDataUrl || prev.iconDataUrl,
          sha256:
            prev.sizeBytes === raw.sizeBytes && prev.modifiedAtMs === raw.modifiedAtMs
              ? prev.sha256 || raw.sha256
              : raw.sha256,
        });
        updatedCount += 1;
      }
    } else {
      toUpsert.push(raw);
      addedCount += 1;
    }
  }

  const toDeleteIds: string[] = [];
  for (const prev of params.existingPartition) {
    if (!matchedPrevIds.has(prev.id)) {
      toDeleteIds.push(prev.id);
    }
  }

  return {
    toUpsert,
    toDeleteIds,
    addedCount,
    updatedCount,
    removedCount: toDeleteIds.length,
  };
}

export async function findDuplicateReceivedShareItem(params: {
  fileName: string;
  sizeBytes: number;
  sha256: string;
}): Promise<ShareDiscoveredItem | null> {
  const all = await listShareItems();
  const match = all.find(
    (item) =>
      item.sourceOrigin === 'waqas-share-received' &&
      item.fileName === params.fileName &&
      item.sizeBytes === params.sizeBytes &&
      (!item.sha256 || !params.sha256 || item.sha256 === params.sha256)
  );
  return match || null;
}

export async function resolveShareReadableBlob(
  item: ShareDiscoveredItem
): Promise<Blob | null> {
  const mem = sessionFileMap.get(item.id);
  if (mem) return mem;

  if (item.hasStoredHandle) {
    const handle = await getShareFileHandle(item.id);
    if (handle) {
      try {
        const permHandle = handle as FileSystemFileHandle & {
          queryPermission?: (desc: { mode: 'read' }) => Promise<PermissionState>;
          requestPermission?: (desc: { mode: 'read' }) => Promise<PermissionState>;
        };
        let state: PermissionState = permHandle.queryPermission
          ? await permHandle.queryPermission({ mode: 'read' })
          : 'granted';
        if (state !== 'granted' && permHandle.requestPermission) {
          state = await permHandle.requestPermission({ mode: 'read' });
        }
        if (state === 'granted') {
          const file = await handle.getFile();
          sessionFileMap.set(item.id, file);
          return file;
        }
      } catch {
        // Handle moved/revoked
      }
    }
  }

  if (item.hasStoredBlob) {
    const blob = await getShareBlob(item.id);
    if (blob) {
      sessionFileMap.set(item.id, blob);
      return blob;
    }
  }

  if (item.remoteUrl && (item.remoteUrl.startsWith('data:') || item.remoteUrl.startsWith('blob:'))) {
    try {
      const resp = await fetch(item.remoteUrl);
      if (resp.ok) return await resp.blob();
    } catch {
      // ignore
    }
  }

  // Fallback to mirrored Photo Gallery / Video Player / Audio Player library storage
  if (item.mirroredLibrary && item.mirroredItemId) {
    try {
      if (item.mirroredLibrary === 'photo') {
        const mod = await import('./photoGalleryStore');
        const list = await mod.listLibraryPhotos();
        const found = list.find((p) => p.id === item.mirroredItemId);
        if (found) {
          const resolved = await mod.resolvePlayablePhotoSource(found);
          if (resolved.ok) {
            if (resolved.blob) {
              if (resolved.revokeOnCleanup && resolved.url) URL.revokeObjectURL(resolved.url);
              return resolved.blob;
            }
            const resp = await fetch(resolved.url).catch(() => null);
            if (resolved.revokeOnCleanup && resolved.url) URL.revokeObjectURL(resolved.url);
            if (resp?.ok) return await resp.blob();
          }
        }
      } else if (item.mirroredLibrary === 'video') {
        const mod = await import('./videoLibraryStore');
        const list = await mod.listLibraryVideos();
        const found = list.find((v) => v.id === item.mirroredItemId);
        if (found) {
          const resolved = await mod.resolvePlayableVideoSource(found);
          if (resolved.ok) {
            if (resolved.blob) {
              if (resolved.revokeOnCleanup && resolved.url) URL.revokeObjectURL(resolved.url);
              return resolved.blob;
            }
            const resp = await fetch(resolved.url).catch(() => null);
            if (resolved.revokeOnCleanup && resolved.url) URL.revokeObjectURL(resolved.url);
            if (resp?.ok) return await resp.blob();
          }
        }
      } else if (item.mirroredLibrary === 'audio') {
        const mod = await import('./audioPlayerStore');
        const list = await mod.listLibraryAudioTracks();
        const found = list.find((a) => a.id === item.mirroredItemId);
        if (found) {
          const resolved = await mod.resolvePlayableAudioSource(found);
          if (resolved.ok) {
            if (resolved.blob) {
              if (resolved.revokeOnCleanup && resolved.url) URL.revokeObjectURL(resolved.url);
              return resolved.blob;
            }
            const resp = await fetch(resolved.url).catch(() => null);
            if (resolved.revokeOnCleanup && resolved.url) URL.revokeObjectURL(resolved.url);
            if (resp?.ok) return await resp.blob();
          }
        }
      }
    } catch {
      // ignore lazy lookup errors
    }
  }

  return null;
}

export async function getShareAvailableStorage(): Promise<ShareStorageEstimate> {
  const nativeStats = readNativeAndroidStorageStats();
  if (nativeStats) {
    return {
      availableBytes: nativeStats.availableBytes,
      totalBytes: nativeStats.totalBytes,
      source: 'android-statfs',
    };
  }

  if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
    try {
      const est = await navigator.storage.estimate();
      const quota = typeof est.quota === 'number' && Number.isFinite(est.quota) ? est.quota : null;
      const usage = typeof est.usage === 'number' && Number.isFinite(est.usage) ? est.usage : 0;
      if (quota !== null) {
        return {
          availableBytes: Math.max(0, quota - usage),
          totalBytes: quota,
          source: 'browser-quota',
        };
      }
    } catch {
      // ignore unsupported estimate call
    }
  }

  return {
    availableBytes: null,
    totalBytes: null,
    source: 'unavailable',
  };
}
