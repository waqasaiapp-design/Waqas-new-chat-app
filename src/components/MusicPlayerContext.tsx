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
  ExternalLink,
  Disc3,
  Loader2,
  Maximize2,
  Pause,
  PictureInPicture2,
  Play,
  SkipBack,
  SkipForward,
  X,
} from 'lucide-react';
import {
  isDirectAudioBackgroundSupported,
  isPictureInPictureSupportedOnDevice,
  pauseNativeDirectAudio,
  requestNativeAndroidPip,
  resumeNativeDirectAudio,
  seekNativeDirectAudio,
  setNativeEmbeddedVideoPipState,
  startNativeDirectAudio,
  stopNativeDirectAudio,
  type NativeServiceStateSnapshot,
} from '../lib/youtubeBackgroundBridge';
import { auth } from '../lib/firebase';
import {
  formatPlatformLabel,
  parseUniversalMediaUrl,
  type UniversalMediaKind,
  type UniversalPlatform,
} from '../lib/universalMediaLink';
import {
  extractTrackTitleFromUrl,
  formatMusicDuration,
  isPermittedDirectMusicUrl,
} from '../lib/musicPlayerUtils';
import type { Language, MainTab } from '../types/chat';
import type {
  MusicRepeatMode,
  MusicRuntimeMode,
  MusicTrack,
} from '../types/music';

export interface ActiveUniversalEmbed {
  platform: UniversalPlatform;
  kind: UniversalMediaKind;
  aspectRatio: '16:9' | '9:16';
  originalUrl: string;
  canonicalUrl: string;
  embedUrl?: string;
  title?: string;
  authorName?: string;
  embedStatus: 'ok' | 'unverified' | 'unavailable';
  statusMessage?: string;
}

interface MusicPlayerContextValue {
  queue: MusicTrack[];
  currentIndex: number;
  currentTrack: MusicTrack | null;
  isPlaying: boolean;
  isBuffering: boolean;
  currentTimeSec: number;
  durationSec: number;
  volume: number;
  repeatMode: MusicRepeatMode;
  shuffle: boolean;
  error: string | null;
  statusMessage: string | null;
  runtimeMode: MusicRuntimeMode;
  customTracks: MusicTrack[];
  playTrack: (track: MusicTrack, list?: MusicTrack[]) => void;
  togglePlayPause: () => void;
  playNext: () => void;
  playPrevious: () => void;
  seekTo: (seconds: number) => void;
  setVolume: (vol: number) => void;
  cycleRepeatMode: () => void;
  toggleShuffle: () => void;
  stop: () => void;
  retryCurrentTrack: () => void;
  addAndPlayDirectUrl: (rawUrl: string, customTitle?: string) => { ok: boolean; error?: string };
  removeCustomTrack: (trackId: string) => void;
  clearError: () => void;
  // Persistent Universal Video Player (YouTube / TikTok / Facebook)
  embedLinkInput: string;
  setEmbedLinkInput: (val: string) => void;
  embedLoading: boolean;
  embedError: string | null;
  clearEmbedError: () => void;
  activeEmbed: ActiveUniversalEmbed | null;
  embedIframeFailed: boolean;
  nativePipActive: boolean;
  isEmbedPipSupported: boolean;
  loadUniversalEmbed: (rawUrl?: string) => Promise<void>;
  closeUniversalEmbed: () => void;
  requestEmbedPip: () => boolean;
  registerEmbedSlot: (el: HTMLDivElement | null) => void;
}

const MusicPlayerContext = createContext<MusicPlayerContextValue | null>(null);

const MAX_WEB_RETRIES = 3;

export function useMusicPlayer(): MusicPlayerContextValue {
  const ctx = useContext(MusicPlayerContext);
  if (!ctx) {
    throw new Error('useMusicPlayer must be used inside MusicPlayerProvider');
  }
  return ctx;
}

interface MusicPlayerProviderProps {
  language: Language;
  activeTab: MainTab;
  onNavigateToMusic: () => void;
  children: React.ReactNode;
}

