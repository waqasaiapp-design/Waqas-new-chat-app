/**
 * Native Android MediaStore, Documents, PackageManager & Streaming Bridge Adapter.
 *
 * When WAQAS CHAT runs inside an Android WebView / APK host that injects
 * `window.WaqasAndroidMediaBridge` (see `/android-companion/app/src/main/java/com/waqaspos/waqaschat/media/WaqasMediaStoreBridge.kt`),
 * this module discovers all accessible Android MediaStore media, documents/archives/APKs,
 * and installed apps/games automatically — and supports memory-safe chunked binary streaming.
 *
 * When running inside a regular mobile/desktop browser, bridge probes return null/false
 * cleanly without inventing mock media or fake apps.
 */

export interface AndroidBridgeVideoItem {
  id: string;
  title: string;
  fileName: string;
  folderName: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  modifiedAtMs: number;
  playUri: string;
  thumbnailDataUrl?: string;
}

export interface AndroidBridgePhotoItem {
  id: string;
  title: string;
  fileName: string;
  folderName: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
  takenAtMs: number;
  photoUri: string;
  thumbnailDataUrl?: string;
}

export interface AndroidBridgeAudioItem {
  id: string;
  title: string;
  fileName: string;
  artist?: string;
  album?: string;
  folderName: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  modifiedAtMs: number;
  playUri: string;
  artworkDataUrl?: string;
}

export interface AndroidBridgeDocumentItem {
  id: string;
  fileName: string;
  folderName: string;
  folderPath: string;
  mimeType: string;
  sizeBytes: number;
  modifiedAtMs: number;
  contentUri: string;
  playUri: string;
}

export interface AndroidBridgeInstalledAppItem {
  packageName: string;
  appName: string;
  versionName: string;
  versionCode: number;
  isGame: boolean;
  isSystemApp: boolean;
  isSplitApk: boolean;
  canShareBinary: boolean;
  shareRestrictionReason?: string;
  apkPath?: string;
  sizeBytes: number;
  updatedAtMs: number;
  iconDataUrl?: string;
}

export interface AndroidBridgeMediaSnapshot {
  permissionGranted: boolean;
  videos?: AndroidBridgeVideoItem[];
  photos?: AndroidBridgePhotoItem[];
  audio?: AndroidBridgeAudioItem[];
}

export interface AndroidBridgeDocumentsSnapshot {
  permissionGranted: boolean;
  documents?: AndroidBridgeDocumentItem[];
}

export interface AndroidBridgeAppsSnapshot {
  apps?: AndroidBridgeInstalledAppItem[];
}

export interface AndroidBridgeStorageStats {
  availableBytes: number;
  totalBytes: number;
}

export interface WaqasAndroidMediaBridgeInterface {
  getPermissionStatus?: () => boolean;
  requestMediaPermissions?: () => boolean;
  scanAllMediaJson?: () => string;
  scanDocumentsAndApksJson?: () => string;
  scanInstalledAppsJson?: () => string;
  requestSafFolderAccess?: () => boolean;
  scanSafFoldersJson?: () => string;
  getStorageStatsJson?: () => string;
  readFileChunkBase64?: (uriOrPath: string, offset: number, length: number) => string;
  beginSaveReceivedFile?: (fileName: string, categoryFolder: string, mimeType: string) => string;
  beginSaveVideoToGallery?: (fileName: string, mimeType: string) => string;
  appendReceivedChunkBase64?: (token: string, base64Chunk: string) => boolean;
  finalizeReceivedFile?: (token: string) => string;
  deleteMediaUri?: (mediaType: 'video' | 'photo' | 'audio' | 'file', mediaId: string) => boolean;
  shareMediaUri?: (mediaType: 'video' | 'photo' | 'audio' | 'file', mediaId: string) => boolean;
}

interface BridgeWindow extends Window {
  WaqasAndroidMediaBridge?: WaqasAndroidMediaBridgeInterface;
}

export function getAndroidMediaBridge(): WaqasAndroidMediaBridgeInterface | null {
  if (typeof window === 'undefined') return null;
  const w = window as BridgeWindow;
  return w.WaqasAndroidMediaBridge || null;
}

export function isNativeAndroidBridgeAvailable(): boolean {
  const bridge = getAndroidMediaBridge();
  return Boolean(bridge && typeof bridge.scanAllMediaJson === 'function');
}

export function isNativeAndroidAppsBridgeAvailable(): boolean {
  const bridge = getAndroidMediaBridge();
  return Boolean(bridge && typeof bridge.scanInstalledAppsJson === 'function');
}

export function requestNativeAndroidPermissions(): boolean {
  const bridge = getAndroidMediaBridge();
  if (!bridge || typeof bridge.requestMediaPermissions !== 'function') return false;
  try {
    return Boolean(bridge.requestMediaPermissions());
  } catch {
    return false;
  }
}

export function requestNativeAndroidSafFolder(): boolean {
  const bridge = getAndroidMediaBridge();
  if (!bridge || typeof bridge.requestSafFolderAccess !== 'function') return false;
  try {
    return Boolean(bridge.requestSafFolderAccess());
  } catch {
    return false;
  }
}

export function readNativeAndroidMediaSnapshot(): AndroidBridgeMediaSnapshot | null {
  const bridge = getAndroidMediaBridge();
  if (!bridge || typeof bridge.scanAllMediaJson !== 'function') return null;
  try {
    const raw = bridge.scanAllMediaJson();
    if (!raw) return null;
    return JSON.parse(raw) as AndroidBridgeMediaSnapshot;
  } catch {
    return null;
  }
}

