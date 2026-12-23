export type NativePlaybackMode = 'youtube-iframe' | 'direct-audio';

export interface NativeServiceStateSnapshot {
  active: boolean;
  playing: boolean;
  buffering?: boolean;
  mode?: NativePlaybackMode;
  exoPlayerActive?: boolean;
  title: string;
  channel: string;
  positionMs: number;
  durationMs: number;
  error?: string;
}

export interface NativeAndroidMediaPlaybackBridge {
  isNativeBackgroundSupported?: () => boolean;
  isDirectAudioBackgroundSupported?: () => boolean;
  isBackgroundSessionActive?: () => boolean;
  isPlaybackPlaying?: () => boolean;
  getServiceStateJson?: () => string;
  isPictureInPictureSupported?: () => boolean;
  isBatteryOptimizationIgnored?: () => boolean;
  hasNotificationPermission?: () => boolean;
  startBackgroundPlay?: (
    title: string,
    channel: string,
    isPlaying: boolean,
    positionSec: number,
    durationSec: number
  ) => boolean | void;
  updateMetadata?: (
    title: string,
    channel: string,
    isPlaying: boolean,
    positionSec: number,
    durationSec: number
  ) => boolean | void;
  stopBackgroundPlay?: () => boolean | void;
  startDirectAudio?: (
    uri: string,
    title: string,
    artist: string,
    positionSec: number,
    durationSec: number
  ) => boolean | void;
  startDirectAudioWithArtwork?: (
    uri: string,
    title: string,
    artist: string,
    artworkUrl: string,
    positionSec: number,
    durationSec: number
  ) => boolean | void;
  pauseDirectAudio?: () => boolean | void;
  resumeDirectAudio?: () => boolean | void;
  seekDirectAudio?: (positionSec: number) => boolean | void;
  stopDirectAudio?: () => boolean | void;
  enterPictureInPicture?: () => boolean;
  enterPictureInPictureWithAspect?: (aspectW: number, aspectH: number) => boolean;
  setEmbeddedVideoPipState?: (active: boolean, aspectW: number, aspectH: number) => boolean;
  requestBatteryOptimizationExemption?: () => boolean;
}

export interface DocumentPipWindow {
  document: Document;
  addEventListener: (type: string, listener: () => void) => void;
  close: () => void;
  closed: boolean;
}

export interface DocumentPictureInPictureApi {
  window: DocumentPipWindow | null;
  requestWindow: (options?: { width?: number; height?: number }) => Promise<DocumentPipWindow>;
}

declare global {
  interface Window {
    WaqasAndroidMediaPlaybackBridge?: NativeAndroidMediaPlaybackBridge;
    documentPictureInPicture?: DocumentPictureInPictureApi;
  }
}

export type BackgroundPlaybackRuntime = 'native-android' | 'web-pwa';

const BLOCKED_YOUTUBE_HOSTS = [
  'youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'googlevideo.com',
  'ytimg.com',
];

/**
 * Policy guard: native Media3 ExoPlayer background audio only accepts legally permitted
 * direct audio sources (Android content:// URIs or non-YouTube https:// audio URLs).
 */
