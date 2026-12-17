export type AudioSourceOrigin =
  | 'local-file'
  | 'folder-handle'
  | 'waqas-share'
  | 'chat-download'
  | 'android-mediastore';

export type AudioRepeatMode = 'off' | 'all' | 'one';

export type AudioPlayerSectionTab =
  | 'all'
  | 'recent'
  | 'favorites'
  | 'playlists'
  | 'folders'
  | 'albums'
  | 'artists';

export type AudioSortField = 'name' | 'date' | 'size' | 'duration';
export type AudioSortOrder = 'asc' | 'desc';

export interface AudioLibraryItem {
  id: string;
  title: string;
  fileName: string;
  artist: string;
  album: string;
  folderName: string;
  origin: AudioSourceOrigin;
  sizeBytes: number;
  durationSec: number;
  mimeType: string;
  extension: string;
  artworkDataUrl: string;
  addedAtMs: number;
  fileModifiedAtMs?: number;
  lastPlayedAtMs: number | null;
  lastPositionSec: number;
  playCount: number;
  isFavorite: boolean;
  hasStoredBlob?: boolean;
  hasStoredHandle?: boolean;
  remoteUrl?: string;
  sourceConvId?: string;
  nearbyMessageId?: string;
  rootFolderId?: string;
  androidMediaId?: string;
}

export interface AudioPlaylist {
  id: string;
  name: string;
  trackIds: string[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AudioHistoryEntry {
  id: string;
  trackId: string;
  title: string;
  artist: string;
  fileName: string;
  playedAtMs: number;
  positionSec: number;
  durationSec: number;
  artworkDataUrl?: string;
}

export interface AudioPlayerSettings {
  defaultSpeed: number;
  defaultVolume: number;
  repeatMode: AudioRepeatMode;
  shuffleEnabled: boolean;
  resumeLastPosition: boolean;
}
