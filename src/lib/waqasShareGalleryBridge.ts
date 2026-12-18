import { ShareDiscoveredItem, ShareItemKind, ShareSubcategory } from '../types/waqasShare';
import { importAudioFiles } from './audioPlayerStore';
import {
  isNativeAndroidBridgeAvailable,
  saveReceivedBlobToNativeAndroidDownloads,
} from './nativeAndroidMediaBridge';
import { importPhotoFiles } from './photoGalleryStore';
import { saveDownloadedOrRemoteVideoToLibrary } from './videoLibraryStore';
import { getExtensionFromName } from './videoCodecUtils';
import {
  buildShareFingerprint,
  classifyFileItem,
  inferShareMimeType,
} from './waqasShareClassifier';
import {
  findDuplicateReceivedShareItem,
  registerShareSessionFile,
  saveShareBlob,
  saveShareItem,
} from './waqasShareStore';

export async function persistReceivedShareFile(params: {
  fileName: string;
  mimeType?: string;
  kind?: ShareItemKind;
  subcategory?: ShareSubcategory;
  blob: Blob;
  sha256: string;
  senderName: string;
  transferId: string;
}): Promise<{
  duplicate: boolean;
  item: ShareDiscoveredItem;
  nativeSavedUri?: string | null;
}> {
  const existingDup = await findDuplicateReceivedShareItem({
    fileName: params.fileName,
    sizeBytes: params.blob.size,
    sha256: params.sha256,
  });

  if (existingDup) {
    return {
      duplicate: true,
      item: existingDup,
    };
  }

  const classified = classifyFileItem({
    fileName: params.fileName,
    mimeType: params.mimeType || params.blob.type,
    folderPath: 'WAQAS SHARE/Received',
  });
  const kind = params.kind || classified.kind;
  const subcategory = params.subcategory || classified.subcategory;
  const mimeType = inferShareMimeType(params.fileName, params.mimeType || params.blob.type);
  const ext = getExtensionFromName(params.fileName);

  const now = Date.now();
  const itemId = `rcv_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const fingerprint = buildShareFingerprint({
    sourceOrigin: 'waqas-share-received',
    folderPath: 'WAQAS SHARE/Received',
    fileName: params.fileName,
    sizeBytes: params.blob.size,
  });

  registerShareSessionFile(itemId, params.blob);

  // Auto-integrate into WAQAS CHAT native libraries first so we don't store duplicate blobs in IndexedDB
  const fileObj = new File([params.blob], params.fileName, {
    type: mimeType,
    lastModified: now,
  });

  let mirroredLibrary: ShareDiscoveredItem['mirroredLibrary'] | undefined;
  let mirroredItemId: string | undefined;
  let mirroredStoredBlob = false;

  if (kind === 'photo') {
    const res = await importPhotoFiles({
      files: [fileObj],
      folderNames: ['WAQAS SHARE'],
      origin: 'waqas-share',
    }).catch(() => null);
    const addedPhoto = res?.added?.[0];
    if (addedPhoto) {
      mirroredLibrary = 'photo';
      mirroredItemId = addedPhoto.id;
      mirroredStoredBlob = Boolean(addedPhoto.hasStoredBlob);
    }
  } else if (kind === 'video') {
    const savedVideo = await saveDownloadedOrRemoteVideoToLibrary({
      fileName: params.fileName,
      blob: fileObj,
      folderName: 'WAQAS SHARE',
      origin: 'waqas-share',
    }).catch(() => null);
    if (savedVideo) {
      mirroredLibrary = 'video';
      mirroredItemId = savedVideo.id;
      mirroredStoredBlob = Boolean(savedVideo.hasStoredBlob);
    }
  } else if (kind === 'audio') {
    const res = await importAudioFiles({
      files: [fileObj],
      folderNames: ['WAQAS SHARE'],
      origin: 'waqas-share',
    }).catch(() => null);
    const addedAudio = res?.added?.[0];
    if (addedAudio) {
      mirroredLibrary = 'audio';
      mirroredItemId = addedAudio.id;
      mirroredStoredBlob = Boolean(addedAudio.hasStoredBlob);
    }
  }

  // Store blob in waqas-share-db only if not already stored in the mirrored gallery library (avoids 2x storage use)
  let hasStoredBlob = false;
  if (!mirroredStoredBlob && params.blob.size > 0 && params.blob.size <= 150 * 1024 * 1024) {
    hasStoredBlob = await saveShareBlob(itemId, params.blob)
      .then(() => true)
      .catch(() => false);
  }

  // Write to Android Downloads/WAQAS SHARE/<Category>/ when running inside APK bridge
  let nativeSavedUri: string | null = null;
  if (isNativeAndroidBridgeAvailable()) {
    const categoryFolder =
      kind === 'photo'
        ? 'Photos'
        : kind === 'video'
          ? 'Videos'
          : kind === 'audio'
            ? 'Audio'
            : kind === 'apk' || kind === 'app' || kind === 'game'
              ? 'Apps'
              : 'Documents';
    nativeSavedUri = await saveReceivedBlobToNativeAndroidDownloads({
      fileName: params.fileName,
      categoryFolder,
      mimeType,
      blob: params.blob,
    }).catch(() => null);
  }

  const shareItem: ShareDiscoveredItem = {
    id: itemId,
    fingerprint,
    kind,
    subcategory,
    name: params.fileName.replace(/\.[^.]+$/, '') || params.fileName,
    fileName: params.fileName,
    folderName: 'WAQAS SHARE',
    folderPath: 'WAQAS SHARE/Received',
    sizeBytes: params.blob.size,
    modifiedAtMs: now,
    addedAtMs: now,
    receivedAtMs: now,
    extension: ext,
    mimeType,
    canShareBinary: true,
    hasStoredBlob,
    mirroredLibrary,
    mirroredItemId,
    sourceOrigin: 'waqas-share-received',
    sha256: params.sha256,
    senderName: params.senderName,
    transferId: params.transferId,
    androidUri: nativeSavedUri || undefined,
  };

  await saveShareItem(shareItem);

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('waqas-share-received', { detail: shareItem }));
  }

  return {
    duplicate: false,
    item: shareItem,
    nativeSavedUri,
  };
}
