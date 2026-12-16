import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Captions,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FastForward,
  FileVideo,
  Gauge,
  Headphones,
  Loader2,
  Lock,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scaling,
  Smartphone,
  Sun,
  Unlock,
  Upload,
  Volume2,
  VolumeX,
  Wand2,
  X,
} from 'lucide-react';
import { Language } from '../types/chat';
import {
  AudioChannelMode,
  DetectedAudioTrackInfo,
  SubtitleTrackItem,
  VideoFitMode,
  VideoFormatInspection,
  VideoLibraryItem,
  VideoOrientationPref,
  VideoPlayerSettings,
} from '../types/videoPlayer';
import {
  classifyVideoQualityTier,
  describeMediaError,
  inspectVideoFormat,
  VIDEO_PICKER_ACCEPT,
} from '../lib/videoCodecUtils';
import { findActiveSubtitleText, parseExternalSubtitleFile } from '../lib/videoSubtitleUtils';
import {
  importVideoFiles,
  registerSessionVideoFile,
  resolvePlayableVideoSource,
  saveLibraryVideo,
  updatePlaybackProgress,
} from '../lib/videoLibraryStore';
import {
  ConversionOutputFormat,
  ConversionQualityPreset,
  convertPlayableVideoLocally,
  getConversionCapabilities,
} from '../lib/videoTranscoder';

interface WaqasVideoPlaybackModalProps {
  video: VideoLibraryItem;
  playlistQueue?: VideoLibraryItem[];
  settings: VideoPlayerSettings;
  language: Language;
  onClose: () => void;
  onVideoUpdated: () => void;
  onSelectVideo: (nextItem: VideoLibraryItem) => void;
  onSettingsChange?: (next: VideoPlayerSettings) => void;
}

type ActiveDrawer = 'none' | 'subtitles' | 'audio' | 'tools';

interface AudioTrackLike {
  id?: string;
  label?: string;
  language?: string;
  kind?: string;
  enabled: boolean;
}

interface AudioTrackListLike {
  length: number;
  [index: number]: AudioTrackLike;
}

const SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const WaqasVideoPlaybackModal: React.FC<WaqasVideoPlaybackModalProps> = ({
  video,
  playlistQueue,
  settings,
  language,
  onClose,
  onVideoUpdated,
  onSelectVideo,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const relinkInputRef = useRef<HTMLInputElement | null>(null);
  const subtitleInputRef = useRef<HTMLInputElement | null>(null);

  // Playback source state
  const [sourceUrl, setSourceUrl] = useState<string>('');
  const [sourceRevoke, setSourceRevoke] = useState<boolean>(false);
  const [isOfflineReady, setIsOfflineReady] = useState<boolean>(true);
  const [sourceLoading, setSourceLoading] = useState<boolean>(true);
  const [sourceError, setSourceError] = useState<{ needsReselect?: boolean; reason: string } | null>(
    null
  );
  const [inspection, setInspection] = useState<VideoFormatInspection | null>(null);
  const [mediaErrorMsg, setMediaErrorMsg] = useState<string>('');

  // Transport state
  const [playing, setPlaying] = useState<boolean>(false);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(video.durationSec || 0);
  const [videoDims, setVideoDims] = useState<{ w: number; h: number }>({
    w: video.width || 0,
    h: video.height || 0,
  });
  const [volume, setVolume] = useState<number>(1);
  const [muted, setMuted] = useState<boolean>(false);
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(settings.defaultSpeed || 1);
  const [fitMode, setFitMode] = useState<VideoFitMode>(settings.defaultFitMode || 'fit');
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [brightness, setBrightness] = useState<number>(1);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [orientationPref, setOrientationPref] = useState<VideoOrientationPref>(
    settings.defaultOrientation || 'auto'
  );
  const [locked, setLocked] = useState<boolean>(false);
  const [controlsVisible, setControlsVisible] = useState<boolean>(true);
  const [activeDrawer, setActiveDrawer] = useState<ActiveDrawer>('none');
  const [resumeBannerSec, setResumeBannerSec] = useState<number | null>(null);
  const [statusNotice, setStatusNotice] = useState<string>('');
  const [hudOverlay, setHudOverlay] = useState<{
    label: string;
    detail?: string;
    icon: 'brightness' | 'volume' | 'seek' | 'speed' | 'play' | 'pause' | 'zoom';
  } | null>(null);

  // Subtitles state
  const [subEnabled, setSubEnabled] = useState<boolean>(settings.subtitleSettings.enabled);
  const [subTracks, setSubTracks] = useState<SubtitleTrackItem[]>([]);
  const [selectedSubId, setSelectedSubId] = useState<string>('');
  const [subError, setSubError] = useState<string>('');
  const [subFontSize, setSubFontSize] = useState<number>(settings.subtitleSettings.fontSizePx);
  const [subColor, setSubColor] = useState<string>(settings.subtitleSettings.color);
  const [subBgOpacity, setSubBgOpacity] = useState<number>(
    settings.subtitleSettings.backgroundOpacity
  );
  const [subBottomPct, setSubBottomPct] = useState<number>(
    settings.subtitleSettings.bottomOffsetPct
  );
  const [subSyncMs, setSubSyncMs] = useState<number>(settings.subtitleSettings.syncOffsetMs);
  const [embeddedCueText, setEmbeddedCueText] = useState<string>('');

  // Audio state
  const [detectedAudioTracks, setDetectedAudioTracks] = useState<DetectedAudioTrackInfo[]>([]);
  const [audioDelayMs, setAudioDelayMs] = useState<number>(
    Math.max(0, settings.audioSettings.delayMs || 0)
  );
  const [audioChannelMode, setAudioChannelMode] = useState<AudioChannelMode>(
    settings.audioSettings.channelMode || 'original'
  );
  const audioGraphRef = useRef<{
    ctx: AudioContext;
    delayNode: DelayNode;
    gainNode: GainNode;
    sourceEl: HTMLMediaElement;
  } | null>(null);

  // Converter state
  const conversionCaps = useMemo(() => getConversionCapabilities(), []);
  const [convFormat, setConvFormat] = useState<ConversionOutputFormat>(
    conversionCaps.supportedFormats[0]?.id || 'webm-vp9'
  );
  const [convQuality, setConvQuality] = useState<ConversionQualityPreset>('720p');
  const [converting, setConverting] = useState<boolean>(false);
  const [convProgress, setConvProgress] = useState<{ pct: number; text: string }>({
    pct: 0,
    text: '',
  });
  const [convResultMsg, setConvResultMsg] = useState<string>('');
  const [convErrorMsg, setConvErrorMsg] = useState<string>('');
  const convAbortRef = useRef<AbortController | null>(null);

  // Gesture refs
  const hideTimerRef = useRef<number | null>(null);
  const hudTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const historyRecordedForIdRef = useRef<string | null>(null);
  const lastSavedPosAtRef = useRef<number>(0);

  const gestureRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    startTimeMs: number;
    mode: 'none' | 'seek' | 'brightness' | 'volume' | 'longpress';
    startVideoTime: number;
    startBrightness: number;
    startVolume: number;
    previewSeekTime: number;
    prevSpeed: number;
    longPressTimer: number | null;
    suppressNextClick: boolean;
  }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    startTimeMs: 0,
    mode: 'none',
    startVideoTime: 0,
    startBrightness: 1,
    startVolume: 1,
    previewSeekTime: 0,
    prevSpeed: 1,
    longPressTimer: null,
    suppressNextClick: false,
  });
  const lastTapRef = useRef<{ timeMs: number; x: number; timer: number | null }>({
    timeMs: 0,
    x: 0,
    timer: null,
  });
  const pinchRef = useRef<{ initialDist: number; initialScale: number } | null>(null);

  const showNotice = useCallback((msg: string) => {
    setStatusNotice(msg);
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setStatusNotice(''), 3500);
  }, []);

  const showHud = useCallback(
    (
      icon: 'brightness' | 'volume' | 'seek' | 'speed' | 'play' | 'pause' | 'zoom',
      label: string,
      detail?: string
    ) => {
      setHudOverlay({ icon, label, detail });
      if (hudTimerRef.current) window.clearTimeout(hudTimerRef.current);
      hudTimerRef.current = window.setTimeout(() => setHudOverlay(null), 950);
    },
    []
  );

  const scheduleControlsHide = useCallback(() => {
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    if (!playing || activeDrawer !== 'none' || locked) return;
    hideTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false);
    }, 3200);
  }, [playing, activeDrawer, locked]);

  useEffect(() => {
    scheduleControlsHide();
    return () => {
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    };
  }, [scheduleControlsHide, controlsVisible]);

  // Queue helpers
  const queueIndex = useMemo(() => {
    if (!playlistQueue || playlistQueue.length === 0) return -1;
    return playlistQueue.findIndex((item) => item.id === video.id);
  }, [playlistQueue, video.id]);

  const prevVideo =
    playlistQueue && queueIndex > 0 ? playlistQueue[queueIndex - 1] : null;
  const nextVideo =
    playlistQueue && queueIndex >= 0 && queueIndex < playlistQueue.length - 1
      ? playlistQueue[queueIndex + 1]
      : null;

  // Load playable URL + format inspection whenever `video.id` changes
  const loadVideoSource = useCallback(async () => {
    setSourceLoading(true);
    setSourceError(null);
    setMediaErrorMsg('');
    setEmbeddedCueText('');
    setSubTracks([]);
    setSelectedSubId('');
    setDetectedAudioTracks([]);
    setCurrentTime(0);
    setDuration(video.durationSec || 0);
    setVideoDims({ w: video.width || 0, h: video.height || 0 });
    historyRecordedForIdRef.current = null;

    const resolved = await resolvePlayableVideoSource(video);
    if (!resolved.ok) {
      setSourceUrl('');
      setSourceRevoke(false);
      setSourceError({
        needsReselect: resolved.needsReselect,
        reason: resolved.reason,
      });
      const fallbackInspect = await inspectVideoFormat({
        fileName: video.fileName,
        mimeType: video.mimeType,
        width: video.width,
        height: video.height,
      });
      setInspection(fallbackInspect);
      setSourceLoading(false);
      return;
    }

    setSourceUrl(resolved.url);
    setSourceRevoke(resolved.revokeOnCleanup);
    setIsOfflineReady(resolved.isOfflineReady);

    const inspect = await inspectVideoFormat({
      blob: resolved.blob,
      fileName: video.fileName,
      mimeType: resolved.blob?.type || video.mimeType,
      width: video.width,
      height: video.height,
    });
    setInspection(inspect);
    setSourceLoading(false);
  }, [video]);

  useEffect(() => {
    void loadVideoSource();
  }, [loadVideoSource]);

  // Cleanup object URL on change/unmount
  useEffect(() => {
    return () => {
      if (sourceRevoke && sourceUrl) {
        URL.revokeObjectURL(sourceUrl);
      }
    };
  }, [sourceRevoke, sourceUrl]);

  // Persist current playback position cleanly
  const persistProgress = useCallback(
    async (recordHistory = false) => {
      const v = videoRef.current;
      const pos = v ? v.currentTime : currentTime;
      const dur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : duration;
      const w = v && v.videoWidth > 0 ? v.videoWidth : videoDims.w;
      const h = v && v.videoHeight > 0 ? v.videoHeight : videoDims.h;
      await updatePlaybackProgress({
        videoId: video.id,
        positionSec: pos,
        durationSec: dur,
        width: w,
        height: h,
        recordHistory,
      }).catch(() => {});
      onVideoUpdated();
    },
    [video.id, currentTime, duration, videoDims.w, videoDims.h, onVideoUpdated]
  );

  useEffect(() => {
    return () => {
      const v = videoRef.current;
      if (v && Number.isFinite(v.currentTime) && v.currentTime > 0) {
        const dur = Number.isFinite(v.duration) ? v.duration : duration;
        void updatePlaybackProgress({
          videoId: video.id,
          positionSec: v.currentTime,
          durationSec: dur,
          width: v.videoWidth || videoDims.w,
          height: v.videoHeight || videoDims.h,
        }).then(() => onVideoUpdated());
      }
      if (audioGraphRef.current) {
        audioGraphRef.current.ctx.close().catch(() => {});
        audioGraphRef.current = null;
      }
      convAbortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video.id]);

  // Web Audio delay & channel mode setup (lazy-attached when user enables delay > 0 or mono/stereo)
  const ensureAudioGraph = useCallback(
    (delayMsVal: number, modeVal: AudioChannelMode) => {
      const v = videoRef.current;
      if (!v) return;
      // Only attach Web Audio node when user actively modifies delay or channel mode,
      // and avoid attaching onto cross-origin remote streams unless crossOrigin is supported.
      const needsGraph = delayMsVal > 0 || modeVal !== 'original';
      if (!needsGraph && !audioGraphRef.current) return;

      if (!audioGraphRef.current) {
        try {
          const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
          const ctx = new AudioCtx();
          const sourceNode = ctx.createMediaElementSource(v);
          const delayNode = ctx.createDelay(2.0);
          const gainNode = ctx.createGain();
          sourceNode.connect(delayNode);
          delayNode.connect(gainNode);
          gainNode.connect(ctx.destination);
          audioGraphRef.current = { ctx, delayNode, gainNode, sourceEl: v };
        } catch {
          showNotice('Audio delay/channel processing is unavailable for this remote stream due to CORS rules.');
          return;
        }
      }

      const graph = audioGraphRef.current;
      if (graph.ctx.state === 'suspended') {
        graph.ctx.resume().catch(() => {});
      }
      graph.delayNode.delayTime.value = Math.max(0, Math.min(1.5, delayMsVal / 1000));
      if (modeVal === 'mono') {
        graph.ctx.destination.channelCount = 1;
        graph.gainNode.channelCount = 1;
        graph.gainNode.channelCountMode = 'explicit';
      } else {
        const maxCh = Math.min(2, graph.ctx.destination.maxChannelCount || 2);
        graph.ctx.destination.channelCount = maxCh;
        graph.gainNode.channelCount = maxCh;
        graph.gainNode.channelCountMode = modeVal === 'stereo' ? 'explicit' : 'max';
      }
    },
    [showNotice]
  );

  useEffect(() => {
    if (audioDelayMs > 0 || audioChannelMode !== 'original' || audioGraphRef.current) {
      ensureAudioGraph(audioDelayMs, audioChannelMode);
    }
  }, [audioDelayMs, audioChannelMode, ensureAudioGraph]);

  // Apply playbackRate & volume directly
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = playbackSpeed;
  }, [playbackSpeed]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = volume;
    v.muted = muted;
  }, [volume, muted]);

  // Fullscreen listener
  useEffect(() => {
    const onFs = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // Keyboard shortcuts for desktop accessibility
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }
      if (e.key === 'Escape') {
        if (activeDrawer !== 'none') {
          setActiveDrawer('none');
        } else if (!document.fullscreenElement) {
          onClose();
        }
        return;
      }
      if (locked) return;
      const v = videoRef.current;
      if (!v) return;
      if (e.key === ' ' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (v.paused) {
          void v.play().catch(() => {});
        } else {
          v.pause();
        }
      } else if (e.key === 'ArrowRight' || e.key.toLowerCase() === 'l') {
        e.preventDefault();
        const next = Math.min(v.duration || 0, v.currentTime + 10);
        v.currentTime = next;
        setCurrentTime(next);
        showHud('seek', '+10s', formatClock(next));
      } else if (e.key === 'ArrowLeft' || e.key.toLowerCase() === 'j') {
        e.preventDefault();
        const next = Math.max(0, v.currentTime - 10);
        v.currentTime = next;
        setCurrentTime(next);
        showHud('seek', '-10s', formatClock(next));
      } else if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setMuted((prev) => !prev);
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        void toggleFullscreen();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locked, activeDrawer, onClose]);

  const togglePlayPause = useCallback(() => {
    const v = videoRef.current;
    if (!v || !sourceUrl) return;
    if (v.paused) {
      v.play()
        .then(() => {
          showHud('play', 'Playing');
        })
        .catch(() => {
          showNotice('Tap play again to start playback.');
        });
    } else {
      v.pause();
      showHud('pause', 'Paused');
    }
  }, [sourceUrl, showHud, showNotice]);

  const seekBy = useCallback(
    (deltaSec: number) => {
      const v = videoRef.current;
      if (!v) return;
      const dur = Number.isFinite(v.duration) ? v.duration : duration;
      const next = Math.max(0, Math.min(dur || 0, v.currentTime + deltaSec));
      v.currentTime = next;
      setCurrentTime(next);
      showHud(
        'seek',
        `${deltaSec >= 0 ? '+' : ''}${Math.round(deltaSec)}s`,
        formatClock(next)
      );
    },
    [duration, showHud]
  );

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    if (!el) return;
    try {
      if (!document.fullscreenElement) {
        await el.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      showNotice('Fullscreen is blocked by this browser view.');
    }
  }, [showNotice]);

  const toggleOrientation = useCallback(async () => {
    const nextPref: VideoOrientationPref =
      orientationPref === 'auto'
        ? 'landscape'
        : orientationPref === 'landscape'
          ? 'portrait'
          : 'auto';
    setOrientationPref(nextPref);
    const orient = screen.orientation as unknown as {
      lock?: (mode: string) => Promise<void>;
      unlock?: () => void;
    };
    if (!orient || typeof orient.lock !== 'function') {
      showNotice('Screen orientation lock API is not supported on this desktop/browser.');
      return;
    }
    try {
      if (nextPref === 'auto') {
        orient.unlock?.();
        showNotice('Screen orientation set to Auto');
      } else {
        await orient.lock(nextPref);
        showNotice(`Locked to ${nextPref}`);
      }
    } catch {
      showNotice('Orientation lock usually requires Fullscreen on supported mobile browsers.');
    }
  }, [orientationPref, showNotice]);

  const togglePictureInPicture = useCallback(async () => {
    const v = videoRef.current;
    if (!v) return;
    if (!('pictureInPictureEnabled' in document) || !document.pictureInPictureEnabled) {
      showNotice('Picture-in-Picture is not supported by this browser.');
      return;
    }
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await v.requestPictureInPicture();
      }
    } catch {
      showNotice('Could not enter Picture-in-Picture (ensure video metadata loaded).');
    }
  }, [showNotice]);

  // Media Session API for lock-screen / headphone controls & background continuity
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: video.title,
        artist: 'WAQAS VIDEO PLAYER',
        album: video.folderName || 'Connect Without Limits',
        artwork: video.thumbnailDataUrl
          ? [{ src: video.thumbnailDataUrl, sizes: '320x180', type: 'image/jpeg' }]
          : [],
      });
      navigator.mediaSession.setActionHandler('play', () => {
        videoRef.current?.play().catch(() => {});
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        videoRef.current?.pause();
      });
      navigator.mediaSession.setActionHandler('seekbackward', () => seekBy(-10));
      navigator.mediaSession.setActionHandler('seekforward', () => seekBy(10));
      navigator.mediaSession.setActionHandler('previoustrack', prevVideo ? () => onSelectVideo(prevVideo) : null);
      navigator.mediaSession.setActionHandler('nexttrack', nextVideo ? () => onSelectVideo(nextVideo) : null);
    } catch {
      // ignore on unsupported browsers
    }
  }, [video.title, video.folderName, video.thumbnailDataUrl, prevVideo, nextVideo, onSelectVideo, seekBy]);

  // Inspect video metadata, embedded tracks, and capture missing thumbnail
  const handleLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    const dur = Number.isFinite(v.duration) ? v.duration : 0;
    const w = v.videoWidth || 0;
    const h = v.videoHeight || 0;
    setDuration(dur);
    setVideoDims({ w, h });
    v.playbackRate = playbackSpeed;

    // Resume position
    if (
      settings.continueWatchingEnabled &&
      video.lastPositionSec > 4 &&
      dur > 10 &&
      video.lastPositionSec < dur - 4
    ) {
      v.currentTime = video.lastPositionSec;
      setCurrentTime(video.lastPositionSec);
      setResumeBannerSec(video.lastPositionSec);
      window.setTimeout(() => setResumeBannerSec(null), 5000);
    }

    // Record history entry once per open
    if (historyRecordedForIdRef.current !== video.id) {
      historyRecordedForIdRef.current = video.id;
      void updatePlaybackProgress({
        videoId: video.id,
        positionSec: v.currentTime || 0,
        durationSec: dur,
        width: w,
        height: h,
        recordHistory: true,
      }).then(() => onVideoUpdated());
    }

    // Update quality metadata if previously unknown (e.g. synced remote/share video)
    if (
      (video.width === 0 && w > 0) ||
      (video.durationSec === 0 && dur > 0)
    ) {
      void saveLibraryVideo({
        ...video,
        width: w || video.width,
        height: h || video.height,
        durationSec: dur || video.durationSec,
        qualityLabel: classifyVideoQualityTier(w || video.width, h || video.height),
      }).then(() => onVideoUpdated());
    }

    // Embedded TextTracks
    const detectedEmbeddedSubs: SubtitleTrackItem[] = [];
    for (let i = 0; i < v.textTracks.length; i += 1) {
      const tr = v.textTracks[i];
      tr.mode = 'hidden';
      detectedEmbeddedSubs.push({
        id: `emb_${i}`,
        label: tr.label || `Embedded Track ${i + 1}`,
        language: tr.language || 'und',
        format: 'embedded',
        source: 'embedded',
        cues: [],
        trackIndex: i,
      });
    }
    if (detectedEmbeddedSubs.length > 0) {
      setSubTracks((prev) => {
        const extOnly = prev.filter((p) => p.source === 'external');
        return [...extOnly, ...detectedEmbeddedSubs];
      });
      setSelectedSubId((prev) => prev || detectedEmbeddedSubs[0].id);
    }

    // Embedded AudioTracks (supported natively in Safari / selected Chromium builds)
    const rawAudioTracks = (v as unknown as { audioTracks?: AudioTrackListLike }).audioTracks;
    if (rawAudioTracks && rawAudioTracks.length > 0) {
      const list: DetectedAudioTrackInfo[] = [];
      for (let i = 0; i < rawAudioTracks.length; i += 1) {
        const at = rawAudioTracks[i];
        list.push({
          id: at.id || `atrack_${i}`,
          label: at.label || `Audio Track ${i + 1}`,
          language: at.language || 'und',
          kind: at.kind || 'main',
          enabled: at.enabled,
        });
      }
      setDetectedAudioTracks(list);
    }

    // Auto-start playback safely
    v.play()
      .then(() => {
        setPlaying(true);
      })
      .catch(() => {
        setPlaying(false);
        setControlsVisible(true);
      });
  };

  // Update active embedded cue text whenever time advances
  const activeSubTrack = useMemo(
    () => subTracks.find((t) => t.id === selectedSubId) || null,
    [subTracks, selectedSubId]
  );

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !activeSubTrack || activeSubTrack.source !== 'embedded') {
      setEmbeddedCueText('');
      return;
    }
    const idx = activeSubTrack.trackIndex ?? -1;
    const tr = idx >= 0 ? v.textTracks[idx] : null;
    if (!tr) return;
    tr.mode = 'hidden';
    const onCueChange = () => {
      const active = tr.activeCues;
      if (!active || active.length === 0) {
        setEmbeddedCueText('');
        return;
      }
      const lines: string[] = [];
      for (let i = 0; i < active.length; i += 1) {
        const cueObj = active[i] as unknown as { text?: string };
        if (cueObj.text) lines.push(cueObj.text);
      }
      setEmbeddedCueText(lines.join('\n'));
    };
    tr.addEventListener('cuechange', onCueChange);
    return () => {
      tr.removeEventListener('cuechange', onCueChange);
    };
  }, [activeSubTrack]);

  const activeSubtitleDisplay = useMemo(() => {
    if (!subEnabled || !activeSubTrack) return '';
    if (activeSubTrack.source === 'embedded') return embeddedCueText;
    return findActiveSubtitleText(activeSubTrack, currentTime, subSyncMs);
  }, [subEnabled, activeSubTrack, embeddedCueText, currentTime, subSyncMs]);

  const handleTimeUpdate = () => {
    const v = videoRef.current;
    if (!v) return;
    setCurrentTime(v.currentTime);
    const now = Date.now();
    if (now - lastSavedPosAtRef.current > 4000) {
      lastSavedPosAtRef.current = now;
      void persistProgress(false);
    }
  };

  const handleVideoEnded = () => {
    setPlaying(false);
    setControlsVisible(true);
    void persistProgress(false);
    if (nextVideo) {
      showNotice(`Playing next: ${nextVideo.title}`);
      onSelectVideo(nextVideo);
    }
  };

  const handleVideoError = () => {
    const v = videoRef.current;
    const msg = describeMediaError(v?.error || null, inspection);
    setMediaErrorMsg(msg);
    setPlaying(false);
    setControlsVisible(true);
  };

  const handleRelinkFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    registerSessionVideoFile(video.id, file);
    await loadVideoSource();
    showNotice('File relinked successfully.');
  };

  const handleSubtitleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setSubError('');
    const parsed = await parseExternalSubtitleFile(file);
    if (parsed.format === 'unsupported') {
      setSubError(parsed.errorReason || 'Subtitle file is not supported.');
      return;
    }
    setSubTracks((prev) => [parsed, ...prev]);
    setSelectedSubId(parsed.id);
    setSubEnabled(true);
    showNotice(`Loaded subtitle: ${parsed.label}`);
  };

  const handleSelectAudioTrack = (trackId: string) => {
    const v = videoRef.current;
    const rawAudioTracks = (v as unknown as { audioTracks?: AudioTrackListLike } | null)?.audioTracks;
    if (!rawAudioTracks) return;
    const nextList: DetectedAudioTrackInfo[] = [];
    for (let i = 0; i < rawAudioTracks.length; i += 1) {
      const at = rawAudioTracks[i];
      const id = at.id || `atrack_${i}`;
      at.enabled = id === trackId;
      nextList.push({
        id,
        label: at.label || `Audio Track ${i + 1}`,
        language: at.language || 'und',
        kind: at.kind || 'main',
        enabled: at.enabled,
      });
    }
    setDetectedAudioTracks(nextList);
  };

  // Start real local conversion
  const handleStartConversion = async () => {
    if (!sourceUrl || converting) return;
    setConvErrorMsg('');
    setConvResultMsg('');
    setConverting(true);
    setConvProgress({ pct: 1, text: 'Preparing local decoder...' });
    const controller = new AbortController();
    convAbortRef.current = controller;

    // Pause active playback during conversion so hardware decoder isn't contended
    videoRef.current?.pause();

    try {
      const res = await convertPlayableVideoLocally({
        sourceUrl,
        sourceFileName: video.fileName,
        inspection,
        format: convFormat,
        quality: convQuality,
        onProgress: (pct, text) => setConvProgress({ pct, text }),
        signal: controller.signal,
      });

      const imported = await importVideoFiles({
        files: [res.file],
        folderNames: ['WAQAS Converted'],
        origin: 'converted',
      });
      onVideoUpdated();
      setConvResultMsg(
        `Saved converted video "${res.file.name}" (${(res.file.size / (1024 * 1024)).toFixed(1)} MB) to All Videos.`
      );
      if (imported.added[0]) {
        showNotice(`Converted & saved: ${imported.added[0].title}`);
      }
    } catch (err) {
      setConvErrorMsg(err instanceof Error ? err.message : 'Conversion failed.');
    } finally {
      setConverting(false);
      convAbortRef.current = null;
    }
  };

  // Touch & Pointer Gestures on video surface
  const isControlEvent = (target: EventTarget | null): boolean => {
    if (!(target instanceof HTMLElement)) return false;
    return Boolean(target.closest('[data-player-control="true"]'));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isControlEvent(e.target)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    if (locked) {
      setControlsVisible(true);
      return;
    }

    const g = gestureRef.current;
    if (g.longPressTimer) window.clearTimeout(g.longPressTimer);

    g.active = true;
    g.pointerId = e.pointerId;
    g.startX = e.clientX;
    g.startY = e.clientY;
    g.startTimeMs = Date.now();
    g.mode = 'none';
    g.startVideoTime = videoRef.current?.currentTime || currentTime;
    g.startBrightness = brightness;
    g.startVolume = volume;
    g.previewSeekTime = g.startVideoTime;
    g.prevSpeed = playbackSpeed;
    g.suppressNextClick = false;

    if (settings.gesturesEnabled) {
      g.longPressTimer = window.setTimeout(() => {
        if (!g.active || g.mode !== 'none' || pinchRef.current) return;
        g.mode = 'longpress';
        g.suppressNextClick = true;
        if (videoRef.current) {
          videoRef.current.playbackRate = 2;
        }
        showHud('speed', '2x Speed', 'Hold to fast-forward');
      }, 450);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g.active || g.pointerId !== e.pointerId || locked || !settings.gesturesEnabled || pinchRef.current) {
      return;
    }
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    const rect = containerRef.current?.getBoundingClientRect();
    const width = rect?.width || 360;
    const height = rect?.height || 640;

    if (g.mode === 'none') {
      if (Math.abs(dx) < 16 && Math.abs(dy) < 16) return;
      if (g.longPressTimer) {
        window.clearTimeout(g.longPressTimer);
        g.longPressTimer = null;
      }
      g.suppressNextClick = true;
      if (Math.abs(dx) > Math.abs(dy)) {
        g.mode = 'seek';
      } else {
        const onLeftHalf = g.startX - (rect?.left || 0) < width / 2;
        if (onLeftHalf && settings.brightnessGestureEnabled) {
          g.mode = 'brightness';
        } else if (!onLeftHalf && settings.volumeGestureEnabled) {
          g.mode = 'volume';
        }
      }
    }

    if (g.mode === 'seek') {
      const span = Math.min(180, Math.max(45, duration || 60));
      const deltaSec = (dx / width) * span;
      const target = Math.max(0, Math.min(duration || 0, g.startVideoTime + deltaSec));
      g.previewSeekTime = target;
      const diff = Math.round(target - g.startVideoTime);
      showHud('seek', formatClock(target), `${diff >= 0 ? '+' : ''}${diff}s`);
    } else if (g.mode === 'brightness') {
      const nextB = Math.max(0.3, Math.min(1.5, g.startBrightness + (-dy / (height * 0.65))));
      setBrightness(nextB);
      showHud('brightness', `${Math.round((nextB / 1.5) * 100)}%`, 'Screen Brightness');
    } else if (g.mode === 'volume') {
      const nextV = Math.max(0, Math.min(1, g.startVolume + (-dy / (height * 0.65))));
      setVolume(nextV);
      if (nextV > 0 && muted) setMuted(false);
      showHud('volume', `${Math.round(nextV * 100)}%`, 'Volume');
    }
  };

  const handlePointerUpOrCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g.active || g.pointerId !== e.pointerId) return;
    if (g.longPressTimer) {
      window.clearTimeout(g.longPressTimer);
      g.longPressTimer = null;
    }
    if (g.mode === 'seek' && videoRef.current) {
      videoRef.current.currentTime = g.previewSeekTime;
      setCurrentTime(g.previewSeekTime);
    } else if (g.mode === 'longpress' && videoRef.current) {
      videoRef.current.playbackRate = g.prevSpeed;
    }
    g.active = false;
    g.mode = 'none';
  };

  const handleSurfaceClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isControlEvent(e.target)) return;
    if (gestureRef.current.suppressNextClick) {
      gestureRef.current.suppressNextClick = false;
      return;
    }
    if (activeDrawer !== 'none') {
      setActiveDrawer('none');
      return;
    }
    if (locked) {
      setControlsVisible((v) => !v);
      return;
    }

    if (!settings.gesturesEnabled) {
      setControlsVisible((v) => !v);
      return;
    }

    const now = Date.now();
    const rect = containerRef.current?.getBoundingClientRect();
    const relX = rect ? (e.clientX - rect.left) / Math.max(1, rect.width) : 0.5;
    const prev = lastTapRef.current;

    if (now - prev.timeMs < 260) {
      if (prev.timer) window.clearTimeout(prev.timer);
      lastTapRef.current = { timeMs: 0, x: 0, timer: null };
      if (relX < 0.35) {
        seekBy(-10);
      } else if (relX > 0.65) {
        seekBy(10);
      } else {
        togglePlayPause();
      }
    } else {
      const timer = window.setTimeout(() => {
        setControlsVisible((v) => !v);
        lastTapRef.current.timer = null;
      }, 240);
      lastTapRef.current = { timeMs: now, x: e.clientX, timer };
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (locked || !settings.gesturesEnabled || isControlEvent(e.target)) return;
    if (e.touches.length === 2) {
      if (gestureRef.current.longPressTimer) {
        window.clearTimeout(gestureRef.current.longPressTimer);
        gestureRef.current.longPressTimer = null;
      }
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchRef.current = {
        initialDist: Math.hypot(dx, dy) || 1,
        initialScale: zoomScale,
      };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (locked || !settings.gesturesEnabled || !pinchRef.current || e.touches.length !== 2) return;
    const dx = e.touches[0].clientX - e.touches[1].clientX;
    const dy = e.touches[0].clientY - e.touches[1].clientY;
    const dist = Math.hypot(dx, dy);
    const nextScale = Math.max(
      1,
      Math.min(3, pinchRef.current.initialScale * (dist / pinchRef.current.initialDist))
    );
    setZoomScale(nextScale);
    showHud('zoom', `${nextScale.toFixed(1)}x`, 'Pinch Zoom');
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2) {
      pinchRef.current = null;
    }
  };

  const qualityTier = classifyVideoQualityTier(videoDims.w, videoDims.h);
  const videoFitClass =
    fitMode === 'crop'
      ? 'object-cover'
      : fitMode === 'stretch'
        ? 'object-fill'
        : 'object-contain';

  return (
    <div
      ref={containerRef}
      dir="ltr"
      className="fixed inset-0 z-50 bg-black text-white flex flex-col select-none touch-none overflow-hidden"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUpOrCancel}
      onPointerCancel={handlePointerUpOrCancel}
      onClick={handleSurfaceClick}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      {/* Hidden file inputs */}
      <input
        ref={relinkInputRef}
        type="file"
        accept={VIDEO_PICKER_ACCEPT}
        className="hidden"
        onChange={handleRelinkFile}
      />
      <input
        ref={subtitleInputRef}
        type="file"
        accept=".srt,.vtt,.ass,.ssa,.sub,.idx"
        className="hidden"
        onChange={handleSubtitleUpload}
      />

      {/* Video Canvas */}
      <div
        className="relative flex-1 w-full h-full flex items-center justify-center overflow-hidden"
        style={{ filter: `brightness(${brightness})` }}
      >
        {sourceUrl && !mediaErrorMsg && (
          <video
            ref={videoRef}
            src={sourceUrl}
            playsInline
            preload="metadata"
            crossOrigin={sourceUrl.startsWith('http') ? 'anonymous' : undefined}
            className={`w-full h-full ${videoFitClass} transition-transform duration-75`}
            style={{ transform: `scale(${zoomScale})` }}
            onLoadedMetadata={handleLoadedMetadata}
            onTimeUpdate={handleTimeUpdate}
            onPlay={() => setPlaying(true)}
            onPause={() => {
              setPlaying(false);
              void persistProgress(false);
            }}
            onEnded={handleVideoEnded}
            onError={handleVideoError}
          />
        )}

        {/* Loading / Missing Source / MediaError State */}
        {sourceLoading && (
          <div className="flex flex-col items-center gap-3 text-center px-6">
            <Loader2 className="w-8 h-8 animate-spin text-emerald-400" />
            <p className="text-sm font-medium text-slate-200">Loading video stream...</p>
          </div>
        )}

        {!sourceLoading && (sourceError || mediaErrorMsg) && (
          <div
            data-player-control="true"
            className="max-w-lg mx-4 p-6 rounded-2xl bg-slate-900/95 border border-emerald-500/30 text-center space-y-4"
          >
            <div className="w-12 h-12 rounded-2xl bg-amber-500/15 text-amber-400 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div className="space-y-1.5">
              <h3 className="text-base font-bold text-white">
                {sourceError?.needsReselect ? 'Permission / File Relink Needed' : 'Playback Issue'}
              </h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                {mediaErrorMsg || sourceError?.reason}
              </p>
            </div>

            {inspection && (
              <div className="text-[11px] text-slate-400 bg-black/40 rounded-xl p-3 text-left space-y-1">
                <p>
                  <span className="text-slate-300 font-semibold">Container:</span>{' '}
                  {inspection.container.toUpperCase()} ·{' '}
                  <span className="text-slate-300 font-semibold">Video:</span>{' '}
                  {inspection.detectedVideoCodec} ·{' '}
                  <span className="text-slate-300 font-semibold">Audio:</span>{' '}
                  {inspection.detectedAudioCodec}
                </p>
                <p>{inspection.reason}</p>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
              {sourceError?.needsReselect && (
                <button
                  type="button"
                  onClick={() => relinkInputRef.current?.click()}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-2"
                >
                  <Upload className="w-4 h-4" />
                  <span>Relink Video File</span>
                </button>
              )}
              {mediaErrorMsg && (
                <button
                  type="button"
                  onClick={() => setActiveDrawer('tools')}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-2"
                >
                  <Wand2 className="w-4 h-4" />
                  <span>Codec Diagnostics & Converter</span>
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] px-4 py-2 rounded-xl border border-slate-700 text-slate-200 hover:bg-slate-800 text-xs font-semibold"
              >
                Back to Library
              </button>
            </div>
          </div>
        )}

        {/* Active Subtitle Overlay */}
        {activeSubtitleDisplay && !sourceError && !mediaErrorMsg && (
          <div
            className="pointer-events-none absolute left-4 right-4 flex justify-center text-center"
            style={{ bottom: `${subBottomPct}%` }}
          >
            <div
              className="px-3 py-1.5 rounded-lg max-w-2xl whitespace-pre-line font-medium leading-snug shadow"
              style={{
                fontSize: `${subFontSize}px`,
                color: subColor,
                backgroundColor: `rgba(0, 0, 0, ${subBgOpacity})`,
              }}
            >
              {activeSubtitleDisplay}
            </div>
          </div>
        )}

        {/* Gesture HUD */}
        {hudOverlay && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="px-5 py-3.5 rounded-2xl bg-black/75 backdrop-blur-md border border-white/15 flex flex-col items-center gap-1 min-w-[130px]">
              {hudOverlay.icon === 'brightness' && <Sun className="w-6 h-6 text-amber-300" />}
              {hudOverlay.icon === 'volume' && <Volume2 className="w-6 h-6 text-emerald-400" />}
              {hudOverlay.icon === 'seek' && <FastForward className="w-6 h-6 text-emerald-400" />}
              {hudOverlay.icon === 'speed' && <Gauge className="w-6 h-6 text-emerald-400" />}
              {hudOverlay.icon === 'zoom' && <Scaling className="w-6 h-6 text-emerald-400" />}
              {hudOverlay.icon === 'play' && <Play className="w-6 h-6 text-emerald-400" />}
              {hudOverlay.icon === 'pause' && <Pause className="w-6 h-6 text-slate-200" />}
              <span className="text-base font-bold tabular-nums">{hudOverlay.label}</span>
              {hudOverlay.detail && (
                <span className="text-[11px] text-slate-300">{hudOverlay.detail}</span>
              )}
            </div>
          </div>
        )}

        {/* Non-blocking Resume Prompt */}
        {resumeBannerSec !== null && (
          <div
            data-player-control="true"
            className="absolute top-20 left-1/2 -translate-x-1/2 z-30 flex items-center gap-3 px-4 py-2 rounded-xl bg-black/80 border border-emerald-500/40 text-xs"
          >
            <span>Resumed from {formatClock(resumeBannerSec)}</span>
            <button
              type="button"
              onClick={() => {
                if (videoRef.current) {
                  videoRef.current.currentTime = 0;
                  setCurrentTime(0);
                }
                setResumeBannerSec(null);
              }}
              className="text-emerald-400 font-semibold hover:underline"
            >
              Start over
            </button>
          </div>
        )}

        {/* Inline Notice Toast */}
        {statusNotice && (
          <div className="pointer-events-none absolute top-16 left-1/2 -translate-x-1/2 z-30 px-4 py-2 rounded-xl bg-black/80 border border-white/15 text-xs text-slate-100 text-center max-w-md">
            {statusNotice}
          </div>
        )}
      </div>

      {/* Lock Screen Unlock Button */}
      {locked && controlsVisible && (
        <div data-player-control="true" className="absolute left-5 top-1/2 -translate-y-1/2 z-30">
          <button
            type="button"
            onClick={() => {
              setLocked(false);
              setControlsVisible(true);
              showNotice('Controls unlocked');
            }}
            className="min-h-[48px] min-w-[48px] px-4 py-3 rounded-2xl bg-black/80 border border-emerald-400/50 text-emerald-300 flex items-center gap-2 shadow-lg"
            title="Unlock controls"
          >
            <Unlock className="w-5 h-5" />
            <span className="text-xs font-semibold">Unlock</span>
          </button>
        </div>
      )}

      {/* Top & Bottom Overlay Controls (hidden when locked or auto-hidden) */}
      {!locked && controlsVisible && (
        <>
          {/* Top Bar */}
          <header
            data-player-control="true"
            className="absolute top-0 left-0 right-0 z-20 bg-gradient-to-b from-black/85 via-black/50 to-transparent px-3 sm:px-5 pt-3 pb-8 flex items-center justify-between gap-3"
          >
            <div className="flex items-center gap-2 min-w-0">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center shrink-0"
                title="Back"
                aria-label="Back to WAQAS VIDEO PLAYER"
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
              <div className="min-w-0">
                <h2 className="text-sm sm:text-base font-semibold truncate">{video.title}</h2>
                <p className="text-[11px] text-slate-300 truncate tabular-nums">
                  {qualityTier !== 'Unknown' ? qualityTier : 'Auto'}
                  {videoDims.w > 0 ? ` (${videoDims.w}×${videoDims.h})` : ''}
                  {inspection ? ` · ${inspection.container.toUpperCase()}` : ''}
                  {` · ${isOfflineReady ? 'Offline Ready' : 'Online Stream'}`}
                  {language === 'ur' ? ' · WAQAS VIDEO PLAYER' : ''}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {zoomScale > 1.05 && (
                <button
                  type="button"
                  onClick={() => setZoomScale(1)}
                  className="min-h-[40px] px-2.5 rounded-xl bg-emerald-600/80 text-white text-xs font-semibold"
                >
                  Reset {zoomScale.toFixed(1)}x
                </button>
              )}
              <button
                type="button"
                onClick={() => setActiveDrawer(activeDrawer === 'subtitles' ? 'none' : 'subtitles')}
                className={`min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center ${
                  activeDrawer === 'subtitles' || subEnabled ? 'text-emerald-400 bg-white/10' : 'hover:bg-white/10'
                }`}
                title="Subtitles"
              >
                <Captions className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={() => setActiveDrawer(activeDrawer === 'audio' ? 'none' : 'audio')}
                className={`min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center ${
                  activeDrawer === 'audio' ? 'text-emerald-400 bg-white/10' : 'hover:bg-white/10'
                }`}
                title="Audio Tracks & Delay"
              >
                <Headphones className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={() => setActiveDrawer(activeDrawer === 'tools' ? 'none' : 'tools')}
                className={`min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center ${
                  activeDrawer === 'tools' ? 'text-emerald-400 bg-white/10' : 'hover:bg-white/10'
                }`}
                title="Codec Info & Local Converter"
              >
                <Wand2 className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={togglePictureInPicture}
                className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center"
                title="Picture in Picture"
              >
                <PictureInPicture2 className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setLocked(true);
                  setActiveDrawer('none');
                }}
                className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center"
                title="Lock Controls"
              >
                <Lock className="w-5 h-5" />
              </button>
            </div>
          </header>

          {/* Bottom Control Bar */}
          <footer
            data-player-control="true"
            className="absolute bottom-0 left-0 right-0 z-20 bg-gradient-to-t from-black/90 via-black/65 to-transparent px-3 sm:px-5 pt-10 pb-4 space-y-2.5"
          >
            {/* Timeline Scrubber */}
            <div className="flex items-center gap-3">
              <span className="text-xs font-mono tabular-nums text-slate-200 w-12 text-right">
                {formatClock(currentTime)}
              </span>
              <input
                type="range"
                min={0}
                max={Math.max(0.1, duration || 0)}
                step={0.1}
                value={Math.min(currentTime, duration || currentTime)}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setCurrentTime(next);
                  if (videoRef.current) videoRef.current.currentTime = next;
                }}
                className="flex-1 accent-emerald-500 h-2 cursor-pointer"
                aria-label="Seek video position"
              />
              <span className="text-xs font-mono tabular-nums text-slate-300 w-12">
                {formatClock(duration)}
              </span>
            </div>

            {/* Action Buttons Row */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 sm:gap-2">
                {prevVideo && (
                  <button
                    type="button"
                    onClick={() => onSelectVideo(prevVideo)}
                    className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center"
                    title={`Previous: ${prevVideo.title}`}
                  >
                    <ChevronLeft className="w-5 h-5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => seekBy(-10)}
                  className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center gap-0.5 text-xs font-semibold"
                  title="Backward 10s"
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>10</span>
                </button>
                <button
                  type="button"
                  onClick={togglePlayPause}
                  className="min-h-[44px] min-w-[44px] rounded-full bg-emerald-600 hover:bg-emerald-500 text-white flex items-center justify-center shadow"
                  title={playing ? 'Pause' : 'Play'}
                >
                  {playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
                </button>
                <button
                  type="button"
                  onClick={() => seekBy(10)}
                  className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center gap-0.5 text-xs font-semibold"
                  title="Forward 10s"
                >
                  <span>10</span>
                  <RotateCw className="w-4 h-4" />
                </button>
                {nextVideo && (
                  <button
                    type="button"
                    onClick={() => onSelectVideo(nextVideo)}
                    className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center"
                    title={`Next: ${nextVideo.title}`}
                  >
                    <ChevronRight className="w-5 h-5" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1.5 sm:gap-2">
                {/* Volume */}
                <div className="hidden sm:flex items-center gap-1.5 bg-white/10 rounded-xl px-2.5 h-10">
                  <button
                    type="button"
                    onClick={() => setMuted((m) => !m)}
                    className="p-1"
                    title={muted ? 'Unmute' : 'Mute'}
                  >
                    {muted || volume === 0 ? (
                      <VolumeX className="w-4 h-4 text-rose-300" />
                    ) : (
                      <Volume2 className="w-4 h-4 text-emerald-300" />
                    )}
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setVolume(val);
                      if (val > 0 && muted) setMuted(false);
                    }}
                    className="w-16 accent-emerald-500 cursor-pointer"
                    aria-label="Volume"
                  />
                </div>

                {/* Speed Cycle */}
                <select
                  value={playbackSpeed}
                  onChange={(e) => setPlaybackSpeed(Number(e.target.value))}
                  className="min-h-[44px] px-2.5 rounded-xl bg-white/10 text-white text-xs font-semibold border border-white/15 focus:outline-none"
                  aria-label="Playback Speed"
                >
                  {SPEED_OPTIONS.map((sp) => (
                    <option key={sp} value={sp} className="bg-slate-900 text-white">
                      {sp}x
                    </option>
                  ))}
                </select>

                {/* Fit Mode */}
                <button
                  type="button"
                  onClick={() =>
                    setFitMode((m) => (m === 'fit' ? 'crop' : m === 'crop' ? 'stretch' : 'fit'))
                  }
                  className="min-h-[44px] px-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold capitalize"
                  title="Display Fit Mode (Fit / Crop / Stretch)"
                >
                  {fitMode}
                </button>

                {/* Orientation */}
                <button
                  type="button"
                  onClick={toggleOrientation}
                  className="min-h-[44px] min-w-[44px] rounded-xl bg-white/10 hover:bg-white/20 flex items-center justify-center"
                  title={`Orientation: ${orientationPref}`}
                >
                  <Smartphone className="w-4 h-4" />
                </button>

                {/* Fullscreen */}
                <button
                  type="button"
                  onClick={toggleFullscreen}
                  className="min-h-[44px] min-w-[44px] rounded-xl bg-white/10 hover:bg-white/20 flex items-center justify-center"
                  title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
                >
                  {isFullscreen ? (
                    <Minimize className="w-4 h-4" />
                  ) : (
                    <Maximize className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>
          </footer>
        </>
      )}

      {/* Side / Bottom Drawer for Subtitles, Audio, Diagnostics & Local Converter */}
      {activeDrawer !== 'none' && (
        <aside
          data-player-control="true"
          className="absolute right-0 top-0 bottom-0 z-30 w-full max-w-sm bg-slate-950/95 backdrop-blur-lg border-l border-white/15 flex flex-col"
        >
          <div className="px-4 py-3.5 border-b border-white/10 flex items-center justify-between">
            <h3 className="text-sm font-bold flex items-center gap-2">
              {activeDrawer === 'subtitles' && (
                <>
                  <Captions className="w-4 h-4 text-emerald-400" />
                  <span>Subtitles (.SRT / .VTT / Embedded)</span>
                </>
              )}
              {activeDrawer === 'audio' && (
                <>
                  <Headphones className="w-4 h-4 text-emerald-400" />
                  <span>Audio Tracks & Sync</span>
                </>
              )}
              {activeDrawer === 'tools' && (
                <>
                  <Wand2 className="w-4 h-4 text-emerald-400" />
                  <span>Codec Info & Local Converter</span>
                </>
              )}
            </h3>
            <button
              type="button"
              onClick={() => setActiveDrawer('none')}
              className="min-h-[40px] min-w-[40px] rounded-xl hover:bg-white/10 flex items-center justify-center"
              aria-label="Close drawer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-5 text-xs">
            {activeDrawer === 'subtitles' && (
              <>
                <div className="flex items-center justify-between p-3 rounded-xl bg-white/5 border border-white/10">
                  <span className="font-semibold">Show Subtitles</span>
                  <button
                    type="button"
                    onClick={() => setSubEnabled((v) => !v)}
                    className={`px-3 py-1.5 rounded-lg font-semibold ${
                      subEnabled ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {subEnabled ? 'On' : 'Off'}
                  </button>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-300">Tracks</span>
                    <button
                      type="button"
                      onClick={() => subtitleInputRef.current?.click()}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold flex items-center gap-1.5"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Load .SRT / .VTT</span>
                    </button>
                  </div>

                  {subError && (
                    <div className="p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-200">
                      {subError}
                    </div>
                  )}

                  {subTracks.length === 0 ? (
                    <p className="text-slate-400 p-3 rounded-xl bg-white/5">
                      No embedded subtitle tracks detected in this stream. Load a local .SRT or .VTT file above.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {subTracks.map((tr) => (
                        <button
                          key={tr.id}
                          type="button"
                          onClick={() => {
                            setSelectedSubId(tr.id);
                            setSubEnabled(true);
                          }}
                          className={`w-full p-2.5 rounded-xl border text-left flex items-center justify-between ${
                            selectedSubId === tr.id
                              ? 'border-emerald-500 bg-emerald-500/15 text-white'
                              : 'border-white/10 bg-white/5 text-slate-300'
                          }`}
                        >
                          <div className="min-w-0">
                            <p className="font-semibold truncate">{tr.label}</p>
                            <p className="text-[11px] text-slate-400 uppercase">
                              {tr.format} · {tr.language}
                              {tr.source === 'external' ? ` · ${tr.cues.length} cues` : ''}
                            </p>
                          </div>
                          {selectedSubId === tr.id && (
                            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Subtitle Appearance & Sync */}
                <div className="space-y-3 pt-2 border-t border-white/10">
                  <div>
                    <div className="flex justify-between mb-1">
                      <span>Font Size</span>
                      <span className="tabular-nums">{subFontSize}px</span>
                    </div>
                    <input
                      type="range"
                      min={14}
                      max={32}
                      value={subFontSize}
                      onChange={(e) => setSubFontSize(Number(e.target.value))}
                      className="w-full accent-emerald-500"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between mb-1">
                      <span>Background Opacity</span>
                      <span className="tabular-nums">{Math.round(subBgOpacity * 100)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={0.9}
                      step={0.05}
                      value={subBgOpacity}
                      onChange={(e) => setSubBgOpacity(Number(e.target.value))}
                      className="w-full accent-emerald-500"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between mb-1">
                      <span>Bottom Position</span>
                      <span className="tabular-nums">{subBottomPct}%</span>
                    </div>
                    <input
                      type="range"
                      min={5}
                      max={35}
                      value={subBottomPct}
                      onChange={(e) => setSubBottomPct(Number(e.target.value))}
                      className="w-full accent-emerald-500"
                    />
                  </div>

                  <div>
                    <span className="block mb-1.5">Subtitle Color</span>
                    <div className="flex gap-2">
                      {['#FFFFFF', '#FDE047', '#6EE7B7', '#93C5FD'].map((c) => (
                        <button
                          key={c}
                          type="button"
                          onClick={() => setSubColor(c)}
                          className={`w-8 h-8 rounded-full border-2 ${
                            subColor === c ? 'border-emerald-400 scale-110' : 'border-white/20'
                          }`}
                          style={{ backgroundColor: c }}
                          aria-label={`Subtitle color ${c}`}
                        />
                      ))}
                    </div>
                  </div>

                  <div>
                    <div className="flex justify-between mb-1">
                      <span>Subtitle Sync Offset</span>
                      <span className="tabular-nums">{subSyncMs > 0 ? `+${subSyncMs}` : subSyncMs} ms</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setSubSyncMs((s) => s - 250)}
                        className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20"
                      >
                        -250ms
                      </button>
                      <button
                        type="button"
                        onClick={() => setSubSyncMs(0)}
                        className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20"
                      >
                        Reset
                      </button>
                      <button
                        type="button"
                        onClick={() => setSubSyncMs((s) => s + 250)}
                        className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20"
                      >
                        +250ms
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}

            {activeDrawer === 'audio' && (
              <>
                <div className="space-y-2">
                  <span className="font-semibold text-slate-300 block">Detected Audio Tracks</span>
                  {detectedAudioTracks.length > 0 ? (
                    <div className="space-y-1.5">
                      {detectedAudioTracks.map((tr) => (
                        <button
                          key={tr.id}
                          type="button"
                          onClick={() => handleSelectAudioTrack(tr.id)}
                          className={`w-full p-2.5 rounded-xl border text-left flex items-center justify-between ${
                            tr.enabled
                              ? 'border-emerald-500 bg-emerald-500/15'
                              : 'border-white/10 bg-white/5'
                          }`}
                        >
                          <div>
                            <p className="font-semibold">{tr.label}</p>
                            <p className="text-[11px] text-slate-400 uppercase">
                              {tr.language} · {tr.kind}
                            </p>
                          </div>
                          {tr.enabled && <CheckCircle2 className="w-4 h-4 text-emerald-400" />}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="p-3 rounded-xl bg-white/5 text-slate-400 leading-relaxed">
                      This browser engine does not expose multiple embedded HTML5 audio track selectors for this stream (only default audio track plays unless the browser enables experimental AudioTrackList).
                    </p>
                  )}
                </div>

                <div className="space-y-2 pt-2 border-t border-white/10">
                  <span className="font-semibold text-slate-300 block">Audio Channel Output</span>
                  <div className="grid grid-cols-3 gap-2">
                    {(['original', 'stereo', 'mono'] as AudioChannelMode[]).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setAudioChannelMode(mode)}
                        className={`py-2 rounded-xl capitalize font-semibold border ${
                          audioChannelMode === mode
                            ? 'border-emerald-500 bg-emerald-600 text-white'
                            : 'border-white/10 bg-white/5 text-slate-300'
                        }`}
                      >
                        {mode}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2 pt-2 border-t border-white/10">
                  <div className="flex justify-between">
                    <span className="font-semibold text-slate-300">Audio Delay (Web Audio)</span>
                    <span className="tabular-nums text-emerald-300">+{audioDelayMs} ms</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={1000}
                    step={25}
                    value={audioDelayMs}
                    onChange={(e) => setAudioDelayMs(Number(e.target.value))}
                    className="w-full accent-emerald-500"
                  />
                  <p className="text-[11px] text-slate-400">
                    Delays audio output by 0–1000ms using Web Audio DelayNode. Negative audio advance requires remuxing the source file externally.
                  </p>
                </div>
              </>
            )}

            {activeDrawer === 'tools' && (
              <>
                {/* Codec Inspection */}
                <div className="p-3.5 rounded-xl bg-white/5 border border-white/10 space-y-2">
                  <h4 className="font-bold text-white flex items-center gap-1.5">
                    <FileVideo className="w-4 h-4 text-emerald-400" />
                    <span>Stream & Codec Inspection</span>
                  </h4>
                  {inspection ? (
                    <div className="space-y-1 text-[11px] text-slate-300">
                      <p>Container: {inspection.container.toUpperCase()}</p>
                      <p>Video Codec: {inspection.detectedVideoCodec}</p>
                      <p>Audio Codec: {inspection.detectedAudioCodec}</p>
                      <p>
                        Resolution: {videoDims.w > 0 ? `${videoDims.w}×${videoDims.h} (${qualityTier})` : 'Unknown'}
                      </p>
                      <p>
                        canPlayType: {inspection.canPlayType || 'none'} · MSE:{' '}
                        {inspection.mseSupported ? 'Yes' : 'No'}
                      </p>
                      {inspection.mediaCapabilitiesSupported !== null && (
                        <p>
                          MediaCapabilities: {inspection.mediaCapabilitiesSupported ? 'Supported' : 'Unsupported'} ·
                          Smooth: {inspection.mediaCapabilitiesSmooth ? 'Yes' : 'No'}
                        </p>
                      )}
                      <p className="pt-1 text-emerald-300">{inspection.reason}</p>
                    </div>
                  ) : (
                    <p className="text-slate-400">Inspecting stream headers...</p>
                  )}
                </div>

                {/* Local Browser Video Converter */}
                <div className="p-3.5 rounded-xl bg-white/5 border border-white/10 space-y-3">
                  <h4 className="font-bold text-white flex items-center gap-1.5">
                    <RefreshCw className="w-4 h-4 text-emerald-400" />
                    <span>Local Device Video Converter</span>
                  </h4>
                  <p className="text-[11px] text-slate-300 leading-relaxed">
                    {conversionCaps.limitationNote}
                  </p>

                  {conversionCaps.available && (
                    <>
                      <div className="space-y-1.5">
                        <label className="block text-[11px] font-semibold text-slate-300">
                          Output Format
                        </label>
                        <select
                          value={convFormat}
                          onChange={(e) => setConvFormat(e.target.value as ConversionOutputFormat)}
                          disabled={converting}
                          className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-white/15 text-white"
                        >
                          {conversionCaps.supportedFormats.map((fmt) => (
                            <option key={fmt.id} value={fmt.id}>
                              {fmt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="space-y-1.5">
                        <label className="block text-[11px] font-semibold text-slate-300">
                          Target Quality
                        </label>
                        <div className="grid grid-cols-4 gap-1.5">
                          {(['original', '1080p', '720p', '480p'] as ConversionQualityPreset[]).map(
                            (q) => (
                              <button
                                key={q}
                                type="button"
                                disabled={converting}
                                onClick={() => setConvQuality(q)}
                                className={`py-2 rounded-lg font-semibold border ${
                                  convQuality === q
                                    ? 'border-emerald-500 bg-emerald-600 text-white'
                                    : 'border-white/10 bg-slate-900 text-slate-300'
                                }`}
                              >
                                {q === 'original' ? 'Orig' : q}
                              </button>
                            )
                          )}
                        </div>
                      </div>

                      {converting && (
                        <div className="space-y-1.5">
                          <div className="h-2 rounded-full bg-white/10 overflow-hidden">
                            <div
                              className="h-full bg-emerald-500 transition-all"
                              style={{ width: `${convProgress.pct}%` }}
                            />
                          </div>
                          <p className="text-[11px] text-emerald-300">{convProgress.text}</p>
                        </div>
                      )}

                      {convErrorMsg && (
                        <div className="p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-200">
                          {convErrorMsg}
                        </div>
                      )}

                      {convResultMsg && (
                        <div className="p-2.5 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-200">
                          {convResultMsg}
                        </div>
                      )}

                      <div className="flex gap-2">
                        {!converting ? (
                          <button
                            type="button"
                            onClick={handleStartConversion}
                            disabled={!sourceUrl}
                            className="flex-1 min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-semibold"
                          >
                            Convert & Save Copy
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => convAbortRef.current?.abort()}
                            className="flex-1 min-h-[44px] rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-semibold"
                          >
                            Cancel Conversion
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </aside>
      )}
    </div>
  );
};
