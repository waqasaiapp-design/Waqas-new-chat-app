import { listNearbyMessages } from './nearbyStore';
import { loadCachedInbox, loadCachedMessages } from './offlineStore';
import {
  extractAudioTagsAndArtwork,
  inferAudioMimeType,
  isLikelyAudioFile,
  probeAudioDurationSec,
} from './audioMetadataUtils';
import { getExtensionFromName } from './videoCodecUtils';
import {
  AndroidBridgeAudioItem,
  deleteViaNativeAndroidBridge,
} from './nativeAndroidMediaBridge';
import {
  AudioHistoryEntry,
  AudioLibraryItem,
  AudioPlayerSettings,
  AudioPlaylist,
} from '../types/audioPlayer';

const DB_NAME = 'waqas-audio-player-db';
const DB_VERSION = 1;
const STORE_TRACKS = 'tracks';
const STORE_HANDLES = 'handles';
const STORE_BLOBS = 'blobs';
const STORE_PLAYLISTS = 'playlists';
const STORE_HISTORY = 'history';
const STORE_SETTINGS = 'settings';

const MAX_OFFLINE_AUDIO_BLOB_BYTES = 45 * 1024 * 1024;

let dbPromise: Promise<IDBDatabase> | null = null;
const sessionAudioRegistry = new Map<string, File | Blob>();

function openAudioDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable in this browser.'));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_TRACKS)) {
        const s = db.createObjectStore(STORE_TRACKS, { keyPath: 'id' });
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

export function getDefaultAudioPlayerSettings(): AudioPlayerSettings {
  return {
    defaultSpeed: 1,
    defaultVolume: 1,
    repeatMode: 'all',
    shuffleEnabled: false,
    resumeLastPosition: true,
  };
}

export async function loadAudioPlayerSettings(): Promise<AudioPlayerSettings> {
  const defaults = getDefaultAudioPlayerSettings();
  try {
    const db = await openAudioDb();
    return await new Promise<AudioPlayerSettings>((resolve) => {
      const tx = db.transaction(STORE_SETTINGS, 'readonly');
      const req = tx.objectStore(STORE_SETTINGS).get('audio_settings');
      req.onsuccess = () => {
        const saved = req.result as Partial<AudioPlayerSettings> | undefined;
        resolve({ ...defaults, ...(saved || {}) });
      };
      req.onerror = () => resolve(defaults);
    });
  } catch {
    return defaults;
  }
}

