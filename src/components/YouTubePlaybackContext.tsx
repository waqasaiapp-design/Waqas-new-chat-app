import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Maximize2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Square,
  WifiOff,
  X,
} from 'lucide-react';
import type { Language, MainTab } from '../types/chat';
import {
  buildYouTubeThumbnail,
  formatVideoDuration,
  loadYouTubeLibrary,
  saveYouTubeLibrary,
  upsertHistoryItem,
  YouTubeLibraryState,
  YouTubePlaylist,
  YouTubeVideoItem,
} from '../lib/youtubeUtils';
import {
  BackgroundPlaybackRuntime,
  detectBackgroundPlaybackRuntime,
  DocumentPipWindow,
  getNativeServiceState,
  isNativeBatteryOptimizationIgnored,
  isNativeNotificationPermissionGranted,
  isPictureInPictureSupportedOnDevice,
  NativeServiceStateSnapshot,
  notifyNativeBackgroundStart,
  notifyNativeBackgroundStop,
  notifyNativeBackgroundUpdate,
  requestNativeAndroidPip,
  requestNativeBatteryOptimizationExemption,
} from '../lib/youtubeBackgroundBridge';

// Official YouTube IFrame API minimal types
interface YTPlayerInstance {
  loadVideoById(options: { videoId: string; startSeconds?: number }): void;
  cueVideoById(options: { videoId: string; startSeconds?: number }): void;
  playVideo(): void;
  pauseVideo(): void;
  stopVideo(): void;
  seekTo(seconds: number, allowSeekAhead?: boolean): void;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  getVideoData(): { video_id?: string; title?: string; author?: string };
  destroy(): void;
}

interface YTNamespace {
  Player: new (
    el: HTMLElement | string,
    options: {
      width?: string | number;
      height?: string | number;
      videoId?: string;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (event: { target: YTPlayerInstance }) => void;
        onStateChange?: (event: { data: number; target: YTPlayerInstance }) => void;
        onError?: (event: { data: number }) => void;
      };
    }
  ) => YTPlayerInstance;
  PlayerState: {
    UNSTARTED: number;
    ENDED: number;
    PLAYING: number;
    PAUSED: number;
    BUFFERING: number;
    CUED: number;
  };
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<YTNamespace> | null = null;

function loadOfficialYouTubeIframeApi(): Promise<YTNamespace> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Browser environment required.'));
  }
  if (window.YT?.Player) {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise<YTNamespace>((resolve, reject) => {
    const existingScript = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    const prevCallback = window.onYouTubeIframeAPIReady;
    const timeoutId = window.setTimeout(() => {
      ytApiPromise = null;
      reject(new Error('YouTube IFrame Player API failed to load. Please check your internet connection.'));
    }, 15_000);

    window.onYouTubeIframeAPIReady = () => {
      window.clearTimeout(timeoutId);
      if (typeof prevCallback === 'function') prevCallback();
      if (window.YT?.Player) resolve(window.YT);
      else reject(new Error('YouTube Player API initialized unexpectedly.'));
    };

    if (!existingScript) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.async = true;
      tag.onerror = () => {
        window.clearTimeout(timeoutId);
        ytApiPromise = null;
        reject(new Error('Could not reach YouTube player script. Check your network connection.'));
      };
      document.head.appendChild(tag);
    }
  });

  return ytApiPromise;
}

function mapYtPlayerErrorCode(code: number, isUr: boolean): string {
  switch (code) {
    case 2:
      return isUr ? 'ویڈیو آئی ڈی درست نہیں ہے۔' : 'Invalid YouTube video ID.';
    case 5:
      return isUr ? 'یہ ویڈیو HTML5 پلیئر میں نہیں چلائی جا سکتی۔' : 'This video cannot be played in the embedded HTML5 player.';
    case 100:
      return isUr ? 'یہ ویڈیو حذف ہو چکی ہے یا پرائیویٹ ہے۔' : 'This video was removed or marked private on YouTube.';
    case 101:
    case 150:
      return isUr
        ? 'ویڈیو کے مالک نے ایمبیڈ پلے بیک بند کر رکھا ہے۔ اسے YouTube پر کھول کر دیکھیں۔'
        : 'The video owner has disabled embedded playback. You can open it directly on YouTube.';
    default:
      return isUr
        ? `YouTube پلیئر ایرر (کوڈ ${code})۔ دوبارہ کوشش کریں۔`
        : `YouTube player error (code ${code}). Please try again.`;
  }
}

export interface YouTubePlaybackContextValue {
  currentVideo: YouTubeVideoItem | null;
  queue: YouTubeVideoItem[];
  queueIndex: number;
  isPlaying: boolean;
  isBuffering: boolean;
  isReady: boolean;
  isMinimized: boolean;
  isOnline: boolean;
  backgroundPausedNotice: boolean;
  backgroundNoticeMessage: string | null;
  backgroundRuntime: BackgroundPlaybackRuntime;
  nativeServiceActive: boolean;
  nativeServiceState: NativeServiceStateSnapshot | null;
  batteryOptimizationIgnored: boolean | null;
  notificationPermissionGranted: boolean | null;
  backgroundModeActive: boolean;
  backgroundPlaybackStatus: 'playing' | 'paused' | 'stopped';
  isPipSupported: boolean;
  isPipActive: boolean;
  currentTimeSec: number;
  durationSec: number;
  playerError: string | null;
  library: YouTubeLibraryState;
  dockElement: HTMLDivElement | null;
  setDockElement: (el: HTMLDivElement | null) => void;
  playVideo: (video: YouTubeVideoItem, nextQueue?: YouTubeVideoItem[], startAtSec?: number) => void;
  pausePlayback: () => void;
  resumePlayback: () => void;
  stopPlayback: () => void;
  togglePlayPause: () => void;
  seekTo: (seconds: number) => void;
  playNext: () => void;
  playPrevious: () => void;
  enableBackgroundPlay: () => void;
  disableBackgroundMode: () => void;
  toggleBackgroundMode: () => void;
  stopBackgroundPlay: () => void;
  requestBatteryExemption: () => boolean;
  togglePictureInPicture: () => Promise<void>;
  minimize: () => void;
  expand: () => void;
  closePlayer: () => void;
  clearError: () => void;
  dismissBackgroundNotice: () => void;
  // Library actions
  isFavorite: (videoId: string) => boolean;
  toggleFavorite: (video: YouTubeVideoItem) => void;
  removeHistoryItem: (videoId: string) => void;
  clearHistory: () => void;
  createPlaylist: (name: string) => YouTubePlaylist | null;
  renamePlaylist: (playlistId: string, name: string) => void;
  deletePlaylist: (playlistId: string) => void;
  addToPlaylist: (playlistId: string, video: YouTubeVideoItem) => void;
  removeFromPlaylist: (playlistId: string, videoId: string) => void;
}

