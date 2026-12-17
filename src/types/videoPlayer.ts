export type VideoSourceOrigin =
  | 'local-file'
  | 'folder-handle'
  | 'waqas-share'
  | 'chat-download'
  | 'converted'
  | 'android-mediastore';

export type VideoContainerFormat =
  | 'mp4'
  | 'mkv'
  | 'avi'
  | 'mov'
  | 'webm'
  | '3gp'
  | 'm4v'
  | 'ts'
  | 'ogv'
  | 'flv'
  | 'wmv'
  | 'unknown';

export type VideoQualityTier =
  | 'SD'
  | 'HD 720p'
  | 'Full HD 1080p'
  | '2K'
  | '4K'
  | '8K+'
  | 'Unknown';

export type CodecSupportStatus =
  | 'supported'
  | 'probably-supported'
  | 'unlikely'
  | 'unsupported'
  | 'unknown';

export interface VideoFormatInspection {
  container: VideoContainerFormat;
  extension: string;
  mimeType: string;
  detectedVideoCodec: string;
  detectedAudioCodec: string;
  canPlayType: '' | 'maybe' | 'probably';
  mseSupported: boolean;
  mediaCapabilitiesSupported: boolean | null;
  mediaCapabilitiesSmooth: boolean | null;
  mediaCapabilitiesPowerEfficient: boolean | null;
  status: CodecSupportStatus;
  reason: string;
}

export interface VideoLibraryItem {
  id: string;
  title: string;
  fileName: string;
  folderName: string;
  origin: VideoSourceOrigin;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  qualityLabel: VideoQualityTier;
  mimeType: string;
  extension: string;
  container: VideoContainerFormat;
  detectedVideoCodec: string;
  detectedAudioCodec: string;
  compatibilityStatus: CodecSupportStatus;
  compatibilityReason: string;
  thumbnailDataUrl: string;
  addedAtMs: number;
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
  fileModifiedAtMs?: number;
  androidMediaId?: string;
}

export interface VideoPlaylist {
  id: string;
  name: string;
  videoIds: string[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface VideoHistoryEntry {
  id: string;
  videoId: string;
  title: string;
  fileName: string;
  playedAtMs: number;
  positionSec: number;
  durationSec: number;
  qualityLabel: VideoQualityTier;
  thumbnailDataUrl?: string;
}

export type VideoFitMode = 'fit' | 'crop' | 'stretch';
export type VideoOrientationPref = 'auto' | 'landscape' | 'portrait';
export type AudioChannelMode = 'original' | 'stereo' | 'mono';

export interface VideoSubtitleSettings {
  enabled: boolean;
  fontSizePx: number;
  color: string;
  backgroundOpacity: number;
  bottomOffsetPct: number;
  syncOffsetMs: number;
}

export interface VideoAudioSettings {
  delayMs: number;
  channelMode: AudioChannelMode;
}

export interface VideoPlayerSettings {
  defaultSpeed: number;
  defaultOrientation: VideoOrientationPref;
  defaultFitMode: VideoFitMode;
  gesturesEnabled: boolean;
  brightnessGestureEnabled: boolean;
  volumeGestureEnabled: boolean;
  continueWatchingEnabled: boolean;
  subtitleSettings: VideoSubtitleSettings;
  audioSettings: VideoAudioSettings;
}

export interface SubtitleCue {
  id: string;
  startSec: number;
  endSec: number;
  text: string;
}

export interface SubtitleTrackItem {
  id: string;
  label: string;
  language: string;
  format: 'srt' | 'vtt' | 'embedded' | 'unsupported';
  source: 'external' | 'embedded';
  cues: SubtitleCue[];
  trackIndex?: number;
  errorReason?: string;
}

export interface DetectedAudioTrackInfo {
  id: string;
  label: string;
  language: string;
  kind: string;
  enabled: boolean;
}

export type VideoPlayerSectionTab =
  | 'all'
  | 'folders'
  | 'added'
  | 'recent'
  | 'continue'
  | 'favorites'
  | 'playlists'
  | 'downloads'
  | 'received'
  | 'history'
  | 'settings';

export type VideoSortField = 'name' | 'date' | 'size' | 'duration';
export type VideoSortOrder = 'asc' | 'desc';