export const MusicPlayerProvider: React.FC<MusicPlayerProviderProps> = ({
  language,
  activeTab,
  onNavigateToMusic,
  children,
}) => {
  const runtimeMode: MusicRuntimeMode = useMemo(
    () => (isDirectAudioBackgroundSupported() ? 'native-android' : 'web-pwa'),
    []
  );
  const isNative = runtimeMode === 'native-android';

  const [queue, setQueue] = useState<MusicTrack[]>([]);
  const [currentIndex, setCurrentIndex] = useState<number>(-1);
  const [customTracks, setCustomTracks] = useState<MusicTrack[]>([]);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTimeSec, setCurrentTimeSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [volume, setVolumeState] = useState(1);
  const [repeatMode, setRepeatMode] = useState<MusicRepeatMode>('off');
  const [shuffle, setShuffle] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Persistent Universal Video Player state (survives internal tab navigation)
  const [embedLinkInput, setEmbedLinkInput] = useState('');
  const [embedLoading, setEmbedLoading] = useState(false);
  const [embedError, setEmbedError] = useState<string | null>(null);
  const [activeEmbed, setActiveEmbed] = useState<ActiveUniversalEmbed | null>(null);
  const [embedIframeFailed, setEmbedIframeFailed] = useState(false);
  const [nativePipActive, setNativePipActive] = useState(false);
  const isEmbedPipSupported = useMemo(() => isPictureInPictureSupportedOnDevice(), []);

  const embedSlotRef = useRef<HTMLDivElement | null>(null);
  const dockedFrameBoxRef = useRef<HTMLDivElement | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const nativeSessionOwnedRef = useRef(false);
  const webRetryCountRef = useRef(0);
  const webRetryTimerRef = useRef<number | null>(null);
  const lastKnownTimeRef = useRef(0);
  const userPausedRef = useRef(false);

  const currentTrack = currentIndex >= 0 && currentIndex < queue.length ? queue[currentIndex] : null;
  const currentTrackRef = useRef<MusicTrack | null>(null);
  const queueRef = useRef<MusicTrack[]>([]);
  const currentIndexRef = useRef<number>(-1);
  const repeatModeRef = useRef<MusicRepeatMode>('off');
  const shuffleRef = useRef(false);
  const isPlayingRef = useRef(false);

  useEffect(() => {
    currentTrackRef.current = currentTrack;
  }, [currentTrack]);
  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);
  useEffect(() => {
    currentIndexRef.current = currentIndex;
  }, [currentIndex]);
  useEffect(() => {
    repeatModeRef.current = repeatMode;
  }, [repeatMode]);
  useEffect(() => {
    shuffleRef.current = shuffle;
  }, [shuffle]);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  const clearWebRetry = useCallback(() => {
    if (webRetryTimerRef.current !== null) {
      window.clearTimeout(webRetryTimerRef.current);
      webRetryTimerRef.current = null;
    }
  }, []);

  const updateMediaSessionPosition = useCallback((pos: number, dur: number) => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      if (typeof navigator.mediaSession.setPositionState === 'function' && dur > 0 && Number.isFinite(dur)) {
        navigator.mediaSession.setPositionState({
          duration: dur,
          playbackRate: 1,
          position: Math.max(0, Math.min(dur, pos)),
        });
      }
    } catch {
      // Some browsers throw if duration is infinite or unavailable
    }
  }, []);

  const applyMediaSessionMetadata = useCallback((track: MusicTrack | null) => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (!track) {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
      return;
    }
    try {
      const artwork: MediaImage[] = track.artworkUrl
        ? [
            { src: track.artworkUrl, sizes: '150x150', type: 'image/jpeg' },
            { src: track.artworkUrl, sizes: '480x480', type: 'image/jpeg' },
          ]
        : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: 'WAQAS Music Player',
        artwork,
      });
    } catch {
      // Ignore MediaMetadata errors on older WebViews
    }
  }, []);

  const startTrackInternal = useCallback(
    (track: MusicTrack, resumeFromSec = 0) => {
      clearWebRetry();
      webRetryCountRef.current = 0;
      userPausedRef.current = false;
      setError(null);
      setStatusMessage(null);
      setCurrentTimeSec(Math.max(0, resumeFromSec));
      setDurationSec(track.durationSec > 0 ? track.durationSec : 0);
      lastKnownTimeRef.current = Math.max(0, resumeFromSec);
      setIsBuffering(true);
      applyMediaSessionMetadata(track);

      if (isNative) {
        const started = startNativeDirectAudio({
          uri: track.streamUrl,
          title: track.title,
          artist: track.artist,
          artworkUrl: track.artworkUrl,
          positionSec: resumeFromSec,
          durationSec: track.durationSec,
        });
        if (started) {
          nativeSessionOwnedRef.current = true;
          setIsPlaying(true);
          return;
        }
        // Native bridge rejected/failed — show honest error rather than faking playback
        nativeSessionOwnedRef.current = false;
        setIsPlaying(false);
        setIsBuffering(false);
        setError(
          language === 'ur'
            ? 'اینڈرائیڈ بیک گراؤنڈ آڈیو سروس شروع نہیں ہو سکی۔ براہِ کرم نوٹیفکیشن اور بیٹری سیٹنگز چیک کریں۔'
            : 'Could not start Android foreground audio service. Check notification and battery settings.'
        );
        return;
      }

      const audio = audioRef.current;
      if (!audio) {
        setIsBuffering(false);
        setError('Audio player element is unavailable.');
        return;
      }
      audio.src = track.streamUrl;
      audio.volume = volume;
      if (resumeFromSec > 0) {
        try {
          audio.currentTime = resumeFromSec;
        } catch {
          // Will seek once metadata loads
        }
      }
      audio.load();
      audio
        .play()
        .then(() => {
          setIsPlaying(true);
          setIsBuffering(false);
          if ('mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'playing';
          }
        })
        .catch((err: unknown) => {
          setIsPlaying(false);
          setIsBuffering(false);
          const msg =
            err instanceof Error
              ? err.message
              : 'Browser blocked audio playback. Tap Play to start.';
          setError(msg);
        });
    },
    [applyMediaSessionMetadata, clearWebRetry, isNative, language, volume]
  );

  const playTrack = useCallback(
    (track: MusicTrack, list?: MusicTrack[]) => {
      const nextQueue = list && list.length > 0 ? list : queueRef.current.length > 0 ? queueRef.current : [track];
      let idx = nextQueue.findIndex((item) => item.id === track.id);
      let finalQueue = nextQueue;
      if (idx < 0) {
        finalQueue = [track, ...nextQueue];
        idx = 0;
      }
      setQueue(finalQueue);
      setCurrentIndex(idx);
      queueRef.current = finalQueue;
      currentIndexRef.current = idx;
      currentTrackRef.current = track;
      startTrackInternal(track, 0);
    },
    [startTrackInternal]
  );

  const advanceTrack = useCallback(
    (direction: 'next' | 'previous', fromAutoEnd = false) => {
      const list = queueRef.current;
      if (list.length === 0) return;

      const idx = currentIndexRef.current;
      const repeat = repeatModeRef.current;

      if (fromAutoEnd && repeat === 'one' && idx >= 0 && idx < list.length) {
        startTrackInternal(list[idx], 0);
        return;
      }

      if (direction === 'previous' && lastKnownTimeRef.current > 4 && idx >= 0) {
        // Restart current track if more than 4 seconds in
        if (isNative && nativeSessionOwnedRef.current) {
          seekNativeDirectAudio(0);
          setCurrentTimeSec(0);
          lastKnownTimeRef.current = 0;
        } else if (audioRef.current) {
          audioRef.current.currentTime = 0;
          setCurrentTimeSec(0);
          lastKnownTimeRef.current = 0;
        }
        return;
      }

      let nextIdx = idx;
      if (shuffleRef.current && list.length > 1) {
        const candidates = list.map((_, i) => i).filter((i) => i !== idx);
        nextIdx = candidates[Math.floor(Math.random() * candidates.length)];
      } else if (direction === 'next') {
        if (idx + 1 < list.length) {
          nextIdx = idx + 1;
        } else if (repeat === 'all' || !fromAutoEnd) {
          nextIdx = 0;
        } else {
          // Reached end of queue
          setIsPlaying(false);
          setIsBuffering(false);
          setCurrentTimeSec(0);
          return;
        }
      } else {
        nextIdx = idx - 1 >= 0 ? idx - 1 : list.length - 1;
      }

      const nextTrack = list[nextIdx];
      if (!nextTrack) return;
      setCurrentIndex(nextIdx);
      currentIndexRef.current = nextIdx;
      currentTrackRef.current = nextTrack;
      startTrackInternal(nextTrack, 0);
    },
    [isNative, startTrackInternal]
  );

  const playNext = useCallback(() => advanceTrack('next', false), [advanceTrack]);
  const playPrevious = useCallback(() => advanceTrack('previous', false), [advanceTrack]);

  const togglePlayPause = useCallback(() => {
    const track = currentTrackRef.current;
    if (!track) return;

    if (isNative) {
      if (!nativeSessionOwnedRef.current) {
        startTrackInternal(track, lastKnownTimeRef.current);
        return;
      }
      if (isPlayingRef.current) {
        userPausedRef.current = true;
        pauseNativeDirectAudio();
        setIsPlaying(false);
        setIsBuffering(false);
      } else {
        userPausedRef.current = false;
        setError(null);
        resumeNativeDirectAudio();
        setIsPlaying(true);
      }
      return;
    }

    const audio = audioRef.current;
    if (!audio) return;
    if (isPlayingRef.current) {
      userPausedRef.current = true;
      clearWebRetry();
      audio.pause();
      setIsPlaying(false);
      setIsBuffering(false);
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'paused';
      }
    } else {
      userPausedRef.current = false;
      setError(null);
      if (!audio.src) {
        startTrackInternal(track, lastKnownTimeRef.current);
        return;
      }
      audio
        .play()
        .then(() => {
          setIsPlaying(true);
          if ('mediaSession' in navigator) {
            navigator.mediaSession.playbackState = 'playing';
          }
        })
        .catch(() => {
          startTrackInternal(track, lastKnownTimeRef.current);
        });
    }
  }, [clearWebRetry, isNative, startTrackInternal]);

  const seekTo = useCallback(
    (seconds: number) => {
      const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
      setCurrentTimeSec(clamped);
      lastKnownTimeRef.current = clamped;
      if (isNative && nativeSessionOwnedRef.current) {
        seekNativeDirectAudio(clamped);
        return;
      }
      const audio = audioRef.current;
      if (audio) {
        try {
          audio.currentTime = clamped;
          updateMediaSessionPosition(clamped, durationSec);
        } catch {
          // Ignore seek before metadata ready
        }
      }
    },
    [durationSec, isNative, updateMediaSessionPosition]
  );

  const setVolume = useCallback((vol: number) => {
    const safe = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 1));
    setVolumeState(safe);
    if (audioRef.current) {
      audioRef.current.volume = safe;
    }
  }, []);

  const cycleRepeatMode = useCallback(() => {
    setRepeatMode((prev) => (prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off'));
  }, []);

  const toggleShuffle = useCallback(() => {
    setShuffle((prev) => !prev);
  }, []);

  const stop = useCallback(() => {
    clearWebRetry();
    webRetryCountRef.current = 0;
    userPausedRef.current = true;
    setError(null);
    setStatusMessage(null);
    setIsPlaying(false);
    setIsBuffering(false);
    setCurrentTimeSec(0);
    lastKnownTimeRef.current = 0;
    if (isNative && nativeSessionOwnedRef.current) {
      nativeSessionOwnedRef.current = false;
      stopNativeDirectAudio();
    }
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute('src');
      audioRef.current.load();
    }
    applyMediaSessionMetadata(null);
    setCurrentIndex(-1);
    currentTrackRef.current = null;
  }, [applyMediaSessionMetadata, clearWebRetry, isNative]);

  const retryCurrentTrack = useCallback(() => {
    const track = currentTrackRef.current;
    if (!track) return;
    startTrackInternal(track, lastKnownTimeRef.current);
  }, [startTrackInternal]);

  const addAndPlayDirectUrl = useCallback(
    (rawUrl: string, customTitle?: string): { ok: boolean; error?: string } => {
      const validation = isPermittedDirectMusicUrl(rawUrl);
      if (!validation.ok || !validation.url) {
        return { ok: false, error: validation.reason || 'Invalid direct audio URL.' };
      }
      const cleanTitle = (customTitle || '').trim() || extractTrackTitleFromUrl(validation.url);
      let hostLabel = 'Direct HTTPS Audio';
      try {
        hostLabel = new URL(validation.url).hostname;
      } catch {
        // Ignore
      }
      const newTrack: MusicTrack = {
        id: `direct:${validation.url}`,
        title: cleanTitle.slice(0, 140),
        artist: hostLabel,
        streamUrl: validation.url,
        durationSec: 0,
        source: 'direct-url',
      };
      setCustomTracks((prev) => {
        const filtered = prev.filter((item) => item.id !== newTrack.id);
        return [newTrack, ...filtered].slice(0, 25);
      });
      const updatedQueue = [
        newTrack,
        ...queueRef.current.filter((item) => item.id !== newTrack.id),
      ];
      playTrack(newTrack, updatedQueue);
      return { ok: true };
    },
    [playTrack]
  );

  const removeCustomTrack = useCallback((trackId: string) => {
    setCustomTracks((prev) => prev.filter((item) => item.id !== trackId));
  }, []);

  const clearError = useCallback(() => {
    setError(null);
    setStatusMessage(null);
  }, []);

  const clearEmbedError = useCallback(() => {
    setEmbedError(null);
  }, []);

  const registerEmbedSlot = useCallback((el: HTMLDivElement | null) => {
    embedSlotRef.current = el;
  }, []);

  const closeUniversalEmbed = useCallback(() => {
    setActiveEmbed(null);
    setEmbedIframeFailed(false);
    setEmbedError(null);
    setNativeEmbeddedVideoPipState(false, 16, 9);
  }, []);

  const loadUniversalEmbed = useCallback(
    async (explicitUrl?: string) => {
      const raw = (explicitUrl ?? embedLinkInput).trim();
      setEmbedError(null);
      setEmbedIframeFailed(false);

      const parsed = parseUniversalMediaUrl(raw);
      if (!parsed.ok) {
        setActiveEmbed(null);
        setEmbedError(parsed.reason);
        setNativeEmbeddedVideoPipState(false, 16, 9);
        return;
      }

      // Pause active music player audio so video & music never clash
      if (isPlayingRef.current) {
        togglePlayPause();
      }

      setEmbedLoading(true);
      try {
        const token = await auth.currentUser?.getIdToken();
        const headers: Record<string, string> = token
          ? { Authorization: `Bearer ${token}` }
          : {};

        const res = await fetch(
          `/api/music/resolve-embed?url=${encodeURIComponent(parsed.originalUrl)}`,
          { headers }
        );
        const data = (await res.json()) as Partial<ActiveUniversalEmbed> & {
          ok?: boolean;
          message?: string;
        };

        if (!res.ok || !data.ok) {
          setActiveEmbed(null);
          setEmbedError(data.message || 'Unable to load this link right now.');
          setNativeEmbeddedVideoPipState(false, 16, 9);
          return;
        }

        const nextEmbed: ActiveUniversalEmbed = {
          platform: data.platform || parsed.platform,
          kind: data.kind || parsed.kind,
          aspectRatio: data.aspectRatio || parsed.aspectRatio,
          originalUrl: data.originalUrl || parsed.originalUrl,
          canonicalUrl: data.canonicalUrl || parsed.canonicalUrl,
          embedUrl: data.embedUrl,
          title: data.title,
          authorName: data.authorName,
          embedStatus: data.embedStatus || 'unverified',
          statusMessage: data.statusMessage,
        };
        setActiveEmbed(nextEmbed);
        const [aw, ah] = nextEmbed.aspectRatio === '9:16' ? [9, 16] : [16, 9];
        setNativeEmbeddedVideoPipState(
          Boolean(nextEmbed.embedUrl && nextEmbed.embedStatus !== 'unavailable'),
          aw,
          ah
        );
      } catch {
        if (parsed.embedUrl) {
          const nextEmbed: ActiveUniversalEmbed = {
            platform: parsed.platform,
            kind: parsed.kind,
            aspectRatio: parsed.aspectRatio,
            originalUrl: parsed.originalUrl,
            canonicalUrl: parsed.canonicalUrl,
            embedUrl: parsed.embedUrl,
            embedStatus: 'unverified',
            statusMessage:
              language === 'ur'
                ? 'سرور تصدیق مکمل نہیں ہو سکی؛ آفیشل ایمبیڈ پلیئر لوڈ کیا جا رہا ہے۔ اگر نہ چلے تو اصل ویڈیو کھولیں۔'
                : 'Could not verify link availability with the server; loading the official embed player.',
          };
          setActiveEmbed(nextEmbed);
          const [aw, ah] = nextEmbed.aspectRatio === '9:16' ? [9, 16] : [16, 9];
          setNativeEmbeddedVideoPipState(true, aw, ah);
        } else {
          setActiveEmbed(null);
          setNativeEmbeddedVideoPipState(false, 16, 9);
          setEmbedError(
            language === 'ur'
              ? 'یہ شارٹ لنک اس وقت تصدیق نہیں ہو سکا۔ براہِ کرم پورا لنک چسپاں کریں یا اصل ویڈیو کھولیں۔'
              : 'Could not resolve this short link right now. Try pasting the full video URL.'
          );
        }
      } finally {
        setEmbedLoading(false);
      }
    },
    [embedLinkInput, language, togglePlayPause]
  );

  const requestEmbedPip = useCallback((): boolean => {
    if (!activeEmbed?.embedUrl || activeEmbed.embedStatus === 'unavailable') return false;
    const [aw, ah] = activeEmbed.aspectRatio === '9:16' ? [9, 16] : [16, 9];
    setNativeEmbeddedVideoPipState(true, aw, ah);
    return requestNativeAndroidPip(aw, ah);
  }, [activeEmbed]);

  // Listen to native Android PiP transitions
  useEffect(() => {
    const onPipChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ active?: boolean }>).detail;
      setNativePipActive(Boolean(detail?.active));
    };
    window.addEventListener('waqas:native-pip-changed', onPipChanged);
    return () => {
      window.removeEventListener('waqas:native-pip-changed', onPipChanged);
      setNativeEmbeddedVideoPipState(false, 16, 9);
    };
  }, []);

  // Align the single persistent iframe smoothly over the inline slot on the Music tab
  // without ever unmounting or reloading the iframe DOM node on scroll/resize/navigation.
  useEffect(() => {
    const hasPlayable = Boolean(
      activeEmbed &&
        activeEmbed.embedStatus !== 'unavailable' &&
        activeEmbed.embedUrl &&
        !embedIframeFailed
    );
    if (!hasPlayable || activeTab !== 'music' || nativePipActive) return;

    let rafId = 0;
    const findScrollContainer = (node: HTMLElement | null): HTMLElement | null => {
      let cur = node?.parentElement || null;
      while (cur && cur !== document.body) {
        const overflowY = window.getComputedStyle(cur).overflowY;
        if (overflowY === 'auto' || overflowY === 'scroll') return cur;
        cur = cur.parentElement;
      }
      return null;
    };

    const syncRect = () => {
      const box = dockedFrameBoxRef.current;
      const slot = embedSlotRef.current;
      if (!box || !slot) return;
      const rect = slot.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) {
        box.style.visibility = 'hidden';
        return;
      }
      const scroller = findScrollContainer(slot);
      if (scroller) {
        const sr = scroller.getBoundingClientRect();
        const topClip = Math.max(0, sr.top - rect.top);
        const bottomClip = Math.max(0, rect.bottom - sr.bottom);
        const leftClip = Math.max(0, sr.left - rect.left);
        const rightClip = Math.max(0, rect.right - sr.right);
        if (topClip + bottomClip >= rect.height || leftClip + rightClip >= rect.width) {
          box.style.visibility = 'hidden';
          return;
        }
        box.style.clipPath = `inset(${topClip}px ${rightClip}px ${bottomClip}px ${leftClip}px round 12px)`;
      } else {
        box.style.clipPath = '';
      }
      box.style.visibility = 'visible';
      box.style.top = `${rect.top}px`;
      box.style.left = `${rect.left}px`;
      box.style.width = `${rect.width}px`;
      box.style.height = `${rect.height}px`;
    };

    const schedule = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(syncRect);
    };

    schedule();
    window.addEventListener('scroll', schedule, { capture: true, passive: true });
    window.addEventListener('resize', schedule, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && embedSlotRef.current) {
      ro = new ResizeObserver(schedule);
      ro.observe(embedSlotRef.current);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
      ro?.disconnect();
      if (dockedFrameBoxRef.current) {
        dockedFrameBoxRef.current.style.visibility = 'visible';
        dockedFrameBoxRef.current.style.top = '';
        dockedFrameBoxRef.current.style.left = '';
        dockedFrameBoxRef.current.style.width = '';
        dockedFrameBoxRef.current.style.height = '';
        dockedFrameBoxRef.current.style.clipPath = '';
      }
    };
  }, [activeEmbed, activeTab, embedIframeFailed, nativePipActive]);

  // Wire Web HTML5 Audio element + automatic network retry
  useEffect(() => {
    if (isNative) return;
    const audio = audioRef.current;
    if (!audio) return;

    const handleTimeUpdate = () => {
      const cur = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
      setCurrentTimeSec(cur);
      lastKnownTimeRef.current = cur;
      if (dur > 0) {
        setDurationSec(dur);
        updateMediaSessionPosition(cur, dur);
      }
    };

    const handleLoadedMetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDurationSec(audio.duration);
      }
    };

    const handlePlaying = () => {
      webRetryCountRef.current = 0;
      setIsPlaying(true);
      setIsBuffering(false);
      setError(null);
      setStatusMessage(null);
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'playing';
      }
    };

    const handleWaiting = () => {
      setIsBuffering(true);
    };

    const handlePause = () => {
      setIsPlaying(false);
      if ('mediaSession' in navigator) {
        navigator.mediaSession.playbackState = 'paused';
      }
    };

    const handleEnded = () => {
      clearWebRetry();
      advanceTrack('next', true);
    };

    const handleError = () => {
      const track = currentTrackRef.current;
      if (!track || userPausedRef.current) return;
      const mediaErrCode = audio.error?.code;
      // Only auto-retry network or transient decode errors
      const retryable = mediaErrCode === 2 || mediaErrCode === 3 || !mediaErrCode;
      if (retryable && webRetryCountRef.current < MAX_WEB_RETRIES) {
        webRetryCountRef.current += 1;
        const attempt = webRetryCountRef.current;
        const delayMs = 1500 * Math.pow(2, attempt - 1);
        const resumeAt = lastKnownTimeRef.current;
        setIsPlaying(false);
        setIsBuffering(true);
        setStatusMessage(
          language === 'ur'
            ? `نیٹ ورک منقطع ہوگیا — دوبارہ جڑ رہے ہیں (${attempt}/${MAX_WEB_RETRIES})...`
            : `Connection interrupted — reconnecting (${attempt}/${MAX_WEB_RETRIES})...`
        );
        clearWebRetry();
        webRetryTimerRef.current = window.setTimeout(() => {
          if (!currentTrackRef.current || userPausedRef.current) return;
          if (currentTrackRef.current.id !== track.id) return;
          audio.src = track.streamUrl;
          audio.load();
          const onReady = () => {
            audio.removeEventListener('canplay', onReady);
            if (resumeAt > 0) {
              try {
                audio.currentTime = resumeAt;
              } catch {
                // Ignore
              }
            }
            audio.play().catch(() => {
              setIsBuffering(false);
              setError('Could not resume playback automatically. Tap Play to retry.');
            });
          };
          audio.addEventListener('canplay', onReady, { once: true });
        }, delayMs);
        return;
      }

      clearWebRetry();
      setIsPlaying(false);
      setIsBuffering(false);
      setStatusMessage(null);
      setError(
        language === 'ur'
          ? 'یہ آڈیو اسٹریم اس وقت لوڈ نہیں ہو سکا۔ نیٹ ورک یا لنک چیک کریں۔'
          : 'Unable to load this audio stream right now. Please check the URL or your connection.'
      );
    };

    audio.addEventListener('timeupdate', handleTimeUpdate);
    audio.addEventListener('loadedmetadata', handleLoadedMetadata);
    audio.addEventListener('playing', handlePlaying);
    audio.addEventListener('waiting', handleWaiting);
    audio.addEventListener('pause', handlePause);
    audio.addEventListener('ended', handleEnded);
    audio.addEventListener('error', handleError);

    return () => {
      audio.removeEventListener('timeupdate', handleTimeUpdate);
      audio.removeEventListener('loadedmetadata', handleLoadedMetadata);
      audio.removeEventListener('playing', handlePlaying);
      audio.removeEventListener('waiting', handleWaiting);
      audio.removeEventListener('pause', handlePause);
      audio.removeEventListener('ended', handleEnded);
      audio.removeEventListener('error', handleError);
    };
  }, [advanceTrack, clearWebRetry, isNative, language, updateMediaSessionPosition]);

  // Wire Web Media Session API controls (lock screen & browser media keys)
  useEffect(() => {
    if (isNative) return;
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;

    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler | null]> = [
      ['play', () => togglePlayPause()],
      ['pause', () => togglePlayPause()],
      ['previoustrack', () => playPrevious()],
      ['nexttrack', () => playNext()],
      ['stop', () => stop()],
      [
        'seekto',
        (details) => {
          if (typeof details.seekTime === 'number') {
            seekTo(details.seekTime);
          }
        },
      ],
    ];

    for (const [action, handler] of handlers) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // Unsupported MediaSessionAction in this browser
      }
    }

    return () => {
      for (const [action] of handlers) {
        try {
          navigator.mediaSession.setActionHandler(action, null);
        } catch {
          // Ignore
        }
      }
    };
  }, [isNative, playNext, playPrevious, seekTo, stop, togglePlayPause]);

  // Wire Native Android Media3 ExoPlayer events
  useEffect(() => {
    if (!isNative) return;

    const onServiceState = (event: Event) => {
      const detail = (event as CustomEvent<NativeServiceStateSnapshot>).detail;
      if (!detail || !nativeSessionOwnedRef.current) return;
      if (detail.mode && detail.mode !== 'direct-audio') {
        nativeSessionOwnedRef.current = false;
        setIsPlaying(false);
        setIsBuffering(false);
        return;
      }
      if (
        detail.active &&
        currentTrackRef.current &&
        detail.title &&
        detail.title !== currentTrackRef.current.title
      ) {
        // Another direct-audio player (e.g. local Audio Player) took over ExoPlayer
        nativeSessionOwnedRef.current = false;
        setIsPlaying(false);
        setIsBuffering(false);
        return;
      }
      setIsPlaying(Boolean(detail.playing));
      setIsBuffering(Boolean(detail.buffering));
      const posSec = Math.max(0, (detail.positionMs || 0) / 1000);
      setCurrentTimeSec(posSec);
      lastKnownTimeRef.current = posSec;
      if (detail.durationMs && detail.durationMs > 0) {
        setDurationSec(detail.durationMs / 1000);
      }
      if (detail.error) {
        if (detail.buffering) {
          setStatusMessage(detail.error);
          setError(null);
        } else {
          setStatusMessage(null);
          setError(detail.error);
        }
      } else {
        setStatusMessage(null);
      }
    };

    const onNativeControl = (event: Event) => {
      if (!nativeSessionOwnedRef.current) return;
      const detail = (event as CustomEvent<{ action?: string; seekMs?: number }>).detail;
      if (!detail?.action) return;
      switch (detail.action) {
        case 'next':
          advanceTrack('next', false);
          break;
        case 'previous':
          advanceTrack('previous', false);
          break;
        case 'ended':
          advanceTrack('next', true);
          break;
        case 'stop':
          nativeSessionOwnedRef.current = false;
          setIsPlaying(false);
          setIsBuffering(false);
          setCurrentTimeSec(0);
          lastKnownTimeRef.current = 0;
          break;
        case 'error':
          setIsPlaying(false);
          setIsBuffering(false);
          break;
        case 'seekTo':
          if (typeof detail.seekMs === 'number') {
            const sec = Math.max(0, detail.seekMs / 1000);
            setCurrentTimeSec(sec);
            lastKnownTimeRef.current = sec;
          }
          break;
        default:
          break;
      }
    };

    window.addEventListener('waqas:native-service-state', onServiceState);
    window.addEventListener('waqas:native-yt-control', onNativeControl);
    return () => {
      window.removeEventListener('waqas:native-service-state', onServiceState);
      window.removeEventListener('waqas:native-yt-control', onNativeControl);
    };
  }, [advanceTrack, isNative]);

  // Cleanup timer on unmount
  useEffect(() => {
    return () => {
      clearWebRetry();
    };
  }, [clearWebRetry]);

  const contextValue = useMemo<MusicPlayerContextValue>(
    () => ({
      queue,
      currentIndex,
      currentTrack,
      isPlaying,
      isBuffering,
      currentTimeSec,
      durationSec,
      volume,
      repeatMode,
      shuffle,
      error,
      statusMessage,
      runtimeMode,
      customTracks,
      playTrack,
      togglePlayPause,
      playNext,
      playPrevious,
      seekTo,
      setVolume,
      cycleRepeatMode,
      toggleShuffle,
      stop,
      retryCurrentTrack,
      addAndPlayDirectUrl,
      removeCustomTrack,
      clearError,
      embedLinkInput,
      setEmbedLinkInput,
      embedLoading,
      embedError,
      clearEmbedError,
      activeEmbed,
      embedIframeFailed,
      nativePipActive,
      isEmbedPipSupported,
      loadUniversalEmbed,
      closeUniversalEmbed,
      requestEmbedPip,
      registerEmbedSlot,
    }),
    [
      queue,
      currentIndex,
      currentTrack,
      isPlaying,
      isBuffering,
      currentTimeSec,
      durationSec,
      volume,
      repeatMode,
      shuffle,
      error,
      statusMessage,
      runtimeMode,
      customTracks,
      playTrack,
      togglePlayPause,
      playNext,
      playPrevious,
      seekTo,
      setVolume,
      cycleRepeatMode,
      toggleShuffle,
      stop,
      retryCurrentTrack,
      addAndPlayDirectUrl,
      removeCustomTrack,
      clearError,
      embedLinkInput,
      embedLoading,
      embedError,
      clearEmbedError,
      activeEmbed,
      embedIframeFailed,
      nativePipActive,
      isEmbedPipSupported,
      loadUniversalEmbed,
      closeUniversalEmbed,
      requestEmbedPip,
      registerEmbedSlot,
    ]
  );

  const showMiniPlayer = Boolean(currentTrack && activeTab !== 'music');
  const canRenderPersistentEmbed = Boolean(
    activeEmbed &&
      activeEmbed.embedStatus !== 'unavailable' &&
      activeEmbed.embedUrl &&
      !embedIframeFailed
  );
  const isFloatingEmbed = Boolean(canRenderPersistentEmbed && activeTab !== 'music' && !nativePipActive);
  const progressPct =
    durationSec > 0 ? Math.min(100, Math.max(0, (currentTimeSec / durationSec) * 100)) : 0;

  return (
    <MusicPlayerContext.Provider value={contextValue}>
      {!isNative && (
        <audio
          ref={audioRef}
          preload="auto"
          playsInline
          className="hidden"
          aria-hidden="true"
        />
      )}

      {children}

      {showMiniPlayer && currentTrack && (
        <div
          className="fixed bottom-16 md:bottom-4 start-2 end-2 md:start-auto md:end-4 md:w-[380px] z-40 rounded-2xl border border-emerald-500/30 bg-white/95 dark:bg-[#111B21]/95 backdrop-blur-md shadow-xl overflow-hidden"
          role="region"
          aria-label="WAQAS Music Player Mini Controls"
        >
          <div className="h-0.5 w-full bg-slate-200 dark:bg-slate-800">
            <div
              className="h-full bg-emerald-500 transition-[width] duration-300"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <div className="flex items-center gap-3 px-3 py-2.5">
            <button
              type="button"
              onClick={onNavigateToMusic}
              className="flex items-center gap-2.5 min-w-0 flex-1 text-start"
              title="Open WAQAS Music Player"
            >
              {currentTrack.artworkUrl ? (
                <img
                  src={currentTrack.artworkUrl}
                  alt={currentTrack.title}
                  className="w-10 h-10 rounded-lg object-cover shrink-0 border border-slate-200 dark:border-slate-700"
                />
              ) : (
                <div className="w-10 h-10 rounded-lg bg-emerald-600/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                  <Disc3 className={`w-5 h-5 ${isPlaying ? 'animate-spin' : ''}`} />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                  {currentTrack.title}
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {currentTrack.artist} · {formatMusicDuration(currentTimeSec)}
                </p>
              </div>
            </button>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={playPrevious}
                className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                aria-label="Previous track"
              >
                <SkipBack className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={togglePlayPause}
                className="p-2 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white"
                aria-label={isPlaying ? 'Pause' : 'Play'}
              >
                {isBuffering ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : isPlaying ? (
                  <Pause className="w-4 h-4" />
                ) : (
                  <Play className="w-4 h-4 ms-0.5" />
                )}
              </button>
              <button
                type="button"
                onClick={playNext}
                className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                aria-label="Next track"
              >
                <SkipForward className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={stop}
                className="p-1.5 rounded-lg text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                aria-label="Stop music"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Single Persistent Universal Video Embed Iframe — NEVER unmounts on internal navigation */}
      {canRenderPersistentEmbed && activeEmbed && activeEmbed.embedUrl && (
        <div
          ref={dockedFrameBoxRef}
          className={
            nativePipActive
              ? 'fixed inset-0 z-[100] bg-black flex flex-col'
              : isFloatingEmbed
                ? `fixed end-2 md:end-4 z-40 rounded-2xl overflow-hidden bg-black border border-emerald-500/40 shadow-2xl flex flex-col ${
                    showMiniPlayer ? 'bottom-36 md:bottom-24' : 'bottom-16 md:bottom-4'
                  } ${
                    activeEmbed.aspectRatio === '9:16'
                      ? 'w-[175px] sm:w-[210px]'
                      : 'w-[280px] sm:w-[340px]'
                  }`
                : 'fixed z-20 rounded-xl overflow-hidden bg-black border border-slate-300 dark:border-slate-700'
          }
          style={
            !nativePipActive && !isFloatingEmbed
              ? { top: 0, left: 0, width: 0, height: 0, visibility: 'hidden' }
              : undefined
          }
          role="region"
          aria-label="Persistent Universal Video Player"
        >
          {isFloatingEmbed && (
            <div className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 bg-[#111B21] text-white border-b border-slate-700">
              <span className="text-[10px] font-semibold truncate">
                {formatPlatformLabel(activeEmbed.platform, activeEmbed.kind)}
              </span>
              <div className="flex items-center gap-0.5 shrink-0">
                {isEmbedPipSupported && (
                  <button
                    type="button"
                    onClick={requestEmbedPip}
                    className="p-1 rounded hover:bg-slate-700"
                    title="Picture-in-Picture"
                    aria-label="Enter Picture-in-Picture"
                  >
                    <PictureInPicture2 className="w-3.5 h-3.5" />
                  </button>
                )}
                <a
                  href={activeEmbed.canonicalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="p-1 rounded hover:bg-slate-700"
                  title="Open Original Video"
                  aria-label="Open original video"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
                <button
                  type="button"
                  onClick={onNavigateToMusic}
                  className="p-1 rounded hover:bg-slate-700"
                  title="Open WAQAS Music Player"
                  aria-label="Expand video player"
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={closeUniversalEmbed}
                  className="p-1 rounded hover:bg-rose-600/80"
                  title="Close video"
                  aria-label="Close video player"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          <div
            className={
              isFloatingEmbed
                ? activeEmbed.aspectRatio === '9:16'
                  ? 'w-full aspect-[9/16]'
                  : 'w-full aspect-video'
                : 'w-full h-full flex-1'
            }
          >
            <iframe
              key={activeEmbed.embedUrl}
              src={activeEmbed.embedUrl}
              title={activeEmbed.title || formatPlatformLabel(activeEmbed.platform, activeEmbed.kind)}
              className="w-full h-full border-0"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture; web-share"
              referrerPolicy="strict-origin-when-cross-origin"
              allowFullScreen
              onError={() => setEmbedIframeFailed(true)}
            />
          </div>
        </div>
      )}
    </MusicPlayerContext.Provider>
  );
};