export async function saveAudioPlayerSettings(settings: AudioPlayerSettings): Promise<void> {
  const db = await openAudioDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readwrite');
    const req = tx.objectStore(STORE_SETTINGS).put(settings, 'audio_settings');
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function listLibraryAudioTracks(): Promise<AudioLibraryItem[]> {
  try {
    const db = await openAudioDb();
    return await new Promise<AudioLibraryItem[]>((resolve) => {
      const tx = db.transaction(STORE_TRACKS, 'readonly');
      const req = tx.objectStore(STORE_TRACKS).getAll();
      req.onsuccess = () => {
        const list = (req.result as AudioLibraryItem[]) || [];
        resolve(list.sort((a, b) => (b.fileModifiedAtMs || b.addedAtMs) - (a.fileModifiedAtMs || a.addedAtMs)));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveLibraryAudioTrack(item: AudioLibraryItem): Promise<void> {
  const db = await openAudioDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_TRACKS, 'readwrite');
    const req = tx.objectStore(STORE_TRACKS).put(item);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function saveAudioFileHandle(id: string, handle: FileSystemFileHandle): Promise<void> {
  const db = await openAudioDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HANDLES, 'readwrite');
    const req = tx.objectStore(STORE_HANDLES).put(handle, id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function getAudioFileHandle(id: string): Promise<FileSystemFileHandle | null> {
  try {
    const db = await openAudioDb();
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

async function saveAudioBlob(id: string, blob: Blob): Promise<void> {
  const db = await openAudioDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BLOBS, 'readwrite');
    const req = tx.objectStore(STORE_BLOBS).put(blob, id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function getAudioBlob(id: string): Promise<Blob | null> {
  try {
    const db = await openAudioDb();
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

export function registerSessionAudioFile(id: string, file: File | Blob): void {
  sessionAudioRegistry.set(id, file);
}

export async function importAudioFiles(params: {
  files: File[];
  folderNames?: string[];
  handles?: Array<FileSystemFileHandle | undefined>;
  origin?: AudioLibraryItem['origin'];
  rootFolderId?: string;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ added: AudioLibraryItem[]; skippedCount: number; activeIds: Set<string> }> {
  const existing = await listLibraryAudioTracks();
  const added: AudioLibraryItem[] = [];
  const activeIds = new Set<string>();
  let skippedCount = 0;

  for (let i = 0; i < params.files.length; i += 1) {
    const file = params.files[i];
    if (!isLikelyAudioFile(file.name, file.type)) {
      skippedCount += 1;
      params.onProgress?.(i + 1, params.files.length);
      continue;
    }

    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    const folderName =
      params.folderNames?.[i] ||
      (rel ? rel.split('/').slice(0, -1).join('/') || 'Device Audio' : 'Music / Selected');

    const duplicate = existing.find(
      (item) =>
        item.fileName === file.name &&
        item.sizeBytes === file.size &&
        (item.folderName === folderName || !params.rootFolderId)
    );

    const id =
      duplicate?.id || `aud_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    activeIds.add(id);
    registerSessionAudioFile(id, file);

    const handle = params.handles?.[i];
    if (handle) {
      await saveAudioFileHandle(id, handle).catch(() => {});
    }

    // Persist picked audio locally when browser does not give persistent FileSystemFileHandle
    let savedBlob = Boolean(duplicate?.hasStoredBlob);
    if (!handle && file.size > 0 && file.size <= MAX_OFFLINE_AUDIO_BLOB_BYTES && !savedBlob) {
      await saveAudioBlob(id, file)
        .then(() => {
          savedBlob = true;
        })
        .catch(() => {});
    }

    const canReuseMeta = Boolean(duplicate && duplicate.durationSec > 0);
    const [tags, durationSec] = canReuseMeta
      ? [
          {
            title: duplicate!.title,
            artist: duplicate!.artist,
            album: duplicate!.album,
            artworkDataUrl: duplicate!.artworkDataUrl,
          },
          duplicate!.durationSec,
        ]
      : await Promise.all([
          extractAudioTagsAndArtwork(file),
          probeAudioDurationSec(file),
        ]);

    const ext = getExtensionFromName(file.name);
    const fallbackTitle = file.name.replace(/\.[^.]+$/, '') || file.name;
    const modMs =
      file.lastModified && file.lastModified > 0
        ? file.lastModified
        : duplicate?.fileModifiedAtMs || Date.now();

    const entry: AudioLibraryItem = {
      id,
      title: tags.title || duplicate?.title || fallbackTitle,
      fileName: file.name,
      artist: tags.artist || duplicate?.artist || 'Unknown Artist',
      album: tags.album || duplicate?.album || folderName || 'Unknown Album',
      folderName: duplicate?.folderName || folderName,
      origin: params.origin || duplicate?.origin || (handle ? 'folder-handle' : 'local-file'),
      sizeBytes: file.size,
      durationSec: durationSec || duplicate?.durationSec || 0,
      mimeType: inferAudioMimeType(file.name, file.type),
      extension: ext,
      artworkDataUrl: tags.artworkDataUrl || duplicate?.artworkDataUrl || '',
      addedAtMs: duplicate?.addedAtMs || Date.now(),
      fileModifiedAtMs: modMs,
      lastPlayedAtMs: duplicate?.lastPlayedAtMs || null,
      lastPositionSec: duplicate?.lastPositionSec || 0,
      playCount: duplicate?.playCount || 0,
      isFavorite: duplicate?.isFavorite || false,
      hasStoredHandle: Boolean(handle) || duplicate?.hasStoredHandle,
      hasStoredBlob: savedBlob,
      rootFolderId: params.rootFolderId || duplicate?.rootFolderId,
    };

    await saveLibraryAudioTrack(entry);
    if (!duplicate) {
      added.push(entry);
    }
    params.onProgress?.(i + 1, params.files.length);
  }

  return { added, skippedCount, activeIds };
}

export async function upsertNativeAndroidAudio(items: AndroidBridgeAudioItem[]): Promise<number> {
  const existing = await listLibraryAudioTracks();
  let newlyAdded = 0;
  const activeAndroidIds = new Set<string>();

  for (const raw of items) {
    activeAndroidIds.add(raw.id);
    const id = `and_aud_${raw.id}`;
    const prev = existing.find((t) => t.id === id || t.androidMediaId === raw.id);
    const entry: AudioLibraryItem = {
      id,
      title: raw.title || prev?.title || raw.fileName.replace(/\.[^.]+$/, '') || 'Audio Track',
      fileName: raw.fileName,
      artist: raw.artist || prev?.artist || 'Unknown Artist',
      album: raw.album || prev?.album || raw.folderName || 'Unknown Album',
      folderName: raw.folderName || 'Device Music',
      origin: 'android-mediastore',
      sizeBytes: raw.sizeBytes || prev?.sizeBytes || 0,
      durationSec: raw.durationSec || prev?.durationSec || 0,
      mimeType: raw.mimeType || inferAudioMimeType(raw.fileName),
      extension: getExtensionFromName(raw.fileName) || 'mp3',
      artworkDataUrl: raw.artworkDataUrl || prev?.artworkDataUrl || '',
      addedAtMs: prev?.addedAtMs || raw.modifiedAtMs || Date.now(),
      fileModifiedAtMs: raw.modifiedAtMs || prev?.fileModifiedAtMs || Date.now(),
      lastPlayedAtMs: prev?.lastPlayedAtMs || null,
      lastPositionSec: prev?.lastPositionSec || 0,
      playCount: prev?.playCount || 0,
      isFavorite: prev?.isFavorite || false,
      remoteUrl: raw.playUri,
      androidMediaId: raw.id,
    };
    await saveLibraryAudioTrack(entry);
    if (!prev) newlyAdded += 1;
  }

  for (const prev of existing) {
    if (
      prev.origin === 'android-mediastore' &&
      prev.androidMediaId &&
      !activeAndroidIds.has(prev.androidMediaId)
    ) {
      await deleteAudioTrack(prev).catch(() => {});
    }
  }

  return newlyAdded;
}

export async function pruneMissingAudioForRoot(
  rootFolderId: string,
  presentIds: Set<string>
): Promise<number> {
  const existing = await listLibraryAudioTracks();
  const stale = existing.filter(
    (t) => t.rootFolderId === rootFolderId && !presentIds.has(t.id)
  );
  if (stale.length === 0) return 0;

  for (const item of stale) {
    await deleteAudioTrack(item).catch(() => {});
  }
  return stale.length;
}

export async function syncExternalAppAudio(myUid?: string | null): Promise<number> {
  const existing = await listLibraryAudioTracks();
  let newlyAdded = 0;

  try {
    const nearbyMsgs = await listNearbyMessages();
    for (const msg of nearbyMsgs) {
      if (!msg.mediaDataUrl) continue;
      const name = msg.mediaName || `waqas_share_${msg.id}.mp3`;
      const mime = msg.mediaMime || '';
      if (!isLikelyAudioFile(name, mime)) continue;
      if (existing.some((t) => t.nearbyMessageId === msg.id)) continue;

      const dur = msg.mediaDataUrl.startsWith('data:audio/')
        ? await probeAudioDurationSec(msg.mediaDataUrl).catch(() => 0)
        : 0;

      const entry: AudioLibraryItem = {
        id: `share_aud_${msg.id}`,
        title: name.replace(/\.[^.]+$/, '') || 'WAQAS Share Audio',
        fileName: name,
        artist: 'WAQAS SHARE',
        album: 'Shared Audio',
        folderName: 'WAQAS SHARE',
        origin: 'waqas-share',
        sizeBytes: msg.mediaSize || 0,
        durationSec: dur,
        mimeType: inferAudioMimeType(name, mime),
        extension: getExtensionFromName(name) || 'mp3',
        artworkDataUrl: '',
        addedAtMs: msg.timestamp || Date.now(),
        fileModifiedAtMs: msg.timestamp || Date.now(),
        lastPlayedAtMs: null,
        lastPositionSec: 0,
        playCount: 0,
        isFavorite: false,
        nearbyMessageId: msg.id,
        remoteUrl: msg.mediaDataUrl,
      };
      await saveLibraryAudioTrack(entry);
      existing.push(entry);
      newlyAdded += 1;
    }
  } catch {
    // Ignore
  }

  if (myUid) {
    try {
      const inbox = await loadCachedInbox(myUid);
      for (const conv of inbox) {
        const msgs = await loadCachedMessages(conv.convId);
        for (const m of msgs) {
          if (!m.mediaUrl || m.deletedForEveryone || m.viewOnce) continue;
          const fileName = m.mediaName || `chat_audio_${m.id}.mp3`;
          const isAud =
            m.type === 'audio' ||
            m.type === 'voice' ||
            isLikelyAudioFile(fileName, m.mediaMime || '');
          if (!isAud) continue;

          if (existing.some((t) => t.remoteUrl === m.mediaUrl || t.id === `chat_aud_${m.id}`)) {
            continue;
          }

          const tsVal =
            typeof (m.createdAt as { toMillis?: () => number })?.toMillis === 'function'
              ? (m.createdAt as { toMillis: () => number }).toMillis()
              : typeof m.createdAt === 'number'
                ? m.createdAt
                : Date.now();

          const entry: AudioLibraryItem = {
            id: `chat_aud_${m.id}`,
            title: fileName.replace(/\.[^.]+$/, '') || (m.type === 'voice' ? 'Voice Note' : 'Chat Audio'),
            fileName,
            artist: m.senderName || conv.title || 'Chat Contact',
            album: conv.title || 'Chat Audio',
            folderName: conv.title || 'Chat Audio',
            origin: m.senderId === myUid ? 'chat-download' : 'waqas-share',
            sizeBytes: m.mediaSize || 0,
            durationSec: m.audioDuration || 0,
            mimeType: inferAudioMimeType(fileName, m.mediaMime),
            extension: getExtensionFromName(fileName) || 'mp3',
            artworkDataUrl: '',
            addedAtMs: tsVal,
            fileModifiedAtMs: tsVal,
            lastPlayedAtMs: null,
            lastPositionSec: 0,
            playCount: 0,
            isFavorite: false,
            remoteUrl: m.mediaUrl,
            sourceConvId: conv.convId,
          };
          await saveLibraryAudioTrack(entry);
          existing.push(entry);
          newlyAdded += 1;
        }
      }
    } catch {
      // Ignore
    }
  }

  return newlyAdded;
}

export type ResolvedPlayableAudio =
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

export async function resolvePlayableAudioSource(
  item: AudioLibraryItem
): Promise<ResolvedPlayableAudio> {
  const mem = sessionAudioRegistry.get(item.id);
  if (mem) {
    return {
      ok: true,
      url: URL.createObjectURL(mem),
      blob: mem,
      revokeOnCleanup: true,
      isOfflineReady: true,
    };
  }

  if (item.hasStoredHandle) {
    const handle = await getAudioFileHandle(item.id);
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
          sessionAudioRegistry.set(item.id, file);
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
          reason: 'Folder permission paused after reload. Tap "Re-allow Folder Access" or relink.',
        };
      } catch {
        // File might have been moved
      }
    }
  }

  if (item.hasStoredBlob) {
    const blob = await getAudioBlob(item.id);
    if (blob) {
      sessionAudioRegistry.set(item.id, blob);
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
        reason: 'This chat audio file is not downloaded offline yet. Reconnect or save it locally.',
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
    reason: 'Local audio access expired after reload. Re-select the audio file or grant folder access.',
  };
}

export async function updateAudioPlaybackProgress(params: {
  trackId: string;
  positionSec: number;
  durationSec: number;
  recordHistory?: boolean;
}): Promise<void> {
  const list = await listLibraryAudioTracks();
  const target = list.find((t) => t.id === params.trackId);
  if (!target) return;

  const now = Date.now();
  const effDur = params.durationSec > 0 ? params.durationSec : target.durationSec;
  const nearEnd = effDur > 8 && params.positionSec >= effDur - 2;
  const cleanPos = nearEnd ? 0 : Math.max(0, params.positionSec);

  await saveLibraryAudioTrack({
    ...target,
    durationSec: effDur,
    lastPlayedAtMs: now,
    lastPositionSec: cleanPos,
    playCount: params.recordHistory ? target.playCount + 1 : target.playCount,
  });

  if (params.recordHistory) {
    const db = await openAudioDb();
    const hist: AudioHistoryEntry = {
      id: `ahist_${now}_${target.id}`,
      trackId: target.id,
      title: target.title,
      artist: target.artist,
      fileName: target.fileName,
      playedAtMs: now,
      positionSec: cleanPos,
      durationSec: effDur,
      artworkDataUrl: target.artworkDataUrl,
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_HISTORY, 'readwrite');
      const req = tx.objectStore(STORE_HISTORY).put(hist);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  }
}

export async function toggleFavoriteAudio(trackId: string): Promise<boolean> {
  const list = await listLibraryAudioTracks();
  const target = list.find((t) => t.id === trackId);
  if (!target) return false;
  const next = !target.isFavorite;
  await saveLibraryAudioTrack({ ...target, isFavorite: next });
  return next;
}

export async function deleteAudioTrack(
  item: AudioLibraryItem
): Promise<{ deletedFromDisk: boolean; message: string }> {
  let deletedFromDisk = false;
  let message = 'Removed from AUDIO PLAYER library.';

  if (item.androidMediaId) {
    deletedFromDisk = deleteViaNativeAndroidBridge('audio', item.androidMediaId);
    if (deletedFromDisk) {
      message = `Requested Android MediaStore delete for "${item.fileName}".`;
    }
  } else {
    const handle = await getAudioFileHandle(item.id);
    if (handle) {
      const removable = handle as FileSystemFileHandle & {
        remove?: () => Promise<void>;
        requestPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
      };
      if (typeof removable.remove === 'function') {
        try {
          if (removable.requestPermission) {
            const p = await removable.requestPermission({ mode: 'readwrite' });
            if (p !== 'granted') throw new Error('denied');
          }
          await removable.remove();
          deletedFromDisk = true;
          message = `Deleted "${item.fileName}" from storage and AUDIO PLAYER.`;
        } catch {
          message = 'Removed from AUDIO PLAYER (OS/browser restricted direct storage deletion).';
        }
      }
    }
  }

  sessionAudioRegistry.delete(item.id);
  const db = await openAudioDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_TRACKS, STORE_HANDLES, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_TRACKS).delete(item.id);
    tx.objectStore(STORE_HANDLES).delete(item.id);
    tx.objectStore(STORE_BLOBS).delete(item.id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  const playlists = await listAudioPlaylists();
  for (const pl of playlists) {
    if (pl.trackIds.includes(item.id)) {
      await saveAudioPlaylist({
        ...pl,
        trackIds: pl.trackIds.filter((id) => id !== item.id),
        updatedAtMs: Date.now(),
      });
    }
  }

  return { deletedFromDisk, message };
}

export async function listAudioPlaylists(): Promise<AudioPlaylist[]> {
  try {
    const db = await openAudioDb();
    return await new Promise<AudioPlaylist[]>((resolve) => {
      const tx = db.transaction(STORE_PLAYLISTS, 'readonly');
      const req = tx.objectStore(STORE_PLAYLISTS).getAll();
      req.onsuccess = () => {
        const list = (req.result as AudioPlaylist[]) || [];
        resolve(list.sort((a, b) => b.updatedAtMs - a.updatedAtMs));
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveAudioPlaylist(playlist: AudioPlaylist): Promise<void> {
  const db = await openAudioDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PLAYLISTS, 'readwrite');
    const req = tx.objectStore(STORE_PLAYLISTS).put(playlist);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function deleteAudioPlaylist(playlistId: string): Promise<void> {
  const db = await openAudioDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PLAYLISTS, 'readwrite');
    const req = tx.objectStore(STORE_PLAYLISTS).delete(playlistId);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function listAudioHistory(limitCount = 100): Promise<AudioHistoryEntry[]> {
  try {
    const db = await openAudioDb();
    return await new Promise<AudioHistoryEntry[]>((resolve) => {
      const tx = db.transaction(STORE_HISTORY, 'readonly');
      const req = tx.objectStore(STORE_HISTORY).getAll();
      req.onsuccess = () => {
        const list = ((req.result as AudioHistoryEntry[]) || []).sort(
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

export async function clearAudioHistory(): Promise<void> {
  const db = await openAudioDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite');
    const req = tx.objectStore(STORE_HISTORY).clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