const YouTubePlaybackContext = createContext<YouTubePlaybackContextValue | null>(null);

export function useYouTubePlayback(): YouTubePlaybackContextValue {
  const ctx = useContext(YouTubePlaybackContext);
  if (!ctx) {
    throw new Error('useYouTubePlayback must be used inside YouTubePlaybackProvider.');
  }
  return ctx;
}

interface ProviderProps {
  uid: string;
  language: Language;
  activeTab: MainTab;
  onNavigateToYouTube: () => void;
  children: React.ReactNode;
}

export const YouTubePlaybackProvider: React.FC<ProviderProps> = ({
  uid,
  language,
  activeTab,
  onNavigateToYouTube,
  children,
}) => {
  const isUr = language === 'ur';

  const [library, setLibrary] = useState<YouTubeLibraryState>(() => loadYouTubeLibrary(uid));
  const [currentVideo, setCurrentVideo] = useState<YouTubeVideoItem | null>(null);
  const [queue, setQueue] = useState<YouTubeVideoItem[]>([]);
  const [queueIndex, setQueueIndex] = useState<number>(-1);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isReady, setIsReady] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [backgroundPausedNotice, setBackgroundPausedNotice] = useState(false);
  const [backgroundNoticeMessage, setBackgroundNoticeMessage] = useState<string | null>(null);
  const [backgroundRuntime] = useState<BackgroundPlaybackRuntime>(() =>
    detectBackgroundPlaybackRuntime()
  );
  const [nativeServiceState, setNativeServiceState] = useState<NativeServiceStateSnapshot | null>(() =>
    getNativeServiceState()
  );
  const [batteryOptimizationIgnored, setBatteryOptimizationIgnored] = useState<boolean | null>(() =>
    isNativeBatteryOptimizationIgnored()
  );
  const [notificationPermissionGranted, setNotificationPermissionGranted] = useState<boolean | null>(() =>
    isNativeNotificationPermissionGranted()
  );
  // Strict real state: backgroundModeActive is ONLY true when the real Android Foreground Service
  // is running in YouTube companion mode (never falsely active for direct-audio ExoPlayer tracks).
  const backgroundModeActive =
    backgroundRuntime === 'native-android'
      ? Boolean(nativeServiceState?.active && nativeServiceState?.mode !== 'direct-audio')
      : false;

  const [isPipSupported] = useState<boolean>(() => isPictureInPictureSupportedOnDevice());
  const [isPipActive, setIsPipActive] = useState(false);
  const pipWindowRef = useRef<DocumentPipWindow | null>(null);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [dockElement, setDockElement] = useState<HTMLDivElement | null>(null);
  const [dockRect, setDockRect] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
  } | null>(null);

  const playerMountRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<YTPlayerInstance | null>(null);
  const loadedVideoIdRef = useRef<string | null>(null);
  const currentVideoRef = useRef<YouTubeVideoItem | null>(null);
  const queueRef = useRef<YouTubeVideoItem[]>([]);
  const queueIndexRef = useRef<number>(-1);
  const pendingLoadRef = useRef<{ videoId: string; startAtSec: number } | null>(null);
  const wasPlayingBeforeHiddenRef = useRef(false);
  const wasPlayingBeforeOfflineRef = useRef(false);
  const backgroundModeRef = useRef(false);
  const lastSavedSecRef = useRef(0);
  const lastNativePushRef = useRef<{ atMs: number; videoId: string; isPlaying: boolean }>({
    atMs: 0,
    videoId: '',
    isPlaying: false,
  });
  const isUrRef = useRef(isUr);

  isUrRef.current = isUr;
  backgroundModeRef.current = backgroundModeActive;
  currentVideoRef.current = currentVideo;
  queueRef.current = queue;
  queueIndexRef.current = queueIndex;

  // Reload library if authenticated account changes
  useEffect(() => {
    setLibrary(loadYouTubeLibrary(uid));
  }, [uid]);

  // Persist library to per-user localStorage
  useEffect(() => {
    saveYouTubeLibrary(uid, library);
  }, [uid, library]);

  const persistCurrentTimestamp = useCallback(() => {
    const yt = playerRef.current;
    const active = currentVideoRef.current;
    if (!yt || !active || typeof yt.getCurrentTime !== 'function') return;
    const cur = Math.floor(yt.getCurrentTime() || 0);
    const dur = Math.floor(yt.getDuration?.() || 0);
    if (cur > 0) {
      lastSavedSecRef.current = cur;
      setLibrary((prev) =>
        upsertHistoryItem(
          prev,
          {
            ...active,
            durationSeconds: dur || active.durationSeconds,
            durationFormatted: dur > 0 ? formatVideoDuration(dur) : active.durationFormatted,
          },
          cur
        )
      );
    }
  }, []);

  // Track online/offline state for honest reconnection notice & playback recovery
  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      setPlayerError(null);
      if (wasPlayingBeforeOfflineRef.current && currentVideoRef.current) {
        wasPlayingBeforeOfflineRef.current = false;
        try {
          playerRef.current?.playVideo();
        } catch {
          // ignore
        }
      }
    };
    const onOffline = () => {
      setIsOnline(false);
      const st = playerRef.current?.getPlayerState?.();
      wasPlayingBeforeOfflineRef.current =
        st === window.YT?.PlayerState?.PLAYING || st === window.YT?.PlayerState?.BUFFERING;
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Track page visibility & pagehide to save exact position and honestly surface OS/YouTube pauses
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden) {
        persistCurrentTimestamp();
        const state = playerRef.current?.getPlayerState?.();
        wasPlayingBeforeHiddenRef.current =
          state === window.YT?.PlayerState?.PLAYING || state === window.YT?.PlayerState?.BUFFERING;
        // Refresh native service state when returning or hiding; do NOT fake browser bypasses.
        if (backgroundRuntime === 'native-android') {
          setNativeServiceState(getNativeServiceState());
          setBatteryOptimizationIgnored(isNativeBatteryOptimizationIgnored());
          setNotificationPermissionGranted(isNativeNotificationPermissionGranted());
        }
      } else {
        if (backgroundRuntime === 'native-android') {
          setNativeServiceState(getNativeServiceState());
          setBatteryOptimizationIgnored(isNativeBatteryOptimizationIgnored());
          setNotificationPermissionGranted(isNativeNotificationPermissionGranted());
        }
        if (wasPlayingBeforeHiddenRef.current && currentVideoRef.current) {
          window.setTimeout(() => {
            const state = playerRef.current?.getPlayerState?.();
            if (state !== window.YT?.PlayerState?.PLAYING && state !== window.YT?.PlayerState?.BUFFERING) {
              setBackgroundPausedNotice(true);
            }
            wasPlayingBeforeHiddenRef.current = false;
          }, 650);
        }
      }
    };
    const onPageHide = () => {
      persistCurrentTimestamp();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [backgroundRuntime, persistCurrentTimestamp]);

  // Sync fixed persistent iframe host over the docked container inside YouTubePlaybackPage
  const isDocked = Boolean(currentVideo && activeTab === 'youtube' && !isMinimized);

  useEffect(() => {
    if (!isDocked || !dockElement) {
      setDockRect(null);
      return;
    }

    const updateRect = () => {
      const r = dockElement.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setDockRect({
          top: Math.round(r.top),
          left: Math.round(r.left),
          width: Math.round(r.width),
          height: Math.round(r.height),
        });
      }
    };

    updateRect();
    const ro = new ResizeObserver(updateRect);
    ro.observe(dockElement);
    window.addEventListener('resize', updateRect);
    window.addEventListener('scroll', updateRect, true);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateRect);
      window.removeEventListener('scroll', updateRect, true);
    };
  }, [isDocked, dockElement]);

  const syncMetadataFromPlayer = useCallback((yt: YTPlayerInstance) => {
    const data = yt.getVideoData?.();
    const dur = Math.floor(yt.getDuration?.() || 0);
    if (dur > 0) setDurationSec(dur);

    const active = currentVideoRef.current;
    if (!active) return;

    const updatedTitle =
      data?.title && data.title.trim() && active.title.startsWith('YouTube Video (')
        ? data.title.trim()
        : active.title;
    const updatedChannel =
      data?.author && data.author.trim() && active.channelTitle === 'YouTube'
        ? data.author.trim()
        : active.channelTitle;
    const updatedDuration = dur > 0 ? dur : active.durationSeconds;

    if (
      updatedTitle !== active.title ||
      updatedChannel !== active.channelTitle ||
      updatedDuration !== active.durationSeconds
    ) {
      const merged: YouTubeVideoItem = {
        ...active,
        title: updatedTitle,
        channelTitle: updatedChannel,
        durationSeconds: updatedDuration,
        durationFormatted: updatedDuration > 0 ? formatVideoDuration(updatedDuration) : active.durationFormatted,
        thumbnailUrl: active.thumbnailUrl || buildYouTubeThumbnail(active.videoId),
      };
      setCurrentVideo(merged);
      setLibrary((prev) => upsertHistoryItem(prev, merged, Math.floor(yt.getCurrentTime?.() || 0)));
    }
  }, []);

  const playAtIndex = useCallback((idx: number) => {
    const q = queueRef.current;
    if (idx < 0 || idx >= q.length) return;
    const nextVideo = q[idx];
    setQueueIndex(idx);
    setCurrentVideo(nextVideo);
    setPlayerError(null);
    setBackgroundPausedNotice(false);
    setCurrentTimeSec(0);
    setDurationSec(nextVideo.durationSeconds || 0);
    lastSavedSecRef.current = 0;
    setLibrary((prev) => upsertHistoryItem(prev, nextVideo, 0));

    if (playerRef.current) {
      loadedVideoIdRef.current = nextVideo.videoId;
      playerRef.current.loadVideoById({ videoId: nextVideo.videoId, startSeconds: 0 });
    } else {
      pendingLoadRef.current = { videoId: nextVideo.videoId, startAtSec: 0 };
    }
  }, []);

  const playNext = useCallback(() => {
    const q = queueRef.current;
    const idx = queueIndexRef.current;
    if (q.length === 0) return;
    if (idx + 1 < q.length) {
      playAtIndex(idx + 1);
    }
  }, [playAtIndex]);

  const playPrevious = useCallback(() => {
    const yt = playerRef.current;
    if (yt && (yt.getCurrentTime?.() || 0) > 5) {
      yt.seekTo(0, true);
      setCurrentTimeSec(0);
      return;
    }
    const idx = queueIndexRef.current;
    if (idx > 0) {
      playAtIndex(idx - 1);
    }
  }, [playAtIndex]);

  const ensurePlayerInitialized = useCallback(
    async (videoId: string, startAtSec: number) => {
      pendingLoadRef.current = { videoId, startAtSec };
      try {
        const YT = await loadOfficialYouTubeIframeApi();
        if (playerRef.current) {
          const pending = pendingLoadRef.current;
          pendingLoadRef.current = null;
          if (pending) {
            // Same-video no-reload guard: keep position and resume without destroying buffer
            if (loadedVideoIdRef.current === pending.videoId && pending.startAtSec <= 0) {
              playerRef.current.playVideo();
            } else {
              loadedVideoIdRef.current = pending.videoId;
              playerRef.current.loadVideoById({
                videoId: pending.videoId,
                startSeconds: pending.startAtSec > 0 ? pending.startAtSec : 0,
              });
            }
          }
          return;
        }
        if (!playerMountRef.current) return;

        const targetEl = document.createElement('div');
        targetEl.className = 'w-full h-full';
        playerMountRef.current.innerHTML = '';
        playerMountRef.current.appendChild(targetEl);

        const pending = pendingLoadRef.current || { videoId, startAtSec };
        pendingLoadRef.current = null;
        loadedVideoIdRef.current = pending.videoId;

        const player = new YT.Player(targetEl, {
          width: '100%',
          height: '100%',
          videoId: pending.videoId,
          playerVars: {
            autoplay: 1,
            playsinline: 1,
            rel: 0,
            modestbranding: 1,
            enablejsapi: 1,
            start: pending.startAtSec > 0 ? Math.floor(pending.startAtSec) : 0,
            origin: window.location.origin,
          },
          events: {
            onReady: (ev) => {
              setIsReady(true);
              syncMetadataFromPlayer(ev.target);
              if (pendingLoadRef.current) {
                const next = pendingLoadRef.current;
                pendingLoadRef.current = null;
                loadedVideoIdRef.current = next.videoId;
                ev.target.loadVideoById({
                  videoId: next.videoId,
                  startSeconds: next.startAtSec > 0 ? next.startAtSec : 0,
                });
              } else {
                ev.target.playVideo();
              }
            },
            onStateChange: (ev) => {
              const PS = YT.PlayerState;
              if (ev.data === PS.PLAYING) {
                setIsPlaying(true);
                setIsBuffering(false);
                setPlayerError(null);
                setBackgroundPausedNotice(false);
                syncMetadataFromPlayer(ev.target);
              } else if (ev.data === PS.BUFFERING) {
                setIsBuffering(true);
              } else if (ev.data === PS.PAUSED) {
                setIsPlaying(false);
                setIsBuffering(false);
                const cur = Math.floor(ev.target.getCurrentTime?.() || 0);
                if (currentVideoRef.current && cur > 0) {
                  setLibrary((prev) => upsertHistoryItem(prev, currentVideoRef.current!, cur));
                }
              } else if (ev.data === PS.ENDED) {
                setIsPlaying(false);
                setIsBuffering(false);
                const curQ = queueRef.current;
                const curIdx = queueIndexRef.current;
                if (curIdx >= 0 && curIdx + 1 < curQ.length) {
                  playAtIndex(curIdx + 1);
                }
              }
            },
            onError: (ev) => {
              setIsPlaying(false);
              setIsBuffering(false);
              setPlayerError(mapYtPlayerErrorCode(ev.data, isUrRef.current));
            },
          },
        });

        playerRef.current = player;
      } catch (err) {
        setIsPlaying(false);
        setIsBuffering(false);
        setPlayerError(
          err instanceof Error
            ? err.message
            : isUrRef.current
              ? 'YouTube پلیئر لوڈ نہیں ہو سکا۔'
              : 'Could not load YouTube player.'
        );
      }
    },
    [playAtIndex, syncMetadataFromPlayer]
  );

  // Poll playback progress & persist Watch History resume timestamp every 3 seconds
  useEffect(() => {
    if (!currentVideo) return;
    const id = window.setInterval(() => {
      const yt = playerRef.current;
      if (!yt || typeof yt.getCurrentTime !== 'function') return;
      const cur = Math.floor(yt.getCurrentTime() || 0);
      const dur = Math.floor(yt.getDuration?.() || 0);
      setCurrentTimeSec(cur);
      if (dur > 0) setDurationSec(dur);

      if (Math.abs(cur - lastSavedSecRef.current) >= 3 && cur > 0 && currentVideoRef.current) {
        lastSavedSecRef.current = cur;
        setLibrary((prev) =>
          upsertHistoryItem(
            prev,
            {
              ...currentVideoRef.current!,
              durationSeconds: dur || currentVideoRef.current!.durationSeconds,
              durationFormatted:
                dur > 0 ? formatVideoDuration(dur) : currentVideoRef.current!.durationFormatted,
            },
            cur
          )
        );
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [currentVideo]);

  // Official MediaSession API integration (lock-screen / Bluetooth / headset controls)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;

    if (!currentVideo) {
      ms.metadata = null;
      ms.playbackState = 'none';
      return;
    }

    try {
      ms.metadata = new MediaMetadata({
        title: currentVideo.title,
        artist: currentVideo.channelTitle,
        album: 'WAQAS CHAT · YouTube Playback Video',
        artwork: currentVideo.thumbnailUrl
          ? [
              { src: currentVideo.thumbnailUrl, sizes: '480x360', type: 'image/jpeg' },
              { src: buildYouTubeThumbnail(currentVideo.videoId), sizes: '480x360', type: 'image/jpeg' },
            ]
          : [],
      });
    } catch {
      // Some older WebViews restrict MediaMetadata constructor
    }

    ms.playbackState = isPlaying ? 'playing' : 'paused';

    const safeSetHandler = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Unsupported action on this browser/WebView
      }
    };

    safeSetHandler('play', () => playerRef.current?.playVideo());
    safeSetHandler('pause', () => playerRef.current?.pauseVideo());
    safeSetHandler('previoustrack', () => playPrevious());
    safeSetHandler('nexttrack', () => playNext());
    safeSetHandler('seekbackward', (details) => {
      const yt = playerRef.current;
      if (!yt) return;
      const offset = details.seekOffset || 10;
      yt.seekTo(Math.max(0, (yt.getCurrentTime?.() || 0) - offset), true);
    });
    safeSetHandler('seekforward', (details) => {
      const yt = playerRef.current;
      if (!yt) return;
      const offset = details.seekOffset || 10;
      const dur = yt.getDuration?.() || 0;
      const next = (yt.getCurrentTime?.() || 0) + offset;
      yt.seekTo(dur > 0 ? Math.min(dur, next) : next, true);
    });
    safeSetHandler('seekto', (details) => {
      const yt = playerRef.current;
      if (!yt || typeof details.seekTime !== 'number') return;
      yt.seekTo(Math.max(0, details.seekTime), true);
    });

    return () => {
      safeSetHandler('play', null);
      safeSetHandler('pause', null);
      safeSetHandler('previoustrack', null);
      safeSetHandler('nexttrack', null);
      safeSetHandler('seekbackward', null);
      safeSetHandler('seekforward', null);
      safeSetHandler('seekto', null);
    };
  }, [currentVideo, isPlaying, playNext, playPrevious]);

  // Update MediaSession position state smoothly
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (!currentVideo || durationSec <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: durationSec,
        playbackRate: 1,
        position: Math.min(currentTimeSec, durationSec),
      });
    } catch {
      // Ignore unsupported position state
    }
  }, [currentVideo, currentTimeSec, durationSec]);

  // Clean up player on full provider unmount (e.g., sign out)
  useEffect(() => {
    return () => {
      try {
        playerRef.current?.destroy();
      } catch {
        // ignore
      }
      playerRef.current = null;
    };
  }, []);

  const playVideo = useCallback(
    (video: YouTubeVideoItem, nextQueue?: YouTubeVideoItem[], startAtSec = 0) => {
      const resolvedQueue = nextQueue && nextQueue.length > 0 ? nextQueue : [video];
      const idx = resolvedQueue.findIndex((v) => v.videoId === video.videoId);
      setQueue(resolvedQueue);
      setQueueIndex(idx >= 0 ? idx : 0);
      setCurrentVideo(video);
      setIsMinimized(false);
      setPlayerError(null);
      setBackgroundPausedNotice(false);

      // Same-video no-reload guard: keep current timestamp & playback when re-opening active video
      if (playerRef.current && loadedVideoIdRef.current === video.videoId && startAtSec <= 0) {
        try {
          playerRef.current.playVideo();
        } catch {
          // ignore
        }
        return;
      }

      setCurrentTimeSec(startAtSec);
      setDurationSec(video.durationSeconds || 0);
      lastSavedSecRef.current = startAtSec;
      setLibrary((prev) => upsertHistoryItem(prev, video, startAtSec));

      void ensurePlayerInitialized(video.videoId, startAtSec);
    },
    [ensurePlayerInitialized]
  );

  const pausePlayback = useCallback(() => {
    try {
      playerRef.current?.pauseVideo();
    } catch {
      // ignore
    }
    setIsPlaying(false);
    persistCurrentTimestamp();
  }, [persistCurrentTimestamp]);

  const resumePlayback = useCallback(() => {
    setBackgroundPausedNotice(false);
    try {
      playerRef.current?.playVideo();
    } catch {
      // ignore
    }
  }, []);

  const togglePlayPause = useCallback(() => {
    if (!playerRef.current) return;
    if (isPlaying) pausePlayback();
    else resumePlayback();
  }, [isPlaying, pausePlayback, resumePlayback]);

  const seekTo = useCallback((seconds: number) => {
    const yt = playerRef.current;
    if (!yt) return;
    const safe = Math.max(0, seconds);
    yt.seekTo(safe, true);
    setCurrentTimeSec(Math.floor(safe));
  }, []);

  const minimize = useCallback(() => {
    setIsMinimized(true);
  }, []);

  const expand = useCallback(() => {
    setIsMinimized(false);
    onNavigateToYouTube();
  }, [onNavigateToYouTube]);

  const stopPlayback = useCallback(() => {
    persistCurrentTimestamp();
    setBackgroundPausedNotice(false);
    if (backgroundRuntime === 'native-android') {
      notifyNativeBackgroundStop();
      setNativeServiceState(getNativeServiceState());
    }
    try {
      playerRef.current?.stopVideo();
    } catch {
      // ignore
    }
    setIsPlaying(false);
    setIsBuffering(false);
    setCurrentTimeSec(0);
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      pipWindowRef.current.close();
      pipWindowRef.current = null;
      setIsPipActive(false);
    }
  }, [backgroundRuntime, persistCurrentTimestamp]);

  const stopBackgroundPlay = stopPlayback;

  const enableBackgroundPlay = useCallback(() => {
    const video = currentVideoRef.current;
    if (!video) return;
    setBackgroundPausedNotice(false);

    if (backgroundRuntime !== 'native-android') {
      setBackgroundNoticeMessage(
        isUrRef.current
          ? 'عام موبائل براؤزر اور PWA اسکرین بند ہونے یا ایپ تبدیل کرنے پر YouTube پلے بیک روک دیتے ہیں۔ WAQAS CHAT Android APK میں قانونی طور پر مجاز آڈیو (جیسے مقامی Audio Player / voice notes) Media3 ExoPlayer سروس سے بیک گراؤنڈ میں چلتی ہے، جبکہ آفیشل YouTube IFrame پلے بیک اب بھی YouTube کے اپنے قواعد (مثلاً YouTube Premium) کے تابع رہتا ہے۔'
          : 'Mobile browsers and PWAs pause YouTube when the screen locks or you switch apps. In the WAQAS CHAT Android APK, legally permitted direct audio uses the native Media3 ExoPlayer foreground service, while official YouTube IFrame playback remains subject to YouTube rules (such as YouTube Premium for guaranteed screen-off playback).'
      );
      return;
    }

    setBackgroundNoticeMessage(null);
    const started = notifyNativeBackgroundStart({
      title: video.title,
      channel: video.channelTitle,
      isPlaying,
      positionSec: currentTimeSec,
      durationSec,
    });
    const immediateSnap = getNativeServiceState();
    setNativeServiceState(immediateSnap);
    setBatteryOptimizationIgnored(isNativeBatteryOptimizationIgnored());
    const notifGranted = isNativeNotificationPermissionGranted();
    setNotificationPermissionGranted(notifGranted);

    if (!started && !immediateSnap?.active) {
      setBackgroundNoticeMessage(
        isUrRef.current
          ? 'Android بیک گراؤنڈ سروس شروع نہیں ہو سکی۔ براہِ کرم نوٹیفکیشن اور بیٹری پرمیشن چیک کریں۔'
          : 'Could not start the Android background playback service. Please check notification and battery permissions.'
      );
      return;
    }

    if (notifGranted === false) {
      setBackgroundNoticeMessage(
        isUrRef.current
          ? 'Android نوٹیفکیشن کی اجازت بند ہے۔ لاک اسکرین پلے بیک کنٹرولز دکھانے کے لیے Settings > Apps > WAQAS CHAT > Notifications کو آن کریں۔'
          : 'Android notification permission is denied. Enable notifications in Settings > Apps > WAQAS CHAT to see lock-screen playback controls.'
      );
    }

    // ContextCompat.startForegroundService() is asynchronous on Android; re-check snapshot shortly after.
    const syncLater = () => {
      const nextSnap = getNativeServiceState();
      if (nextSnap) setNativeServiceState(nextSnap);
    };
    window.setTimeout(syncLater, 350);
    window.setTimeout(() => {
      const finalSnap = getNativeServiceState();
      if (finalSnap) setNativeServiceState(finalSnap);
      if (!finalSnap?.active) {
        setBackgroundNoticeMessage(
          isUrRef.current
            ? 'Android Foreground Service شروع ہونے کی تصدیق نہیں ہو سکی۔ براہِ کرم بیٹری restriction اور نوٹیفکیشن پرمیشن چیک کریں۔'
            : 'Android Foreground Service did not report active yet. Please check battery restrictions and notification permissions.'
        );
      }
    }, 1050);

    if (!isPlaying) {
      try {
        playerRef.current?.playVideo();
      } catch {
        // ignore
      }
    }
  }, [backgroundRuntime, currentTimeSec, durationSec, isPlaying]);

  // Turn Background Playback OFF without stopping the video (stops native service/notification only)
  const disableBackgroundMode = useCallback(() => {
    setBackgroundNoticeMessage(null);
    if (backgroundRuntime === 'native-android') {
      notifyNativeBackgroundStop();
      setNativeServiceState(getNativeServiceState());
    }
  }, [backgroundRuntime]);

  const toggleBackgroundMode = useCallback(() => {
    if (backgroundModeRef.current) disableBackgroundMode();
    else enableBackgroundPlay();
  }, [disableBackgroundMode, enableBackgroundPlay]);

  const requestBatteryExemption = useCallback(() => {
    const requested = requestNativeBatteryOptimizationExemption();
    if (requested) {
      window.setTimeout(() => {
        setBatteryOptimizationIgnored(isNativeBatteryOptimizationIgnored());
      }, 800);
    }
    return requested;
  }, []);

  const togglePictureInPicture = useCallback(async () => {
    if (isPipActive) {
      if (pipWindowRef.current && !pipWindowRef.current.closed) {
        pipWindowRef.current.close();
      }
      pipWindowRef.current = null;
      setIsPipActive(false);
      return;
    }
    // 1. Prefer native Android PiP when inside WAQAS CHAT Android APK
    if (backgroundRuntime === 'native-android') {
      const entered = requestNativeAndroidPip();
      if (entered) {
        setIsPipActive(true);
        return;
      }
    }
    // 2. Fall back to Document Picture-in-Picture remote window on compatible Chromium browsers
    if (typeof window !== 'undefined' && typeof window.documentPictureInPicture?.requestWindow === 'function') {
      try {
        const pipWin = await window.documentPictureInPicture.requestWindow({ width: 340, height: 170 });
        pipWindowRef.current = pipWin;
        setIsPipActive(true);
        pipWin.addEventListener('pagehide', () => {
          pipWindowRef.current = null;
          setIsPipActive(false);
        });
        const d = pipWin.document;
        d.body.style.margin = '0';
        d.body.style.fontFamily = 'system-ui, -apple-system, sans-serif';
        d.body.style.background = '#0f172a';
        d.body.style.color = '#f8fafc';
        d.body.style.display = 'flex';
        d.body.style.flexDirection = 'column';
        d.body.style.justifyContent = 'space-between';
        d.body.style.height = '100vh';
        d.body.style.padding = '12px';
        d.body.style.boxSizing = 'border-box';

        const active = currentVideoRef.current;
        const header = d.createElement('div');
        header.style.overflow = 'hidden';
        const titleEl = d.createElement('div');
        titleEl.id = 'waqas-pip-title';
        titleEl.textContent = active?.title || 'WAQAS CHAT';
        titleEl.style.fontSize = '13px';
        titleEl.style.fontWeight = '700';
        titleEl.style.whiteSpace = 'nowrap';
        titleEl.style.overflow = 'hidden';
        titleEl.style.textOverflow = 'ellipsis';
        const chEl = d.createElement('div');
        chEl.id = 'waqas-pip-channel';
        chEl.textContent = active?.channelTitle || 'YouTube Playback Video';
        chEl.style.fontSize = '11px';
        chEl.style.color = '#94a3b8';
        chEl.style.marginTop = '2px';
        header.append(titleEl, chEl);

        const timeEl = d.createElement('div');
        timeEl.id = 'waqas-pip-time';
        timeEl.style.fontSize = '11px';
        timeEl.style.color = '#cbd5e1';
        timeEl.textContent = `${formatVideoDuration(currentTimeSec)} / ${formatVideoDuration(durationSec)}`;

        const controls = d.createElement('div');
        controls.style.display = 'flex';
        controls.style.gap = '8px';
        controls.style.alignItems = 'center';

        const mkBtn = (label: string, onClick: () => void, primary = false) => {
          const b = d.createElement('button');
          b.type = 'button';
          b.textContent = label;
          b.style.padding = primary ? '6px 14px' : '6px 10px';
          b.style.borderRadius = '999px';
          b.style.border = 'none';
          b.style.cursor = 'pointer';
          b.style.fontSize = '12px';
          b.style.fontWeight = '600';
          b.style.background = primary ? '#dc2626' : '#334155';
          b.style.color = '#ffffff';
          b.onclick = onClick;
          return b;
        };

        const prevBtn = mkBtn('Prev', () => playPrevious());
        const playBtn = mkBtn(isPlaying ? 'Pause' : 'Play', () => togglePlayPause(), true);
        playBtn.id = 'waqas-pip-play';
        const nextBtn = mkBtn('Next', () => playNext());
        const stopBtn = mkBtn('Stop', () => stopBackgroundPlay());

        controls.append(prevBtn, playBtn, nextBtn, stopBtn);
        d.body.append(header, timeEl, controls);
      } catch {
        setIsPipActive(false);
      }
      return;
    }
    // 3. Otherwise minimize smoothly into WAQAS CHAT floating mini-player
    setIsMinimized(true);
  }, [
    backgroundRuntime,
    currentTimeSec,
    durationSec,
    isPipActive,
    isPlaying,
    playNext,
    playPrevious,
    stopBackgroundPlay,
    togglePlayPause,
  ]);

  // Keep Document PiP remote controls synced live
  useEffect(() => {
    const pipWin = pipWindowRef.current;
    if (!pipWin || pipWin.closed) return;
    const d = pipWin.document;
    const titleEl = d.getElementById('waqas-pip-title');
    const chEl = d.getElementById('waqas-pip-channel');
    const timeEl = d.getElementById('waqas-pip-time');
    const playBtn = d.getElementById('waqas-pip-play');
    if (titleEl && currentVideo) titleEl.textContent = currentVideo.title;
    if (chEl && currentVideo) chEl.textContent = currentVideo.channelTitle;
    if (timeEl) timeEl.textContent = `${formatVideoDuration(currentTimeSec)} / ${formatVideoDuration(durationSec)}`;
    if (playBtn) playBtn.textContent = isPlaying ? 'Pause' : 'Play';
  }, [currentVideo, currentTimeSec, durationSec, isPlaying]);

  // Throttled live sync (every 5s, or immediately on track / play-state change) to Android Foreground Service
  useEffect(() => {
    if (backgroundRuntime !== 'native-android' || !backgroundModeActive || !currentVideo) return;
    const now = Date.now();
    const prev = lastNativePushRef.current;
    const trackOrStateChanged = prev.videoId !== currentVideo.videoId || prev.isPlaying !== isPlaying;
    if (!trackOrStateChanged && now - prev.atMs < 5000) return;

    lastNativePushRef.current = { atMs: now, videoId: currentVideo.videoId, isPlaying };
    notifyNativeBackgroundUpdate({
      title: currentVideo.title,
      channel: currentVideo.channelTitle,
      isPlaying,
      positionSec: currentTimeSec,
      durationSec,
    });
  }, [backgroundModeActive, backgroundRuntime, currentVideo, currentTimeSec, durationSec, isPlaying]);

  // Listen to real Android lock-screen / notification / service-state / PiP / notif-permission events
  useEffect(() => {
    const onNativeControl = (ev: Event) => {
      // Never let direct-audio ExoPlayer notification buttons hijack YouTube playback.
      const currentMode = getNativeServiceState()?.mode;
      if (currentMode === 'direct-audio') return;
      const detail = (ev as CustomEvent<{ action?: string; seekMs?: number }>).detail;
      if (!detail?.action) return;
      switch (detail.action) {
        case 'play':
          resumePlayback();
          break;
        case 'pause':
          pausePlayback();
          break;
        case 'next':
          playNext();
          break;
        case 'previous':
          playPrevious();
          break;
        case 'seekTo':
          if (typeof detail.seekMs === 'number') {
            seekTo(Math.max(0, detail.seekMs / 1000));
          }
          break;
        case 'stop':
          stopPlayback();
          break;
      }
    };
    const onNativeServiceState = (ev: Event) => {
      const detail = (ev as CustomEvent<NativeServiceStateSnapshot>).detail;
      if (detail && typeof detail.active === 'boolean') {
        const mode =
          detail.mode === 'direct-audio' || detail.mode === 'youtube-iframe'
            ? detail.mode
            : undefined;
        setNativeServiceState({
          active: Boolean(detail.active),
          playing: Boolean(detail.playing),
          mode,
          exoPlayerActive: Boolean(detail.exoPlayerActive),
          title: typeof detail.title === 'string' ? detail.title : '',
          channel: typeof detail.channel === 'string' ? detail.channel : '',
          positionMs: Number(detail.positionMs || 0),
          durationMs: Number(detail.durationMs || 0),
        });
      } else {
        setNativeServiceState(getNativeServiceState());
      }
    };
    const onNativePipChanged = (ev: Event) => {
      const active = Boolean((ev as CustomEvent<{ active?: boolean }>).detail?.active);
      setIsPipActive(active);
    };
    const onNativeNotifPermission = (ev: Event) => {
      const granted = Boolean((ev as CustomEvent<{ granted?: boolean }>).detail?.granted);
      setNotificationPermissionGranted(granted);
    };
    window.addEventListener('waqas:native-yt-control', onNativeControl);
    window.addEventListener('waqas:native-service-state', onNativeServiceState);
    window.addEventListener('waqas:native-pip-changed', onNativePipChanged);
    window.addEventListener('waqas:native-notif-permission', onNativeNotifPermission);
    return () => {
      window.removeEventListener('waqas:native-yt-control', onNativeControl);
      window.removeEventListener('waqas:native-service-state', onNativeServiceState);
      window.removeEventListener('waqas:native-pip-changed', onNativePipChanged);
      window.removeEventListener('waqas:native-notif-permission', onNativeNotifPermission);
    };
  }, [pausePlayback, playNext, playPrevious, resumePlayback, seekTo, stopPlayback]);

  const closePlayer = useCallback(() => {
    persistCurrentTimestamp();
    if (backgroundRuntime === 'native-android') {
      notifyNativeBackgroundStop();
      setNativeServiceState(getNativeServiceState());
    }
    if (pipWindowRef.current && !pipWindowRef.current.closed) {
      pipWindowRef.current.close();
      pipWindowRef.current = null;
      setIsPipActive(false);
    }
    try {
      playerRef.current?.stopVideo();
    } catch {
      // ignore
    }
    loadedVideoIdRef.current = null;
    setCurrentVideo(null);
    setIsPlaying(false);
    setIsBuffering(false);
    setIsMinimized(false);
    setPlayerError(null);
    setBackgroundPausedNotice(false);
    setBackgroundNoticeMessage(null);
    setCurrentTimeSec(0);
    setDurationSec(0);
  }, [backgroundRuntime, persistCurrentTimestamp]);

  // Library CRUD helpers
  const isFavorite = useCallback(
    (videoId: string) => library.favorites.some((f) => f.videoId === videoId),
    [library.favorites]
  );

  const toggleFavorite = useCallback((video: YouTubeVideoItem) => {
    setLibrary((prev) => {
      const exists = prev.favorites.some((f) => f.videoId === video.videoId);
      return {
        ...prev,
        favorites: exists
          ? prev.favorites.filter((f) => f.videoId !== video.videoId)
          : [video, ...prev.favorites].slice(0, 200),
      };
    });
  }, []);

  const removeHistoryItem = useCallback((videoId: string) => {
    setLibrary((prev) => ({
      ...prev,
      history: prev.history.filter((h) => h.videoId !== videoId),
    }));
  }, []);

  const clearHistory = useCallback(() => {
    setLibrary((prev) => ({ ...prev, history: [] }));
  }, []);

  const createPlaylist = useCallback((rawName: string): YouTubePlaylist | null => {
    const name = rawName.trim().slice(0, 60);
    if (!name) return null;
    const now = Date.now();
    const playlist: YouTubePlaylist = {
      id: `ytpl_${now}_${Math.random().toString(36).slice(2, 8)}`,
      name,
      videos: [],
      createdAtMs: now,
      updatedAtMs: now,
    };
    setLibrary((prev) => ({
      ...prev,
      playlists: [playlist, ...prev.playlists].slice(0, 50),
    }));
    return playlist;
  }, []);

  const renamePlaylist = useCallback((playlistId: string, rawName: string) => {
    const name = rawName.trim().slice(0, 60);
    if (!name) return;
    setLibrary((prev) => ({
      ...prev,
      playlists: prev.playlists.map((p) =>
        p.id === playlistId ? { ...p, name, updatedAtMs: Date.now() } : p
      ),
    }));
  }, []);

  const deletePlaylist = useCallback((playlistId: string) => {
    setLibrary((prev) => ({
      ...prev,
      playlists: prev.playlists.filter((p) => p.id !== playlistId),
    }));
  }, []);

  const addToPlaylist = useCallback((playlistId: string, video: YouTubeVideoItem) => {
    setLibrary((prev) => ({
      ...prev,
      playlists: prev.playlists.map((p) => {
        if (p.id !== playlistId) return p;
        if (p.videos.some((v) => v.videoId === video.videoId)) return p;
        return { ...p, videos: [...p.videos, video], updatedAtMs: Date.now() };
      }),
    }));
  }, []);

  const removeFromPlaylist = useCallback((playlistId: string, videoId: string) => {
    setLibrary((prev) => ({
      ...prev,
      playlists: prev.playlists.map((p) =>
        p.id === playlistId
          ? { ...p, videos: p.videos.filter((v) => v.videoId !== videoId), updatedAtMs: Date.now() }
          : p
      ),
    }));
  }, []);

  const backgroundPlaybackStatus: 'playing' | 'paused' | 'stopped' = !currentVideo
    ? 'stopped'
    : !backgroundModeActive && !isPlaying
      ? 'stopped'
      : isPlaying
        ? 'playing'
        : 'paused';

  const value = useMemo<YouTubePlaybackContextValue>(
    () => ({
      currentVideo,
      queue,
      queueIndex,
      isPlaying,
      isBuffering,
      isReady,
      isMinimized,
      isOnline,
      backgroundPausedNotice,
      backgroundNoticeMessage,
      backgroundRuntime,
      nativeServiceActive: backgroundModeActive,
      nativeServiceState,
      batteryOptimizationIgnored,
      notificationPermissionGranted,
      backgroundModeActive,
      backgroundPlaybackStatus,
      isPipSupported,
      isPipActive,
      currentTimeSec,
      durationSec,
      playerError,
      library,
      dockElement,
      setDockElement,
      playVideo,
      pausePlayback,
      resumePlayback,
      stopPlayback,
      togglePlayPause,
      seekTo,
      playNext,
      playPrevious,
      enableBackgroundPlay,
      disableBackgroundMode,
      toggleBackgroundMode,
      stopBackgroundPlay,
      requestBatteryExemption,
      togglePictureInPicture,
      minimize,
      expand,
      closePlayer,
      clearError: () => setPlayerError(null),
      dismissBackgroundNotice: () => {
        setBackgroundPausedNotice(false);
        setBackgroundNoticeMessage(null);
      },
      isFavorite,
      toggleFavorite,
      removeHistoryItem,
      clearHistory,
      createPlaylist,
      renamePlaylist,
      deletePlaylist,
      addToPlaylist,
      removeFromPlaylist,
    }),
    [
      currentVideo,
      queue,
      queueIndex,
      isPlaying,
      isBuffering,
      isReady,
      isMinimized,
      isOnline,
      backgroundPausedNotice,
      backgroundNoticeMessage,
      backgroundRuntime,
      nativeServiceState,
      batteryOptimizationIgnored,
      notificationPermissionGranted,
      backgroundModeActive,
      backgroundPlaybackStatus,
      isPipSupported,
      isPipActive,
      currentTimeSec,
      durationSec,
      playerError,
      library,
      dockElement,
      playVideo,
      pausePlayback,
      resumePlayback,
      stopPlayback,
      togglePlayPause,
      seekTo,
      playNext,
      playPrevious,
      enableBackgroundPlay,
      disableBackgroundMode,
      toggleBackgroundMode,
      stopBackgroundPlay,
      requestBatteryExemption,
      togglePictureInPicture,
      minimize,
      expand,
      closePlayer,
      isFavorite,
      toggleFavorite,
      removeHistoryItem,
      clearHistory,
      createPlaylist,
      renamePlaylist,
      deletePlaylist,
      addToPlaylist,
      removeFromPlaylist,
    ]
  );

  // Determine whether the persistent iframe sits inside the full page dock or the floating mini-player thumbnail
  const showMiniBar = Boolean(currentVideo && !isDocked);
  const progressPct =
    durationSec > 0 ? Math.min(100, Math.max(0, (currentTimeSec / durationSec) * 100)) : 0;

  // Keep the YouTube iframe genuinely visible at all times when a video is loaded (required by YouTube policies; never 0x0)
  const iframeHostStyle: React.CSSProperties = currentVideo
    ? isDocked && dockRect
      ? {
          position: 'fixed',
          top: dockRect.top,
          left: dockRect.left,
          width: dockRect.width,
          height: dockRect.height,
          zIndex: 35,
          borderRadius: 16,
          overflow: 'hidden',
          backgroundColor: '#000',
        }
      : {
          position: 'fixed',
          bottom: 134,
          right: 12,
          width: 128,
          height: 72,
          zIndex: 55,
          borderRadius: 10,
          overflow: 'hidden',
          backgroundColor: '#000',
          boxShadow: '0 8px 24px rgba(0,0,0,0.28)',
          opacity: 1,
        }
    : {
        position: 'fixed',
        top: -9999,
        left: -9999,
        width: 200,
        height: 113,
        pointerEvents: 'none',
      };

  // Position mini-player cleanly above mobile bottom nav & desktop bottom edge
  return (
    <YouTubePlaybackContext.Provider value={value}>
      {children}

      {/* Single persistent official YouTube IFrame container — never unmounts on tab switch */}
      <div
        ref={playerMountRef}
        style={iframeHostStyle}
        className={
          showMiniBar
            ? 'md:!bottom-[84px] md:!right-4 border border-slate-200 dark:border-slate-700'
            : ''
        }
        aria-label="YouTube Video Player"
      />

      {/* Persistent Floating Mini-Player Bar */}
      {showMiniBar && currentVideo && (
        <div
          dir={isUr ? 'rtl' : 'ltr'}
          className="fixed bottom-[68px] md:bottom-4 left-2 right-2 md:left-auto md:right-4 md:w-[390px] z-50 bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 rounded-2xl shadow-xl overflow-hidden"
        >
          {/* Slim live progress line */}
          <div className="h-[3px] w-full bg-slate-100 dark:bg-slate-800">
            <div
              className="h-full bg-red-600 transition-all duration-500"
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <div className="flex items-center gap-2.5 px-3 py-2">
            <button
              type="button"
              onClick={expand}
              className="flex items-center gap-2.5 flex-1 min-w-0 text-start"
              title={isUr ? 'بڑا پلیئر کھولیں' : 'Expand player'}
            >
              <img
                src={currentVideo.thumbnailUrl || buildYouTubeThumbnail(currentVideo.videoId)}
                alt={currentVideo.title}
                className="w-12 h-9 rounded-lg object-cover bg-slate-200 shrink-0"
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                  {currentVideo.title}
                </p>
                <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {!isOnline && <WifiOff className="w-3 h-3 text-amber-500 shrink-0" />}
                  <span className="truncate">{currentVideo.channelTitle}</span>
                  <span>·</span>
                  <span className="tabular-nums shrink-0">
                    {formatVideoDuration(currentTimeSec)}
                    {durationSec > 0 ? ` / ${formatVideoDuration(durationSec)}` : ''}
                  </span>
                </div>
              </div>
            </button>

            <div className="flex items-center gap-1 shrink-0" dir="ltr">
              <button
                type="button"
                onClick={playPrevious}
                className="p-1.5 rounded-full text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                title={isUr ? 'پچھلی ویڈیو' : 'Previous'}
                aria-label="Previous video"
              >
                <SkipBack className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={togglePlayPause}
                className="w-8 h-8 rounded-full bg-red-600 text-white flex items-center justify-center hover:bg-red-700 transition-colors"
                title={isPlaying ? (isUr ? 'روکیں' : 'Pause') : isUr ? 'چلائیں' : 'Play'}
                aria-label={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ms-0.5" />}
              </button>
              <button
                type="button"
                onClick={playNext}
                disabled={queueIndex < 0 || queueIndex + 1 >= queue.length}
                className="p-1.5 rounded-full text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35"
                title={isUr ? 'اگلی ویڈیو' : 'Next'}
                aria-label="Next video"
              >
                <SkipForward className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={stopPlayback}
                className="p-1.5 rounded-full text-slate-700 dark:text-slate-300 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40"
                title={isUr ? 'پلے بیک روکیں' : 'Stop'}
                aria-label="Stop playback"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
              </button>
              <button
                type="button"
                onClick={expand}
                className="p-1.5 rounded-full text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                title={isUr ? 'بڑا کریں' : 'Expand'}
                aria-label="Expand player"
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={closePlayer}
                className="p-1.5 rounded-full text-slate-600 dark:text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40"
                title={isUr ? 'بند کریں' : 'Close'}
                aria-label="Close player"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}
    </YouTubePlaybackContext.Provider>
  );
};
