import {
  ShareDiscoveredItem,
  SharePlatformCapabilities,
  ShareScanProgress,
  ShareScanSummary,
} from '../types/waqasShare';
import { extractAudioTagsAndArtwork, probeAudioDurationSec } from './audioMetadataUtils';
import { listLibraryAudioTracks } from './audioPlayerStore';
import { listGrantedMediaRootHandles } from './deviceMediaAccess';
import {
  getAndroidMediaBridge,
  isNativeAndroidAppsBridgeAvailable,
  isNativeAndroidBridgeAvailable,
  readNativeAndroidAppsSnapshot,
  readNativeAndroidDocumentsSnapshot,
  readNativeAndroidMediaSnapshot,
  readNativeAndroidSafSnapshot,
  requestNativeAndroidPermissions,
  requestNativeAndroidSafFolder,
} from './nativeAndroidMediaBridge';
import { listNearbyMessages } from './nearbyStore';
import { getLastSignedInUidHint, loadCachedInbox, loadCachedMessages } from './offlineStore';
import { listLibraryPhotos } from './photoGalleryStore';
import { getExtensionFromName } from './videoCodecUtils';
import { listLibraryVideos, probeVideoMetadataAndThumbnail } from './videoLibraryStore';
import {
  buildShareFingerprint,
  classifyFileItem,
  inferShareMimeType,
  shouldSkipRestrictedFolder,
} from './waqasShareClassifier';
import {
  deleteShareItemsBatch,
  listShareItems,
  listShareRoots,
  reconcileShareLibraryPartition,
  registerShareSessionFile,
  saveShareBlob,
  saveShareFileHandle,
  saveShareItemsBatch,
  saveShareRoot,
  StoredShareRootEntry,
} from './waqasShareStore';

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

let activeShareScanPromise: Promise<ShareScanSummary> | null = null;

export function detectShareCapabilities(): SharePlatformCapabilities {
  if (typeof window === 'undefined') {
    return {
      runtime: 'browser-standard',
      platformLabel: 'Browser',
      supportsAutoMediaStore: false,
      supportsPackageManager: false,
      supportsDirectoryPicker: false,
      supportsCameraQr: false,
      supportsOfflineWebRtc: false,
      limitationNotice: '',
    };
  }

  const hasAndroidBridge = isNativeAndroidBridgeAvailable();
  const hasAppsBridge = isNativeAndroidAppsBridgeAvailable();
  const w = window as PickerWindow;
  const supportsDirectoryPicker = typeof w.showDirectoryPicker === 'function';
  const supportsCameraQr = Boolean(navigator.mediaDevices?.getUserMedia);
  const supportsOfflineWebRtc = typeof RTCPeerConnection !== 'undefined';

  if (hasAndroidBridge) {
    return {
      runtime: 'android-apk',
      platformLabel: 'Android APK (MediaStore + SAF + PackageManager)',
      supportsAutoMediaStore: true,
      supportsPackageManager: hasAppsBridge,
      supportsDirectoryPicker,
      supportsCameraQr,
      supportsOfflineWebRtc,
      limitationNotice:
        'WAQAS CHAT Android APK indexes MediaStore Photos, Videos, Audio, Documents, Downloads, APKs, SAF folders, and user-installed Apps/Games. Note: Android OS blocks single-file extraction for Split APK (app-bundle) or protected system packages.',
    };
  }

  if (supportsDirectoryPicker) {
    return {
      runtime: 'browser-chromium',
      platformLabel: 'Chrome / Edge Browser',
      supportsAutoMediaStore: false,
      supportsPackageManager: false,
      supportsDirectoryPicker: true,
      supportsCameraQr,
      supportsOfflineWebRtc,
      limitationNotice:
        'Chrome / PWA security prevents scanning full phone storage or installed Android apps automatically without the WAQAS CHAT Android APK. Grant Folder Access once (e.g., Internal Storage, DCIM, Download, WhatsApp) or use Add Files below to index & share bulk files.',
    };
  }

  return {
    runtime: 'browser-standard',
    platformLabel: 'Mobile Browser / Safari',
    supportsAutoMediaStore: false,
    supportsPackageManager: false,
    supportsDirectoryPicker: false,
    supportsCameraQr,
    supportsOfflineWebRtc,
    limitationNotice:
      'This browser sandbox blocks automatic full-storage scanning and Android PackageManager access. Use "Add Files" or "Select Folder" below to select multiple Photos, Videos, Audio, Documents, or APKs at once — received media still saves automatically into WAQAS CHAT libraries.',
  };
}

function buildItemFromFile(params: {
  file: File;
  folderName: string;
  folderPath: string;
  sourceOrigin: ShareDiscoveredItem['sourceOrigin'];
  rootFolderId?: string;
  hasStoredHandle?: boolean;
  hasStoredBlob?: boolean;
  existingThumb?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  artist?: string;
  album?: string;
}): ShareDiscoveredItem {
  const { kind, subcategory } = classifyFileItem({
    fileName: params.file.name,
    mimeType: params.file.type,
    folderPath: params.folderPath,
  });
  const ext = getExtensionFromName(params.file.name);
  const modifiedAtMs =
    params.file.lastModified && params.file.lastModified > 0
      ? params.file.lastModified
      : Date.now();
  const fingerprint = buildShareFingerprint({
    sourceOrigin: params.sourceOrigin,
    folderPath: params.folderPath,
    fileName: params.file.name,
    sizeBytes: params.file.size,
  });
  const id = `shr_${Math.abs(hashCode(fingerprint)).toString(36)}_${params.file.size.toString(36)}`;
  return {
    id,
    fingerprint,
    kind,
    subcategory,
    name: params.file.name.replace(/\.[^.]+$/, '') || params.file.name,
    fileName: params.file.name,
    folderName: params.folderName || 'Device Storage',
    folderPath: params.folderPath || params.folderName || 'Device Storage',
    sizeBytes: params.file.size,
    modifiedAtMs,
    addedAtMs: Date.now(),
    extension: ext,
    mimeType: inferShareMimeType(params.file.name, params.file.type),
    thumbnailDataUrl: params.existingThumb || '',
    durationSec: params.durationSec,
    width: params.width,
    height: params.height,
    artist: params.artist,
    album: params.album,
    canShareBinary: true,
    hasStoredHandle: params.hasStoredHandle,
    hasStoredBlob: params.hasStoredBlob,
    rootFolderId: params.rootFolderId,
    sourceOrigin: params.sourceOrigin,
  };
}

