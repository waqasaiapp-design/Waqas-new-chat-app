export interface NativeServiceStateSnapshot {
  active: boolean;
  playing: boolean;
  title: string;
  channel: string;
  positionMs: number;
  durationMs: number;
}

export interface NativeAndroidMediaPlaybackBridge {
  isNativeBackgroundSupported?: () => boolean;
  isBackgroundSessionActive?: () => boolean;
  isPlaybackPlaying?: () => boolean;
  getServiceStateJson?: () => string;
  isPictureInPictureSupported?: () => boolean;
  isBatteryOptimizationIgnored?: () => boolean;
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
  enterPictureInPicture?: () => boolean;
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

export function getNativeServiceState(): NativeServiceStateSnapshot | null {
  const bridge = getNativeMediaBridge();
  if (!bridge) return null;
  try {
    if (typeof bridge.getServiceStateJson === 'function') {
      const raw = bridge.getServiceStateJson();
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<NativeServiceStateSnapshot>;
        return {
          active: Boolean(parsed.active),
          playing: Boolean(parsed.playing),
          title: typeof parsed.title === 'string' ? parsed.title : 'WAQAS CHAT',
          channel: typeof parsed.channel === 'string' ? parsed.channel : 'YouTube Playback Video',
          positionMs: typeof parsed.positionMs === 'number' && Number.isFinite(parsed.positionMs) ? Math.max(0, parsed.positionMs) : 0,
          durationMs: typeof parsed.durationMs === 'number' && Number.isFinite(parsed.durationMs) ? Math.max(0, parsed.durationMs) : 0,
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

export function requestNativeAndroidPip(): boolean {
  const bridge = getNativeMediaBridge();
  if (!bridge?.enterPictureInPicture) return false;
  try {
    return Boolean(bridge.enterPictureInPicture());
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
