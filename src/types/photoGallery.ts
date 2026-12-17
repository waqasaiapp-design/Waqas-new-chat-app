export type PhotoSourceOrigin =
  | 'local-file'
  | 'folder-handle'
  | 'waqas-share'
  | 'chat-download'
  | 'android-mediastore';

export interface PhotoLibraryItem {
  id: string;
  title: string;
  fileName: string;
  folderName: string;
  origin: PhotoSourceOrigin;
  sizeBytes: number;
  width: number;
  height: number;
  mimeType: string;
  extension: string;
  thumbnailDataUrl: string;
  takenAtMs: number;
  addedAtMs: number;
  isFavorite: boolean;
  hasStoredBlob?: boolean;
  hasStoredHandle?: boolean;
  remoteUrl?: string;
  sourceConvId?: string;
  nearbyMessageId?: string;
  rootFolderId?: string;
  androidMediaId?: string;
}

export type PhotoGalleryFilterTab = 'all' | 'recent' | 'favorites' | 'folders' | 'received';
export type PhotoSortField = 'date' | 'name' | 'size';
export type PhotoSortOrder = 'asc' | 'desc';

export interface GrantedMediaRootRecord {
  id: string;
  name: string;
  grantedAtMs: number;
  lastScannedAtMs: number;
  videoCount: number;
  photoCount: number;
  audioCount?: number;
}

export type MediaPermissionState =
  | 'granted'
  | 'needs-reprompt'
  | 'not-granted'
  | 'unsupported';