function hashCode(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

async function createLightweightPhotoThumb(
  file: File
): Promise<{ width: number; height: number; thumbnailDataUrl: string }> {
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') {
    return { width: 0, height: 0, thumbnailDataUrl: '' };
  }
  if (file.size > 20 * 1024 * 1024) return { width: 0, height: 0, thumbnailDataUrl: '' };
  try {
    const bmp = await createImageBitmap(file);
    const w = bmp.width || 0;
    const h = bmp.height || 0;
    const maxDim = 240;
    const scale = Math.min(1, maxDim / Math.max(w || 1, h || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    let out = '';
    if (ctx) {
      ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      out = canvas.toDataURL('image/jpeg', 0.74);
    }
    bmp.close();
    return { width: w, height: h, thumbnailDataUrl: out };
  } catch {
    return { width: 0, height: 0, thumbnailDataUrl: '' };
  }
}

async function enrichMediaMetadataIfNeeded(
  item: ShareDiscoveredItem,
  file: File,
  budgetCounter: { videoCount: number; photoCount: number; audioCount: number }
): Promise<void> {
  if (item.kind === 'photo' && !item.thumbnailDataUrl && budgetCounter.photoCount < 280) {
    budgetCounter.photoCount += 1;
    const res = await createLightweightPhotoThumb(file);
    if (res.thumbnailDataUrl) item.thumbnailDataUrl = res.thumbnailDataUrl;
    if (res.width) item.width = res.width;
    if (res.height) item.height = res.height;
  } else if (
    item.kind === 'video' &&
    (!item.thumbnailDataUrl || !item.durationSec) &&
    budgetCounter.videoCount < 80
  ) {
    budgetCounter.videoCount += 1;
    const meta = await probeVideoMetadataAndThumbnail(file).catch(() => ({
      durationSec: 0,
      width: 0,
      height: 0,
      thumbnailDataUrl: '',
    }));
    if (meta.thumbnailDataUrl) item.thumbnailDataUrl = meta.thumbnailDataUrl;
    if (meta.durationSec > 0) item.durationSec = meta.durationSec;
    if (meta.width > 0) item.width = meta.width;
    if (meta.height > 0) item.height = meta.height;
  } else if (
    item.kind === 'audio' &&
    (!item.durationSec || !item.artist) &&
    budgetCounter.audioCount < 160
  ) {
    budgetCounter.audioCount += 1;
    const tags = await extractAudioTagsAndArtwork(file).catch(() => ({
      title: undefined,
      artist: undefined,
      album: undefined,
      artworkDataUrl: '',
    }));
    if (tags.title) item.name = tags.title;
    if (tags.artist) item.artist = tags.artist;
    if (tags.album) item.album = tags.album;
    if (tags.artworkDataUrl) item.thumbnailDataUrl = tags.artworkDataUrl;
    if (!item.durationSec && budgetCounter.audioCount <= 80) {
      const dur = await probeAudioDurationSec(file).catch(() => 0);
      if (dur > 0) item.durationSec = dur;
    }
  }
}

async function walkShareDirectory(params: {
  dir: FileSystemDirectoryHandle;
  relPath: string;
  depth: number;
  collected: Array<{
    file: File;
    folderName: string;
    folderPath: string;
    handle: FileSystemFileHandle;
  }>;
  onScanned?: (count: number, folder: string) => void;
}): Promise<void> {
  if (params.depth > 7) return;
  if (shouldSkipRestrictedFolder(params.relPath)) return;

  const pDir = params.dir as PermissionCapableDirectoryHandle;
  if (!pDir.values) return;

  const currentFolder = params.relPath.split('/').filter(Boolean).pop() || params.relPath;

  for await (const entry of pDir.values()) {
    if (entry.name.startsWith('.')) continue;

    if (entry.kind === 'file') {
      try {
        const fh = entry as FileSystemFileHandle;
        const file = await fh.getFile();
        if (file.size <= 0) continue;
        params.collected.push({
          file,
          folderName: currentFolder,
          folderPath: params.relPath,
          handle: fh,
        });
        if (params.collected.length % 20 === 0) {
          params.onScanned?.(params.collected.length, currentFolder);
        }
      } catch {
        // Ignore unreadable single entry
      }
    } else if (entry.kind === 'directory') {
      const childPath = `${params.relPath}/${entry.name}`;
      if (!shouldSkipRestrictedFolder(childPath)) {
        await walkShareDirectory({
          dir: entry as FileSystemDirectoryHandle,
          relPath: childPath,
          depth: params.depth + 1,
          collected: params.collected,
          onScanned: params.onScanned,
        });
      }
    }
  }
}

/**
 * Incremental full-phone scanner across:
 * 1. Native Android MediaStore (Photos, Videos, Audio, Documents, Downloads, APKs) & SAF folders
 * 2. Native Android PackageManager (Installed Apps & Games)
 * 3. Persisted Browser Folder Roots (both WAQAS SHARE roots & Photo/Video/Audio Gallery granted roots!)
 * 4. Existing WAQAS CHAT Photo/Video/Audio libraries + cached chat Documents/Voice Notes/Downloads
 */
export async function scanAllPhoneContentIncremental(params?: {
  myUid?: string | null;
  onProgress?: (p: ShareScanProgress) => void;
}): Promise<ShareScanSummary> {
  if (activeShareScanPromise) return activeShareScanPromise;

  activeShareScanPromise = (async () => {
    let addedCount = 0;
    let updatedCount = 0;
    let removedCount = 0;
    let scannedRoots = 0;
    let usedNativeAndroid = false;
    const budgetCounter = { videoCount: 0, photoCount: 0, audioCount: 0 };

    const existingAll = await listShareItems();

    params?.onProgress?.({
      phase: 'starting',
      scannedCount: 0,
      addedCount: 0,
      updatedCount: 0,
      removedCount: 0,
      message: 'Scanning accessible storage & WAQAS libraries...',
    });

    // 1. Native Android APK MediaStore + Documents + SAF + Installed Apps
    if (isNativeAndroidBridgeAvailable()) {
      const bridge = getAndroidMediaBridge();
      const granted = Boolean(bridge?.getPermissionStatus?.());
      if (granted) {
        usedNativeAndroid = true;
        scannedRoots += 1;

        params?.onProgress?.({
          phase: 'android-media',
          scannedCount: 0,
          addedCount: 0,
          updatedCount: 0,
          removedCount: 0,
          message: 'Scanning Android MediaStore (Photos, Videos, Audio)...',
        });

        const mediaSnap = readNativeAndroidMediaSnapshot();
        const docsSnap = readNativeAndroidDocumentsSnapshot();
        const safSnap = readNativeAndroidSafSnapshot();
        const incomingMediaAndDocs: ShareDiscoveredItem[] = [];

        if (mediaSnap?.photos) {
          for (const p of mediaSnap.photos) {
            const folderPath = p.folderName || 'Camera';
            const cls = classifyFileItem({
              fileName: p.fileName,
              mimeType: p.mimeType,
              folderPath,
            });
            const fingerprint = buildShareFingerprint({
              sourceOrigin: 'android-mediastore',
              androidMediaId: `photo:${p.id}`,
              fileName: p.fileName,
              sizeBytes: p.sizeBytes,
            });
            incomingMediaAndDocs.push({
              id: `and_shr_pho_${p.id}`,
              fingerprint,
              kind: 'photo',
              subcategory: cls.kind === 'photo' ? cls.subcategory : 'other-photos',
              name: p.title || p.fileName,
              fileName: p.fileName,
              folderName: p.folderName || 'Photos',
              folderPath,
              sizeBytes: p.sizeBytes,
              modifiedAtMs: p.takenAtMs || Date.now(),
              addedAtMs: p.takenAtMs || Date.now(),
              extension: getExtensionFromName(p.fileName) || 'jpg',
              mimeType: p.mimeType || 'image/jpeg',
              thumbnailDataUrl: p.thumbnailDataUrl || '',
              width: p.width,
              height: p.height,
              canShareBinary: true,
              androidMediaId: p.id,
              androidUri: (p as { contentUri?: string }).contentUri || `content://media/external/images/media/${p.id}`,
              remoteUrl: p.photoUri,
              sourceOrigin: 'android-mediastore',
            });
          }
        }

        if (mediaSnap?.videos) {
          for (const v of mediaSnap.videos) {
            const folderPath = v.folderName || 'Movies';
            const cls = classifyFileItem({
              fileName: v.fileName,
              mimeType: v.mimeType,
              folderPath,
            });
            const fingerprint = buildShareFingerprint({
              sourceOrigin: 'android-mediastore',
              androidMediaId: `video:${v.id}`,
              fileName: v.fileName,
              sizeBytes: v.sizeBytes,
            });
            incomingMediaAndDocs.push({
              id: `and_shr_vid_${v.id}`,
              fingerprint,
              kind: 'video',
              subcategory: cls.kind === 'video' ? cls.subcategory : 'other-videos',
              name: v.title || v.fileName,
              fileName: v.fileName,
              folderName: v.folderName || 'Videos',
              folderPath,
              sizeBytes: v.sizeBytes,
              modifiedAtMs: v.modifiedAtMs || Date.now(),
              addedAtMs: v.modifiedAtMs || Date.now(),
              extension: getExtensionFromName(v.fileName) || 'mp4',
              mimeType: v.mimeType || 'video/mp4',
              thumbnailDataUrl: v.thumbnailDataUrl || '',
              durationSec: v.durationSec,
              width: v.width,
              height: v.height,
              canShareBinary: true,
              androidMediaId: v.id,
              androidUri: (v as { contentUri?: string }).contentUri || `content://media/external/video/media/${v.id}`,
              remoteUrl: v.playUri,
              sourceOrigin: 'android-mediastore',
            });
          }
        }

        if (mediaSnap?.audio) {
          for (const a of mediaSnap.audio) {
            const folderPath = a.folderName || 'Music';
            const cls = classifyFileItem({
              fileName: a.fileName,
              mimeType: a.mimeType,
              folderPath,
            });
            const fingerprint = buildShareFingerprint({
              sourceOrigin: 'android-mediastore',
              androidMediaId: `audio:${a.id}`,
              fileName: a.fileName,
              sizeBytes: a.sizeBytes,
            });
            incomingMediaAndDocs.push({
              id: `and_shr_aud_${a.id}`,
              fingerprint,
              kind: 'audio',
              subcategory: cls.kind === 'audio' ? cls.subcategory : 'other-audio',
              name: a.title || a.fileName,
              fileName: a.fileName,
              folderName: a.folderName || 'Music',
              folderPath,
              sizeBytes: a.sizeBytes,
              modifiedAtMs: a.modifiedAtMs || Date.now(),
              addedAtMs: a.modifiedAtMs || Date.now(),
              extension: getExtensionFromName(a.fileName) || 'mp3',
              mimeType: a.mimeType || 'audio/mpeg',
              thumbnailDataUrl: a.artworkDataUrl || '',
              durationSec: a.durationSec,
              artist: a.artist,
              album: a.album,
              canShareBinary: true,
              androidMediaId: a.id,
              androidUri: (a as { contentUri?: string }).contentUri || `content://media/external/audio/media/${a.id}`,
              remoteUrl: a.playUri,
              sourceOrigin: 'android-mediastore',
            });
          }
        }

        params?.onProgress?.({
          phase: 'android-docs',
          scannedCount: incomingMediaAndDocs.length,
          addedCount,
          updatedCount,
          removedCount,
          message: 'Scanning Android Documents, Downloads, Archives & APK files...',
        });

        const combinedDocs = [
          ...(docsSnap?.documents || []).map((d) => ({ ...d, origin: 'android-mediastore' as const })),
          ...(safSnap?.documents || []).map((d) => ({ ...d, origin: 'android-saf' as const })),
        ];

        for (const d of combinedDocs) {
          const cls = classifyFileItem({
            fileName: d.fileName,
            mimeType: d.mimeType,
            folderPath: d.folderPath || d.folderName,
          });
          const fingerprint = buildShareFingerprint({
            sourceOrigin: d.origin,
            androidMediaId: `${d.origin}:${d.id}:${d.contentUri}`,
            fileName: d.fileName,
            sizeBytes: d.sizeBytes,
          });
          incomingMediaAndDocs.push({
            id: `and_shr_doc_${Math.abs(hashCode(fingerprint)).toString(36)}`,
            fingerprint,
            kind: cls.kind,
            subcategory: cls.subcategory,
            name: d.fileName.replace(/\.[^.]+$/, '') || d.fileName,
            fileName: d.fileName,
            folderName: d.folderName || 'Documents',
            folderPath: d.folderPath || d.folderName || 'Documents',
            sizeBytes: d.sizeBytes,
            modifiedAtMs: d.modifiedAtMs || Date.now(),
            addedAtMs: d.modifiedAtMs || Date.now(),
            extension: getExtensionFromName(d.fileName),
            mimeType: inferShareMimeType(d.fileName, d.mimeType),
            canShareBinary: true,
            androidMediaId: d.id,
            androidUri: d.contentUri,
            remoteUrl: d.playUri || undefined,
            sourceOrigin: d.origin,
          });
        }

        const existingMediaPartition = existingAll.filter(
          (it) => it.sourceOrigin === 'android-mediastore' || it.sourceOrigin === 'android-saf'
        );
        const recMedia = reconcileShareLibraryPartition({
          existingPartition: existingMediaPartition,
          incomingEntries: incomingMediaAndDocs,
        });
        await saveShareItemsBatch(recMedia.toUpsert);
        await deleteShareItemsBatch(recMedia.toDeleteIds);
        addedCount += recMedia.addedCount;
        updatedCount += recMedia.updatedCount;
        removedCount += recMedia.removedCount;

        // Installed Apps & Games
        params?.onProgress?.({
          phase: 'android-apps',
          scannedCount: incomingMediaAndDocs.length,
          addedCount,
          updatedCount,
          removedCount,
          message: 'Scanning installed Android Apps & Games...',
        });

        const appsSnap = readNativeAndroidAppsSnapshot();
        if (appsSnap?.apps) {
          const incomingApps: ShareDiscoveredItem[] = appsSnap.apps.map((app) => {
            const fingerprint = buildShareFingerprint({
              sourceOrigin: 'android-package',
              packageName: app.packageName,
              fileName: `${app.appName}.apk`,
              sizeBytes: app.sizeBytes,
            });
            return {
              id: `and_pkg_${app.packageName.replace(/[^a-zA-Z0-9_.-]/g, '_')}`,
              fingerprint,
              kind: app.isGame ? 'game' : 'app',
              subcategory: app.isGame ? 'installed-games' : 'installed-apps',
              name: app.appName || app.packageName,
              fileName: `${(app.appName || app.packageName).replace(/[\\/:*?"<>|]/g, '_')}_v${app.versionName || '1.0'}.apk`,
              folderName: app.isGame ? 'Installed Games' : 'Installed Apps',
              folderPath: app.isGame ? 'Apps & Games/Games' : 'Apps & Games/Apps',
              sizeBytes: app.sizeBytes || 0,
              modifiedAtMs: app.updatedAtMs || Date.now(),
              addedAtMs: app.updatedAtMs || Date.now(),
              extension: 'apk',
              mimeType: 'application/vnd.android.package-archive',
              iconDataUrl: app.iconDataUrl || '',
              packageName: app.packageName,
              versionName: app.versionName,
              versionCode: app.versionCode,
              isSystemApp: app.isSystemApp,
              isGame: app.isGame,
              isSplitApk: app.isSplitApk,
              canShareBinary: Boolean(app.canShareBinary),
              shareRestrictionReason: app.shareRestrictionReason || undefined,
              androidFilePath: app.apkPath,
              sourceOrigin: 'android-package',
            };
          });

          const existingPkgPartition = existingAll.filter(
            (it) => it.sourceOrigin === 'android-package'
          );
          const recPkg = reconcileShareLibraryPartition({
            existingPartition: existingPkgPartition,
            incomingEntries: incomingApps,
          });
          await saveShareItemsBatch(recPkg.toUpsert);
          await deleteShareItemsBatch(recPkg.toDeleteIds);
          addedCount += recPkg.addedCount;
          updatedCount += recPkg.updatedCount;
          removedCount += recPkg.removedCount;
        }
      }
    }

    // 2. Persisted Chromium Folder Roots (both WAQAS SHARE roots + Gallery roots!)
    const [shareRoots, galleryRoots] = await Promise.all([
      listShareRoots(),
      listGrantedMediaRootHandles().catch(() => []),
    ]);

    const combinedRoots: Array<{
      id: string;
      name: string;
      handle: FileSystemDirectoryHandle;
      isShareRoot: boolean;
      shareRootEntry?: StoredShareRootEntry;
    }> = [];

    for (const r of shareRoots) {
      combinedRoots.push({
        id: r.id,
        name: r.name,
        handle: r.handle,
        isShareRoot: true,
        shareRootEntry: r,
      });
    }
    for (const gr of galleryRoots) {
      const dup = combinedRoots.some((x) => x.name === gr.name);
      if (!dup) {
        combinedRoots.push({
          id: gr.id,
          name: gr.name,
          handle: gr.handle,
          isShareRoot: false,
        });
      }
    }

    for (const root of combinedRoots) {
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
      const collected: Array<{
        file: File;
        folderName: string;
        folderPath: string;
        handle: FileSystemFileHandle;
      }> = [];

      await walkShareDirectory({
        dir: root.handle,
        relPath: root.name || 'Device Folder',
        depth: 0,
        collected,
        onScanned: (cnt, folder) => {
          params?.onProgress?.({
            phase: 'folders',
            scannedCount: cnt,
            addedCount,
            updatedCount,
            removedCount,
            currentFolder: folder,
            message: `Scanning "${folder}" (${cnt} files discovered)...`,
          });
        },
      });

      const existingPartition = existingAll.filter(
        (it) => it.sourceOrigin === 'folder-handle' && it.rootFolderId === root.id
      );
      const existingPrevByFp = new Map<string, ShareDiscoveredItem>();
      for (const prev of existingPartition) {
        existingPrevByFp.set(prev.fingerprint, prev);
      }

      const incoming: ShareDiscoveredItem[] = [];
      for (let i = 0; i < collected.length; i += 1) {
        const entry = collected[i];
        const fp = buildShareFingerprint({
          sourceOrigin: 'folder-handle',
          folderPath: entry.folderPath,
          fileName: entry.file.name,
          sizeBytes: entry.file.size,
        });
        const prev = existingPrevByFp.get(fp);
        const item = buildItemFromFile({
          file: entry.file,
          folderName: entry.folderName,
          folderPath: entry.folderPath,
          sourceOrigin: 'folder-handle',
          rootFolderId: root.id,
          hasStoredHandle: true,
          existingThumb: prev?.thumbnailDataUrl,
          durationSec: prev?.durationSec,
          width: prev?.width,
          height: prev?.height,
          artist: prev?.artist,
          album: prev?.album,
        });
        registerShareSessionFile(item.id, entry.file);
        await saveShareFileHandle(item.id, entry.handle).catch(() => {});

        await enrichMediaMetadataIfNeeded(item, entry.file, budgetCounter);
        incoming.push(item);

        if (i % 40 === 0) {
          params?.onProgress?.({
            phase: 'indexing',
            scannedCount: collected.length,
            addedCount,
            updatedCount,
            removedCount,
            currentFolder: entry.folderName,
            message: `Indexing ${i + 1} / ${collected.length} files in ${root.name}...`,
          });
        }
      }

      const rec = reconcileShareLibraryPartition({
        existingPartition,
        incomingEntries: incoming,
      });
      await saveShareItemsBatch(rec.toUpsert);
      await deleteShareItemsBatch(rec.toDeleteIds);
      addedCount += rec.addedCount;
      updatedCount += rec.updatedCount;
      removedCount += rec.removedCount;

      if (root.isShareRoot && root.shareRootEntry) {
        const rootTotalBytes = incoming.reduce((acc, it) => acc + it.sizeBytes, 0);
        await saveShareRoot({
          ...root.shareRootEntry,
          lastScannedAtMs: Date.now(),
          totalItems: incoming.length,
          totalBytes: rootTotalBytes,
        }).catch(() => {});
      }
    }

    // 3. Mirror WAQAS CHAT Photo Gallery, Video Gallery, Audio Player + Cached Chat Docs/Voice/Files
    const lastUid = getLastSignedInUidHint();
    const [photos, videos, audios, nearbyMsgs, inbox] = await Promise.all([
      listLibraryPhotos().catch(() => []),
      listLibraryVideos().catch(() => []),
      listLibraryAudioTracks().catch(() => []),
      listNearbyMessages().catch(() => []),
      lastUid ? loadCachedInbox(lastUid).catch(() => []) : Promise.resolve([]),
    ]);

    const currentItems = await listShareItems();
    const existingById = new Map<string, ShareDiscoveredItem>();
    const knownKeyMap = new Map<string, ShareDiscoveredItem>();
    for (const it of currentItems) {
      existingById.set(it.id, it);
      knownKeyMap.set(`${it.kind}:${it.fileName.toLowerCase()}:${it.sizeBytes}`, it);
    }

    const mirrorToUpsert: ShareDiscoveredItem[] = [];

    for (const p of photos) {
      const id = `mir_pho_${p.id}`;
      const existingMir = existingById.get(id);
      const dupOther = knownKeyMap.get(`photo:${p.fileName.toLowerCase()}:${p.sizeBytes}`);
      if (dupOther && dupOther.id !== id) continue;

      const cls = classifyFileItem({
        fileName: p.fileName,
        mimeType: p.mimeType,
        folderPath: p.folderName,
      });
      const canShare = Boolean(
        p.hasStoredBlob ||
          p.hasStoredHandle ||
          p.androidMediaId ||
          (p.remoteUrl && (p.remoteUrl.startsWith('data:') || p.remoteUrl.startsWith('blob:') || p.remoteUrl.startsWith('https://')))
      );
      const candidate: ShareDiscoveredItem = {
        id,
        fingerprint: buildShareFingerprint({
          sourceOrigin: p.origin === 'waqas-share' ? 'waqas-share-received' : 'local-file',
          folderPath: p.folderName,
          fileName: p.fileName,
          sizeBytes: p.sizeBytes,
        }),
        kind: 'photo',
        subcategory: cls.kind === 'photo' ? cls.subcategory : 'other-photos',
        name: p.title || p.fileName,
        fileName: p.fileName,
        folderName: p.folderName || 'Photos',
        folderPath: p.folderName || 'Photos',
        sizeBytes: p.sizeBytes,
        modifiedAtMs: p.takenAtMs || p.addedAtMs,
        addedAtMs: p.addedAtMs,
        extension: p.extension,
        mimeType: p.mimeType,
        thumbnailDataUrl: p.thumbnailDataUrl || existingMir?.thumbnailDataUrl,
        width: p.width,
        height: p.height,
        canShareBinary: canShare,
        shareRestrictionReason: canShare
          ? undefined
          : 'Requires folder permission or re-selection to read binary.',
        mirroredLibrary: 'photo',
        mirroredItemId: p.id,
        sourceOrigin: p.origin === 'waqas-share' ? 'waqas-share-received' : 'local-file',
        remoteUrl: p.remoteUrl,
        receivedAtMs: p.origin === 'waqas-share' ? p.addedAtMs : undefined,
      };
      if (
        !existingMir ||
        existingMir.canShareBinary !== candidate.canShareBinary ||
        existingMir.mirroredItemId !== candidate.mirroredItemId ||
        (!existingMir.thumbnailDataUrl && candidate.thumbnailDataUrl)
      ) {
        mirrorToUpsert.push(candidate);
        if (!existingMir) addedCount += 1;
        else updatedCount += 1;
      }
    }

    for (const v of videos) {
      const id = `mir_vid_${v.id}`;
      const existingMir = existingById.get(id);
      const dupOther = knownKeyMap.get(`video:${v.fileName.toLowerCase()}:${v.sizeBytes}`);
      if (dupOther && dupOther.id !== id) continue;

      const cls = classifyFileItem({
        fileName: v.fileName,
        mimeType: v.mimeType,
        folderPath: v.folderName,
      });
      const canShare = Boolean(
        v.hasStoredBlob ||
          v.hasStoredHandle ||
          v.androidMediaId ||
          (v.remoteUrl && (v.remoteUrl.startsWith('data:') || v.remoteUrl.startsWith('blob:') || v.remoteUrl.startsWith('https://')))
      );
      const candidate: ShareDiscoveredItem = {
        id,
        fingerprint: buildShareFingerprint({
          sourceOrigin: v.origin === 'waqas-share' ? 'waqas-share-received' : 'local-file',
          folderPath: v.folderName,
          fileName: v.fileName,
          sizeBytes: v.sizeBytes,
        }),
        kind: 'video',
        subcategory: cls.kind === 'video' ? cls.subcategory : 'other-videos',
        name: v.title || v.fileName,
        fileName: v.fileName,
        folderName: v.folderName || 'Videos',
        folderPath: v.folderName || 'Videos',
        sizeBytes: v.sizeBytes,
        modifiedAtMs: v.fileModifiedAtMs || v.addedAtMs,
        addedAtMs: v.addedAtMs,
        extension: v.extension,
        mimeType: v.mimeType,
        thumbnailDataUrl: v.thumbnailDataUrl || existingMir?.thumbnailDataUrl,
        durationSec: v.durationSec,
        width: v.width,
        height: v.height,
        canShareBinary: canShare,
        shareRestrictionReason: canShare
          ? undefined
          : 'Grant folder access once so browser can read & stream this video.',
        mirroredLibrary: 'video',
        mirroredItemId: v.id,
        sourceOrigin: v.origin === 'waqas-share' ? 'waqas-share-received' : 'local-file',
        remoteUrl: v.remoteUrl,
        receivedAtMs: v.origin === 'waqas-share' ? v.addedAtMs : undefined,
      };
      if (
        !existingMir ||
        existingMir.canShareBinary !== candidate.canShareBinary ||
        existingMir.mirroredItemId !== candidate.mirroredItemId ||
        existingMir.durationSec !== candidate.durationSec ||
        (!existingMir.thumbnailDataUrl && candidate.thumbnailDataUrl)
      ) {
        mirrorToUpsert.push(candidate);
        if (!existingMir) addedCount += 1;
        else updatedCount += 1;
      }
    }

    for (const a of audios) {
      const id = `mir_aud_${a.id}`;
      const existingMir = existingById.get(id);
      const dupOther = knownKeyMap.get(`audio:${a.fileName.toLowerCase()}:${a.sizeBytes}`);
      if (dupOther && dupOther.id !== id) continue;

      const cls = classifyFileItem({
        fileName: a.fileName,
        mimeType: a.mimeType,
        folderPath: a.folderName,
      });
      const canShare = Boolean(
        a.hasStoredBlob ||
          a.hasStoredHandle ||
          a.androidMediaId ||
          (a.remoteUrl && (a.remoteUrl.startsWith('data:') || a.remoteUrl.startsWith('blob:') || a.remoteUrl.startsWith('https://')))
      );
      const candidate: ShareDiscoveredItem = {
        id,
        fingerprint: buildShareFingerprint({
          sourceOrigin: a.origin === 'waqas-share' ? 'waqas-share-received' : 'local-file',
          folderPath: a.folderName,
          fileName: a.fileName,
          sizeBytes: a.sizeBytes,
        }),
        kind: 'audio',
        subcategory: cls.kind === 'audio' ? cls.subcategory : 'other-audio',
        name: a.title || a.fileName,
        fileName: a.fileName,
        folderName: a.folderName || 'Audio',
        folderPath: a.folderName || 'Audio',
        sizeBytes: a.sizeBytes,
        modifiedAtMs: a.fileModifiedAtMs || a.addedAtMs,
        addedAtMs: a.addedAtMs,
        extension: a.extension,
        mimeType: a.mimeType,
        thumbnailDataUrl: a.artworkDataUrl || existingMir?.thumbnailDataUrl,
        durationSec: a.durationSec,
        artist: a.artist,
        album: a.album,
        canShareBinary: canShare,
        shareRestrictionReason: canShare
          ? undefined
          : 'Grant folder access once to stream this audio file.',
        mirroredLibrary: 'audio',
        mirroredItemId: a.id,
        sourceOrigin: a.origin === 'waqas-share' ? 'waqas-share-received' : 'local-file',
        remoteUrl: a.remoteUrl,
        receivedAtMs: a.origin === 'waqas-share' ? a.addedAtMs : undefined,
      };
      if (
        !existingMir ||
        existingMir.canShareBinary !== candidate.canShareBinary ||
        existingMir.mirroredItemId !== candidate.mirroredItemId ||
        existingMir.durationSec !== candidate.durationSec ||
        existingMir.artist !== candidate.artist
      ) {
        mirrorToUpsert.push(candidate);
        if (!existingMir) addedCount += 1;
        else updatedCount += 1;
      }
    }

    // Also discover documents/APKs/archives/voice notes from cached Offline Nearby Chat messages & WAQAS CHAT messages
    for (const nm of nearbyMsgs) {
      if (!nm.mediaDataUrl || !nm.mediaName) continue;
      if (nm.type !== 'file' && nm.type !== 'audio' && nm.type !== 'voice') continue;
      const id = `mir_nb_${nm.id}`;
      if (existingById.has(id)) continue;
      const sizeBytes = nm.mediaSize || nm.mediaDataUrl.length;
      const cls = classifyFileItem({
        fileName: nm.mediaName,
        mimeType: nm.mediaMime,
        folderPath: 'Nearby Chat',
      });
      if (knownKeyMap.has(`${cls.kind}:${nm.mediaName.toLowerCase()}:${sizeBytes}`)) continue;
      mirrorToUpsert.push({
        id,
        fingerprint: buildShareFingerprint({
          sourceOrigin: 'local-file',
          folderPath: 'Nearby Chat',
          fileName: nm.mediaName,
          sizeBytes,
        }),
        kind: cls.kind,
        subcategory: cls.subcategory,
        name: nm.mediaName.replace(/\.[^.]+$/, '') || nm.mediaName,
        fileName: nm.mediaName,
        folderName: 'Nearby Chat',
        folderPath: 'WAQAS CHAT/Nearby',
        sizeBytes,
        modifiedAtMs: nm.timestamp || Date.now(),
        addedAtMs: nm.timestamp || Date.now(),
        extension: getExtensionFromName(nm.mediaName),
        mimeType: inferShareMimeType(nm.mediaName, nm.mediaMime),
        durationSec: nm.audioDuration,
        canShareBinary: true,
        sourceOrigin: 'local-file',
        remoteUrl: nm.mediaDataUrl,
      });
      addedCount += 1;
    }

    for (const conv of inbox.slice(0, 35)) {
      const msgs = await loadCachedMessages(conv.convId).catch(() => []);
      for (const m of msgs) {
        if (!m.mediaUrl || (m.type !== 'file' && m.type !== 'audio' && m.type !== 'voice')) continue;
        const fileName =
          m.mediaName || (m.type === 'audio' || m.type === 'voice' ? `voice_${m.id}.webm` : `doc_${m.id}`);
        const id = `mir_chatdoc_${m.id}`;
        if (existingById.has(id)) continue;
        const sizeBytes = m.mediaSize || 0;
        const cls = classifyFileItem({
          fileName,
          mimeType: m.mediaMime,
          folderPath: 'WAQAS CHAT Downloads',
        });
        if (knownKeyMap.has(`${cls.kind}:${fileName.toLowerCase()}:${sizeBytes}`)) continue;
        const createdAtMs =
          typeof m.createdAt === 'number' && Number.isFinite(m.createdAt)
            ? m.createdAt
            : Date.now();
        mirrorToUpsert.push({
          id,
          fingerprint: buildShareFingerprint({
            sourceOrigin: 'local-file',
            folderPath: 'WAQAS CHAT Downloads',
            fileName,
            sizeBytes,
          }),
          kind: cls.kind,
          subcategory: cls.subcategory,
          name: fileName.replace(/\.[^.]+$/, '') || fileName,
          fileName,
          folderName: 'WAQAS CHAT Downloads',
          folderPath: 'WAQAS CHAT/Downloads',
          sizeBytes,
          modifiedAtMs: createdAtMs,
          addedAtMs: createdAtMs,
          extension: getExtensionFromName(fileName),
          mimeType: inferShareMimeType(fileName, m.mediaMime),
          durationSec: m.audioDuration,
          canShareBinary: true,
          sourceOrigin: 'local-file',
          remoteUrl: m.mediaUrl,
        });
        addedCount += 1;
      }
    }

    if (mirrorToUpsert.length > 0) {
      await saveShareItemsBatch(mirrorToUpsert);
    }

    const finalList = await listShareItems();
    const totalBytes = finalList.reduce((acc, it) => acc + (it.sizeBytes || 0), 0);

    params?.onProgress?.({
      phase: 'done',
      scannedCount: finalList.length,
      addedCount,
      updatedCount,
      removedCount,
      message: `Discovered ${finalList.length} files & apps.`,
    });

    return {
      totalItems: finalList.length,
      totalBytes,
      addedCount,
      updatedCount,
      removedCount,
      scannedRoots,
      usedNativeAndroid,
    };
  })().finally(() => {
    activeShareScanPromise = null;
  });

  return activeShareScanPromise;
}

export async function grantShareStorageAccess(params?: {
  onProgress?: (p: ShareScanProgress) => void;
}): Promise<{
  outcome: 'granted' | 'canceled' | 'unsupported';
  folderName?: string;
  summary?: ShareScanSummary;
}> {
  if (isNativeAndroidBridgeAvailable()) {
    const bridge = getAndroidMediaBridge();
    if (!bridge?.getPermissionStatus?.()) {
      const ok = requestNativeAndroidPermissions();
      if (!ok) {
        return { outcome: 'canceled' };
      }
    } else if (typeof bridge.requestSafFolderAccess === 'function') {
      // Allow Android APK user to authorize additional SAF folders (Downloads, Documents, WhatsApp/Media)
      requestNativeAndroidSafFolder();
      return { outcome: 'granted', folderName: 'Android Storage Access' };
    }
    const summary = await scanAllPhoneContentIncremental({ onProgress: params?.onProgress });
    return { outcome: 'granted', folderName: 'Android Storage & Apps', summary };
  }

  const w = window as PickerWindow;
  if (typeof w.showDirectoryPicker !== 'function') {
    return { outcome: 'unsupported' };
  }

  try {
    const dirHandle = await w.showDirectoryPicker({
      id: 'waqas_share_root',
      mode: 'read',
      startIn: 'downloads',
    });

    const existingRoots = await listShareRoots();
    let matchedId = '';
    for (const root of existingRoots) {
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

    const entry: StoredShareRootEntry = {
      id: matchedId || `sroot_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      name: dirHandle.name || 'Device Folder',
      handle: dirHandle,
      grantedAtMs: Date.now(),
      lastScannedAtMs: 0,
      totalItems: 0,
      totalBytes: 0,
    };
    await saveShareRoot(entry);

    const summary = await scanAllPhoneContentIncremental({ onProgress: params?.onProgress });
    return { outcome: 'granted', folderName: dirHandle.name, summary };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { outcome: 'canceled' };
    }
    return { outcome: 'unsupported' };
  }
}

export async function reauthorizeShareRoots(params?: {
  onProgress?: (p: ShareScanProgress) => void;
}): Promise<ShareScanSummary> {
  if (isNativeAndroidBridgeAvailable()) {
    requestNativeAndroidPermissions();
    return scanAllPhoneContentIncremental(params);
  }
  const [roots, mediaRoots] = await Promise.all([
    listShareRoots(),
    listGrantedMediaRootHandles().catch(() => []),
  ]);
  for (const r of [...roots, ...mediaRoots]) {
    const dir = r.handle as PermissionCapableDirectoryHandle;
    try {
      let state: PermissionState = dir.queryPermission
        ? await dir.queryPermission({ mode: 'read' })
        : 'granted';
      if (state !== 'granted' && dir.requestPermission) {
        state = await dir.requestPermission({ mode: 'read' });
      }
    } catch {
      // user declined
    }
  }
  return scanAllPhoneContentIncremental(params);
}

/**
 * Multi-file / Folder importer supporting Photos, Videos, Audio, Documents, Archives, APKs & All Files.
 * Enriches thumbnails, video duration, and audio tags/duration cleanly without duplicates.
 */
export async function importPickedFilesIntoShare(params: {
  files: File[];
  handles?: Array<FileSystemFileHandle | undefined>;
  defaultFolderName?: string;
  onProgress?: (p: ShareScanProgress) => void;
}): Promise<{ addedCount: number; skippedDuplicates: number; totalBytes: number }> {
  const existing = await listShareItems();
  const knownFp = new Set(existing.map((it) => it.fingerprint));
  const batch: ShareDiscoveredItem[] = [];
  const budgetCounter = { videoCount: 0, photoCount: 0, audioCount: 0 };
  let totalBytes = 0;
  let skippedDuplicates = 0;

  for (let i = 0; i < params.files.length; i += 1) {
    const file = params.files[i];
    if (file.size <= 0) continue;
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
    const fallbackFolder = params.defaultFolderName || 'Selected Files';
    const folderPath = rel ? rel.split('/').slice(0, -1).join('/') || fallbackFolder : fallbackFolder;
    const folderName = folderPath.split('/').filter(Boolean).pop() || fallbackFolder;
    if (shouldSkipRestrictedFolder(folderPath)) continue;

    const handle = params.handles?.[i];
    const item = buildItemFromFile({
      file,
      folderName,
      folderPath,
      sourceOrigin: 'local-file',
      hasStoredHandle: Boolean(handle),
      hasStoredBlob: false,
    });
    if (knownFp.has(item.fingerprint)) {
      skippedDuplicates += 1;
      continue;
    }
    knownFp.add(item.fingerprint);

    registerShareSessionFile(item.id, file);
    if (handle) {
      await saveShareFileHandle(item.id, handle).catch(() => {});
    }
    if (!handle && file.size <= 35 * 1024 * 1024) {
      const saved = await saveShareBlob(item.id, file)
        .then(() => true)
        .catch(() => false);
      item.hasStoredBlob = saved;
    }

    await enrichMediaMetadataIfNeeded(item, file, budgetCounter);

    batch.push(item);
    totalBytes += file.size;

    if (i % 10 === 0 || i === params.files.length - 1) {
      params.onProgress?.({
        phase: 'indexing',
        scannedCount: i + 1,
        addedCount: batch.length,
        updatedCount: 0,
        removedCount: 0,
        currentFolder: folderName,
        message: `Added ${batch.length} files from ${folderName}...`,
      });
    }
  }

  await saveShareItemsBatch(batch);
  params.onProgress?.({
    phase: 'done',
    scannedCount: params.files.length,
    addedCount: batch.length,
    updatedCount: 0,
    removedCount: 0,
    message: `Added ${batch.length} new files.`,
  });

  return { addedCount: batch.length, skippedDuplicates, totalBytes };
}