export function readNativeAndroidDocumentsSnapshot(): AndroidBridgeDocumentsSnapshot | null {
  const bridge = getAndroidMediaBridge();
  if (!bridge || typeof bridge.scanDocumentsAndApksJson !== 'function') return null;
  try {
    const raw = bridge.scanDocumentsAndApksJson();
    if (!raw) return null;
    return JSON.parse(raw) as AndroidBridgeDocumentsSnapshot;
  } catch {
    return null;
  }
}

export function readNativeAndroidSafSnapshot(): AndroidBridgeDocumentsSnapshot | null {
  const bridge = getAndroidMediaBridge();
  if (!bridge || typeof bridge.scanSafFoldersJson !== 'function') return null;
  try {
    const raw = bridge.scanSafFoldersJson();
    if (!raw) return null;
    return JSON.parse(raw) as AndroidBridgeDocumentsSnapshot;
  } catch {
    return null;
  }
}

export function readNativeAndroidAppsSnapshot(): AndroidBridgeAppsSnapshot | null {
  const bridge = getAndroidMediaBridge();
  if (!bridge || typeof bridge.scanInstalledAppsJson !== 'function') return null;
  try {
    const raw = bridge.scanInstalledAppsJson();
    if (!raw) return null;
    return JSON.parse(raw) as AndroidBridgeAppsSnapshot;
  } catch {
    return null;
  }
}

export function readNativeAndroidStorageStats(): AndroidBridgeStorageStats | null {
  const bridge = getAndroidMediaBridge();
  if (!bridge || typeof bridge.getStorageStatsJson !== 'function') return null;
  try {
    const raw = bridge.getStorageStatsJson();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AndroidBridgeStorageStats>;
    if (typeof parsed.availableBytes === 'number' && typeof parsed.totalBytes === 'number') {
      return {
        availableBytes: parsed.availableBytes,
        totalBytes: parsed.totalBytes,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function readNativeFileChunkBytes(
  uriOrPath: string,
  offset: number,
  length: number
): Uint8Array | null {
  const bridge = getAndroidMediaBridge();
  if (!bridge || typeof bridge.readFileChunkBase64 !== 'function') return null;
  try {
    const b64 = bridge.readFileChunkBase64(uriOrPath, offset, length);
    if (!b64) return new Uint8Array(0);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export async function saveReceivedBlobToNativeAndroidDownloads(params: {
  fileName: string;
  categoryFolder: string;
  mimeType: string;
  blob: Blob;
}): Promise<string | null> {
  const bridge = getAndroidMediaBridge();
  if (
    !bridge ||
    typeof bridge.beginSaveReceivedFile !== 'function' ||
    typeof bridge.appendReceivedChunkBase64 !== 'function' ||
    typeof bridge.finalizeReceivedFile !== 'function'
  ) {
    return null;
  }
  try {
    const token = bridge.beginSaveReceivedFile(
      params.fileName,
      params.categoryFolder,
      params.mimeType
    );
    if (!token) return null;

    const sliceSize = 128 * 1024;
    for (let offset = 0; offset < params.blob.size; offset += sliceSize) {
      const buf = new Uint8Array(await params.blob.slice(offset, offset + sliceSize).arrayBuffer());
      let binary = '';
      const step = 0x8000;
      for (let i = 0; i < buf.length; i += step) {
        binary += String.fromCharCode(...buf.subarray(i, i + step));
      }
      const ok = bridge.appendReceivedChunkBase64(token, btoa(binary));
      if (!ok) return null;
    }

    const savedUri = bridge.finalizeReceivedFile(token);
    return savedUri || null;
  } catch {
    return null;
  }
}

export async function saveVideoBlobToNativeAndroidGallery(params: {
  fileName: string;
  mimeType: string;
  blob: Blob;
}): Promise<{ savedUri: string; locationLabel: string } | null> {
  const bridge = getAndroidMediaBridge();
  if (
    !bridge ||
    typeof bridge.appendReceivedChunkBase64 !== 'function' ||
    typeof bridge.finalizeReceivedFile !== 'function'
  ) {
    return null;
  }

  let token = '';
  let locationLabel = 'Downloads/WAQAS SHARE/Downloads';
  try {
    if (typeof bridge.beginSaveVideoToGallery === 'function') {
      token = bridge.beginSaveVideoToGallery(params.fileName, params.mimeType);
      locationLabel = 'Gallery (Movies/WAQAS CHAT)';
    }
    if (!token && typeof bridge.beginSaveReceivedFile === 'function') {
      token = bridge.beginSaveReceivedFile(params.fileName, 'Downloads', params.mimeType);
      locationLabel = 'Downloads/WAQAS SHARE/Downloads';
    }
    if (!token) return null;

    const sliceSize = 128 * 1024;
    for (let offset = 0; offset < params.blob.size; offset += sliceSize) {
      const buf = new Uint8Array(await params.blob.slice(offset, offset + sliceSize).arrayBuffer());
      let binary = '';
      const step = 0x8000;
      for (let i = 0; i < buf.length; i += step) {
        binary += String.fromCharCode(...buf.subarray(i, i + step));
      }
      const ok = bridge.appendReceivedChunkBase64(token, btoa(binary));
      if (!ok) return null;
    }

    const savedUri = bridge.finalizeReceivedFile(token);
    if (!savedUri) return null;
    return { savedUri, locationLabel };
  } catch {
    return null;
  }
}

export function deleteViaNativeAndroidBridge(
  mediaType: 'video' | 'photo' | 'audio' | 'file',
  androidMediaId: string
): boolean {
  const bridge = getAndroidMediaBridge();
  if (!bridge || typeof bridge.deleteMediaUri !== 'function') return false;
  try {
    return Boolean(bridge.deleteMediaUri(mediaType, androidMediaId));
  } catch {
    return false;
  }
}
