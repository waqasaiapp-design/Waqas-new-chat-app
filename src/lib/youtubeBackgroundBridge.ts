export interface NativeAndroidMediaPlaybackBridge {
  isNativeBackgroundSupported?: () => boolean;
  isPictureInPictureSupported?: () => boolean;
  startBackgroundPlay?: (
    title: string,
    channel: string,
    isPlaying: boolean,
    positionSec: number,
    durationSec: number
  ) => void;
  updateMetadata?: (
    title: string,
    channel: string,
    isPlaying: boolean,
    positionSec: number,
    durationSec: number
  ) => void;
  stopBackgroundPlay?: () => void;
  enterPictureInPicture?: () => boolean;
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
    bridge.startBackgroundPlay(
      payload.title,
      payload.channel,
      payload.isPlaying,
      payload.positionSec,
      payload.durationSec
    );
    return true;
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
}): void {
  const bridge = getNativeMediaBridge();
  if (!bridge?.updateMetadata) return;
  try {
    bridge.updateMetadata(
      payload.title,
      payload.channel,
      payload.isPlaying,
      payload.positionSec,
      payload.durationSec
    );
  } catch {
    // Ignore WebView bridge error
  }
}

export function notifyNativeBackgroundStop(): void {
  const bridge = getNativeMediaBridge();
  if (!bridge?.stopBackgroundPlay) return;
  try {
    bridge.stopBackgroundPlay();
  } catch {
    // Ignore WebView bridge error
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
