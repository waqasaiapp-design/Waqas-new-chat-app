export type ShareTopTab =
  | 'all'
  | 'photos'
  | 'videos'
  | 'audio'
  | 'apps'
  | 'documents'
  | 'apk'
  | 'downloads'
  | 'folders'
  | 'received'
  | 'history';

export type ShareItemKind =
  | 'photo'
  | 'video'
  | 'audio'
  | 'app'
  | 'game'
  | 'apk'
  | 'document'
  | 'archive'
  | 'other';

export type ShareSubcategory =
  // Photos
  | 'camera-photos'
  | 'screenshots'
  | 'downloads-photos'
  | 'whatsapp-images'
  | 'other-photos'
  // Videos
  | 'camera-videos'
  | 'downloaded-videos'
  | 'whatsapp-videos'
  | 'screen-recordings'
  | 'other-videos'
  // Audio
  | 'music'
  | 'voice-recordings'
  | 'voice-messages'
  | 'downloads-audio'
  | 'other-audio'
  // Apps & Games
  | 'installed-apps'
  | 'installed-games'
  | 'apk-installers'
  | 'downloaded-apks'
  // Documents & Other
  | 'pdf'
  | 'word'
  | 'excel'
  | 'powerpoint'
  | 'archives'
  | 'text'
  | 'other-files';

export type ShareSourceOrigin =
  | 'android-mediastore'
  | 'android-saf'
  | 'android-package'
  | 'folder-handle'
  | 'waqas-share-received'
  | 'local-file';

export type ShareTransferMode = 'offline' | 'online';

export interface ShareDiscoveredItem {
  id: string;
  /** Stable fingerprint used to deduplicate and detect renames/moves */
  fingerprint: string;
  kind: ShareItemKind;
  subcategory: ShareSubcategory;
  name: string;
  fileName: string;
  folderName: string;
  folderPath: string;
  sizeBytes: number;
  modifiedAtMs: number;
  addedAtMs: number;
  extension: string;
  mimeType: string;
  thumbnailDataUrl?: string;
  iconDataUrl?: string;
  /** Rich media metadata for Video / Photo / Audio browsers */
  durationSec?: number;
  width?: number;
  height?: number;
  artist?: string;
  album?: string;
  /** Installed Android App/Game metadata */
  packageName?: string;
  versionName?: string;
  versionCode?: number;
  isSystemApp?: boolean;
  isGame?: boolean;
  isSplitApk?: boolean;
  /** False when OS restricts reading raw binary (e.g. protected split APK or browser metadata-only entry) */
  canShareBinary: boolean;
  shareRestrictionReason?: string;
  /** Native Android references */
  androidMediaId?: string;
  androidUri?: string;
  androidFilePath?: string;
  /** Chromium FileSystemFileHandle or local IndexedDB blob flags */
  hasStoredHandle?: boolean;
  hasStoredBlob?: boolean;
  rootFolderId?: string;
  /** Pointer when mirrored from Photo Gallery / Video Player / Audio Player IndexedDB */
  mirroredLibrary?: 'photo' | 'video' | 'audio';
  mirroredItemId?: string;
  sourceOrigin: ShareSourceOrigin;
  sha256?: string;
  /** Populated when received via WAQAS SHARE */
  receivedAtMs?: number;
  senderName?: string;
  transferId?: string;
  remoteUrl?: string;
}

export interface ShareStorageEstimate {
  availableBytes: number | null;
  totalBytes: number | null;
  source: 'android-statfs' | 'browser-quota' | 'unavailable';
}

export interface ShareRootRecord {
  id: string;
  name: string;
  grantedAtMs: number;
  lastScannedAtMs: number;
  totalItems: number;
  totalBytes: number;
}

export interface SharePlatformCapabilities {
  runtime: 'android-apk' | 'browser-chromium' | 'browser-standard';
  platformLabel: string;
  supportsAutoMediaStore: boolean;
  supportsPackageManager: boolean;
  supportsDirectoryPicker: boolean;
  supportsCameraQr: boolean;
  supportsOfflineWebRtc: boolean;
  limitationNotice: string;
}

export interface ShareScanProgress {
  phase:
    | 'idle'
    | 'starting'
    | 'android-media'
    | 'android-docs'
    | 'android-apps'
    | 'folders'
    | 'indexing'
    | 'done';
  scannedCount: number;
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  currentFolder?: string;
  message: string;
}

export interface ShareScanSummary {
  totalItems: number;
  totalBytes: number;
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  scannedRoots: number;
  usedNativeAndroid: boolean;
}

export type ShareSortField = 'date' | 'name' | 'size' | 'type';
export type ShareSortOrder = 'asc' | 'desc';

export interface ShareManifestFile {
  fileIndex: number;
  itemId: string;
  fileName: string;
  kind: ShareItemKind;
  subcategory: ShareSubcategory;
  folderName: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  packageName?: string;
}

export interface ShareTransferFileProgress {
  fileIndex: number;
  itemId: string;
  fileName: string;
  kind: ShareItemKind;
  sizeBytes: number;
  bytesTransferred: number;
  status: 'queued' | 'transferring' | 'completed' | 'failed' | 'paused' | 'skipped-duplicate' | 'cancelled';
  errorReason?: string;
  sha256Verified?: boolean;
}

export interface ShareTransferSessionState {
  sessionId: string;
  direction: 'send' | 'receive';
  mode: ShareTransferMode;
  pairingCode: string;
  qrPayload: string;
  peerName: string;
  status:
    | 'creating'
    | 'waiting-peer'
    | 'awaiting-approval'
    | 'transferring'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'rejected';
  startedAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  totalBytes: number;
  transferredBytes: number;
  speedBytesPerSec: number;
  etaSec: number;
  files: ShareTransferFileProgress[];
  errorMessage?: string;
}

export interface ShareTransferHistoryRecord {
  id: string;
  direction: 'send' | 'receive';
  mode: ShareTransferMode;
  peerName: string;
  startedAtMs: number;
  completedAtMs: number;
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  totalBytes: number;
  transferredBytes: number;
  status: 'completed' | 'partial' | 'failed' | 'cancelled' | 'rejected';
  fileNamesPreview: string[];
}

export interface IncomingShareOfferPreview {
  mode: ShareTransferMode;
  sessionId: string;
  pairingCode: string;
  senderName: string;
  senderDevice: string;
  totalFiles: number;
  totalBytes: number;
  expiresAtMs: number;
  files: ShareManifestFile[];
  /** Internal connection context */
  offerSdp?: RTCSessionDescriptionInit;
  inviteId?: string;
  hostHint?: string;
  hostPeerId?: string;
}