export function isPermittedDirectAudioUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'content:') return true;
    if (protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (BLOCKED_YOUTUBE_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`))) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function getNativeMediaBridge(): NativeAndroidMediaPlaybackBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.WaqasAndroidMediaPlaybackBridge;
  return bridge && typeof bridge === 'object' ? bridge : null;
}

export function detectBackgroundPlaybackRuntime(): BackgroundPlaybackRuntime {
  const bridge = getNativeMediaBridge();
  try {
    if (bridge?.isNativeBackgroundSupported?.()) {
      return 'native-android';
    }
  } catch {
    // Ignore malformed WebView bridge
  }
  return 'web-pwa';
}

export function isDirectAudioBackgroundSupported(): boolean {
  const bridge = getNativeMediaBridge();
  try {
    return Boolean(bridge?.isDirectAudioBackgroundSupported?.());
  } catch {
    return false;
  }
}

export function getNativeServiceState(): NativeServiceStateSnapshot | null {
  const bridge = getNativeMediaBridge();
  if (!bridge) return null;
  try {
    if (typeof bridge.getServiceStateJson === 'function') {
      const raw = bridge.getServiceStateJson();
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<NativeServiceStateSnapshot>;
        const mode: NativePlaybackMode | undefined =
          parsed.mode === 'direct-audio' || parsed.mode === 'youtube-iframe'
            ? parsed.mode
            : undefined;
        return {
          active: Boolean(parsed.active),
          playing: Boolean(parsed.playing),
          buffering: Boolean(parsed.buffering),
          mode,
          exoPlayerActive: Boolean(parsed.exoPlayerActive),
          title: typeof parsed.title === 'string' ? parsed.title : 'WAQAS CHAT',
          channel: typeof parsed.channel === 'string' ? parsed.channel : 'YouTube Playback Video',
          positionMs: typeof parsed.positionMs === 'number' && Number.isFinite(parsed.positionMs) ? Math.max(0, parsed.positionMs) : 0,
          durationMs: typeof parsed.durationMs === 'number' && Number.isFinite(parsed.durationMs) ? Math.max(0, parsed.durationMs) : 0,
          error: typeof parsed.error === 'string' && parsed.error ? parsed.error : undefined,
        };
      }
    }
    if (typeof bridge.isBackgroundSessionActive === 'function') {
      return {
        active: Boolean(bridge.isBackgroundSessionActive()),
        playing: Boolean(bridge.isPlaybackPlaying?.()),
        title: 'WAQAS CHAT',
        channel: 'YouTube Playback Video',
        positionMs: 0,
        durationMs: 0,
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function isPictureInPictureSupportedOnDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = getNativeMediaBridge();
  try {
    if (bridge?.isPictureInPictureSupported?.()) {
      return true;
    }
  } catch {
    // Ignore
  }
  return typeof window.documentPictureInPicture?.requestWindow === 'function';
}

export function isNativeBatteryOptimizationIgnored(): boolean | null {
  const bridge = getNativeMediaBridge();
  if (!bridge?.isBatteryOptimizationIgnored) return null;
  try {
    return Boolean(bridge.isBatteryOptimizationIgnored());
  } catch {
    return null;
  }
}

export function isNativeNotificationPermissionGranted(): boolean | null {
  const bridge = getNativeMediaBridge();
  if (!bridge?.hasNotificationPermission) return null;
  try {
    return Boolean(bridge.hasNotificationPermission());
  } catch {
    return null;
  }
}

export function notifyNativeBackgroundStart(payload: {
  title: string;
  channel: string;
  isPlaying: boolean;
  positionSec: number;
  durationSec: number;
}): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.startBackgroundPlay) return false;
  try {
    const result = bridge.startBackgroundPlay(
      payload.title,
      payload.channel,
      payload.isPlaying,
      Math.max(0, payload.positionSec),
      Math.max(0, payload.durationSec)
    );
    return result !== false;
  } catch {
    return false;
  }
}

export function notifyNativeBackgroundUpdate(payload: {
  title: string;
  channel: string;
  isPlaying: boolean;
  positionSec: number;
  durationSec: number;
}): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.updateMetadata) return false;
  try {
    const result = bridge.updateMetadata(
      payload.title,
      payload.channel,
      payload.isPlaying,
      Math.max(0, payload.positionSec),
      Math.max(0, payload.durationSec)
    );
    return result !== false;
  } catch {
    return false;
  }
}

export function notifyNativeBackgroundStop(): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.stopBackgroundPlay) return false;
  try {
    const result = bridge.stopBackgroundPlay();
    return result !== false;
  } catch {
    return false;
  }
}

export function startNativeDirectAudio(payload: {
  uri: string;
  title: string;
  artist: string;
  artworkUrl?: string;
  positionSec?: number;
  durationSec?: number;
}): boolean {
  if (!isPermittedDirectAudioUrl(payload.uri)) return false;
  const bridge = getNativeMediaBridge();
  if (!bridge) return false;
  try {
    const posSec = Math.max(0, payload.positionSec ?? 0);
    const durSec = Math.max(0, payload.durationSec ?? 0);
    if (typeof bridge.startDirectAudioWithArtwork === 'function') {
      const result = bridge.startDirectAudioWithArtwork(
        payload.uri,
        payload.title,
        payload.artist,
        payload.artworkUrl ?? '',
        posSec,
        durSec
      );
      return result !== false;
    }
    if (!bridge.startDirectAudio) return false;
    const result = bridge.startDirectAudio(
      payload.uri,
      payload.title,
      payload.artist,
      posSec,
      durSec
    );
    return result !== false;
  } catch {
    return false;
  }
}

export function pauseNativeDirectAudio(): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.pauseDirectAudio) return false;
  try {
    return bridge.pauseDirectAudio() !== false;
  } catch {
    return false;
  }
}

export function resumeNativeDirectAudio(): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.resumeDirectAudio) return false;
  try {
    return bridge.resumeDirectAudio() !== false;
  } catch {
    return false;
  }
}

export function seekNativeDirectAudio(positionSec: number): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.seekDirectAudio) return false;
  try {
    return bridge.seekDirectAudio(Math.max(0, positionSec)) !== false;
  } catch {
    return false;
  }
}

export function stopNativeDirectAudio(): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.stopDirectAudio) return notifyNativeBackgroundStop();
  try {
    return bridge.stopDirectAudio() !== false;
  } catch {
    return false;
  }
}

export function requestNativeAndroidPip(aspectW = 16, aspectH = 9): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge) return false;
  try {
    if (typeof bridge.enterPictureInPictureWithAspect === 'function') {
      return Boolean(bridge.enterPictureInPictureWithAspect(aspectW, aspectH));
    }
    if (!bridge.enterPictureInPicture) return false;
    return Boolean(bridge.enterPictureInPicture());
  } catch {
    return false;
  }
}

export function setNativeEmbeddedVideoPipState(
  active: boolean,
  aspectW = 16,
  aspectH = 9
): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.setEmbeddedVideoPipState) return false;
  try {
    return Boolean(bridge.setEmbeddedVideoPipState(active, aspectW, aspectH));
  } catch {
    return false;
  }
}

export function requestNativeBatteryOptimizationExemption(): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.requestBatteryOptimizationExemption) return false;
  try {
    return Boolean(bridge.requestBatteryOptimizationExemption());
  } catch {
    return false;
  }
}
