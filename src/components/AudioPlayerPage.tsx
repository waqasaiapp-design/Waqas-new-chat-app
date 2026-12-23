import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  Clock,
  Disc,
  Folder,
  FolderOpen,
  Headphones,
  Heart,
  Info,
  ListMusic,
  ListPlus,
  Loader2,
  Mic2,
  Music,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Repeat1,
  Search,
  Share2,
  ShieldCheck,
  Shuffle,
  SkipBack,
  SkipForward,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  Wifi,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import { Language, UserProfile } from '../types/chat';
import {
  AudioLibraryItem,
  AudioPlayerSectionTab,
  AudioPlayerSettings,
  AudioPlaylist,
  AudioRepeatMode,
  AudioSortField,
  AudioSortOrder,
} from '../types/audioPlayer';
import {
  GrantedMediaRootRecord,
  MediaPermissionState,
} from '../types/photoGallery';
import {
  AUDIO_PICKER_ACCEPT,
  checkAudioBrowserPlayability,
} from '../lib/audioMetadataUtils';
import {
  deleteAudioPlaylist,
  deleteAudioTrack,
  getDefaultAudioPlayerSettings,
  listAudioPlaylists,
  listLibraryAudioTracks,
  loadAudioPlayerSettings,
  registerSessionAudioFile,
  resolvePlayableAudioSource,
  saveAudioPlayerSettings,
  saveAudioPlaylist,
  toggleFavoriteAudio,
  updateAudioPlaybackProgress,
} from '../lib/audioPlayerStore';
import {
  getMediaAccessStatus,
  grantMediaFolderAccess,
  importMixedMediaFilesStrict,
  MediaSyncProgress,
  reauthorizeMediaRoots,
  removeMediaRoot,
  syncAllAccessibleMedia,
} from '../lib/deviceMediaAccess';
import { UnifiedMediaSyncBanner } from './UnifiedMediaSyncBanner';
import {
  isDirectAudioBackgroundSupported,
  isPermittedDirectAudioUrl,
  NativeServiceStateSnapshot,
  pauseNativeDirectAudio,
  resumeNativeDirectAudio,
  seekNativeDirectAudio,
  startNativeDirectAudio,
  stopNativeDirectAudio,
} from '../lib/youtubeBackgroundBridge';

interface AudioPlayerPageProps {
  myProfile: UserProfile;
  language: Language;
  onOpenNearbyShare?: () => void;
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const AudioPlayerPage: React.FC<AudioPlayerPageProps> = ({
  myProfile,
  language,
  onOpenNearbyShare,
}) => {
  const multiAudioInputRef = useRef<HTMLInputElement | null>(null);
  const relinkInputRef = useRef<HTMLInputElement | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);

  const [section, setSection] = useState<AudioPlayerSectionTab>('all');
  const [tracks, setTracks] = useState<AudioLibraryItem[]>([]);
  const [playlists, setPlaylists] = useState<AudioPlaylist[]>([]);
  const [settings, setSettings] = useState<AudioPlayerSettings>(getDefaultAudioPlayerSettings());
  const [loading, setLoading] = useState<boolean>(true);
  const [syncProgress, setSyncProgress] = useState<MediaSyncProgress | null>(null);
  const [permissionState, setPermissionState] = useState<MediaPermissionState>('not-granted');
  const [grantedRoots, setGrantedRoots] = useState<GrantedMediaRootRecord[]>([]);
  const [supportsDirPicker, setSupportsDirPicker] = useState<boolean>(true);
  const [hasNativeBridge, setHasNativeBridge] = useState<boolean>(false);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortField, setSortField] = useState<AudioSortField>('date');
  const [sortOrder, setSortOrder] = useState<AudioSortOrder>('desc');
  const [selectedGroupName, setSelectedGroupName] = useState<string | null>(null);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string>('');
  const [brokenArtworkIds, setBrokenArtworkIds] = useState<Record<string, boolean>>({});

  // Active player state
  const [currentTrack, setCurrentTrack] = useState<AudioLibraryItem | null>(null);
  const [playQueue, setPlayQueue] = useState<AudioLibraryItem[]>([]);
  const [audioSrcUrl, setAudioSrcUrl] = useState<string>('');
  const [audioSrcRevoke, setAudioSrcRevoke] = useState<boolean>(false);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [currentTimeSec, setCurrentTimeSec] = useState<number>(0);
  const [durationSec, setDurationSec] = useState<number>(0);
  const [playbackError, setPlaybackError] = useState<{ needsReselect?: boolean; reason: string } | null>(null);
  const [muted, setMuted] = useState<boolean>(false);

  // Modals
  const [infoTrack, setInfoTrack] = useState<AudioLibraryItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AudioLibraryItem | null>(null);
  const [playlistModalTrack, setPlaylistModalTrack] = useState<AudioLibraryItem | null>(null);
  const [newPlaylistName, setNewPlaylistName] = useState<string>('');

  const lastProgressFlushRef = useRef<number>(0);
  const [nativeExoSupported] = useState<boolean>(() => isDirectAudioBackgroundSupported());
  const [usingNativeExo, setUsingNativeExo] = useState<boolean>(false);
  const usingNativeExoRef = useRef<boolean>(false);
  const handleNextTrackRef = useRef<(fromEnded?: boolean) => void>(() => {});
  const handlePrevTrackRef = useRef<() => void>(() => {});
  const currentTrackRef = useRef<AudioLibraryItem | null>(null);
  currentTrackRef.current = currentTrack;

  const showBanner = useCallback((msg: string) => {
    setBannerMsg(msg);
    window.setTimeout(() => setBannerMsg(''), 4500);
  }, []);

  const reloadAll = useCallback(
    async (withSync = false) => {
      try {
        if (withSync) {
          await syncAllAccessibleMedia({
            myUid: myProfile.uid,
            onProgress: (p) => {
              if (p.phase !== 'done') setSyncProgress(p);
              else setSyncProgress(null);
            },
          });
        }
        const [tList, pList, sData, access] = await Promise.all([
          listLibraryAudioTracks(),
          listAudioPlaylists(),
          loadAudioPlayerSettings(),
          getMediaAccessStatus(),
        ]);
        setTracks(tList);
        setPlaylists(pList);
        setSettings(sData);
        setPermissionState(access.permissionState);
        setGrantedRoots(access.roots);
        setSupportsDirPicker(access.supportsDirectoryPicker);
        setHasNativeBridge(access.hasNativeAndroidBridge);
      } finally {
        setSyncProgress(null);
        setLoading(false);
      }
    },
    [myProfile.uid]
  );

  useEffect(() => {
    void reloadAll(true);

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void reloadAll(true);
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [reloadAll]);

  // Cleanup blob URL when unmounted or replaced
  useEffect(() => {
    return () => {
      if (audioSrcRevoke && audioSrcUrl) {
        URL.revokeObjectURL(audioSrcUrl);
      }
    };
  }, [audioSrcRevoke, audioSrcUrl]);

  const updateSettings = useCallback((patch: Partial<AudioPlayerSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      void saveAudioPlayerSettings(next);
      return next;
    });
  }, []);

  const startTrackPlayback = useCallback(
    async (track: AudioLibraryItem, queue: AudioLibraryItem[]) => {
      setCurrentTrack(track);
      setPlayQueue(queue);
      setPlaybackError(null);

      const compat = checkAudioBrowserPlayability(track.fileName, track.mimeType);
      const res = await resolvePlayableAudioSource(track);
      if (!res.ok) {
        setAudioSrcUrl('');
        setAudioSrcRevoke(false);
        setIsPlaying(false);
        setPlaybackError({ needsReselect: res.needsReselect, reason: res.reason });
        return;
      }

      if (!compat.supported && compat.reason) {
        showBanner(compat.reason);
      }

      setDurationSec(track.durationSec || 0);
      const resumeStart =
        settings.resumeLastPosition &&
        track.lastPositionSec > 2 &&
        (track.durationSec <= 0 || track.lastPositionSec < track.durationSec - 3)
          ? track.lastPositionSec
          : 0;
      setCurrentTimeSec(resumeStart);

      // Prefer native AndroidX Media3 ExoPlayer foreground service for legally permitted direct audio
      // (MediaStore content:// / waqas-media/audio / non-YouTube https://) when running in the Android APK.
      if (isDirectAudioBackgroundSupported() && isPermittedDirectAudioUrl(res.url)) {
        const el = audioElRef.current;
        if (el) {
          el.pause();
        }
        setAudioSrcUrl('');
        setAudioSrcRevoke(false);
        const started = startNativeDirectAudio({
          uri: res.url,
          title: track.title,
          artist: track.artist || 'Unknown Artist',
          positionSec: resumeStart,
          durationSec: track.durationSec || 0,
        });
        if (started) {
          usingNativeExoRef.current = true;
          setUsingNativeExo(true);
          setIsPlaying(true);
          void updateAudioPlaybackProgress({
            trackId: track.id,
            positionSec: resumeStart,
            durationSec: track.durationSec,
            recordHistory: true,
          });
          return;
        }
      }

      if (usingNativeExoRef.current) {
        stopNativeDirectAudio();
        usingNativeExoRef.current = false;
        setUsingNativeExo(false);
      }

      setAudioSrcUrl(res.url);
      setAudioSrcRevoke(res.revokeOnCleanup);

      window.setTimeout(() => {
        const el = audioElRef.current;
        if (!el) return;
        el.playbackRate = settings.defaultSpeed;
        el.volume = muted ? 0 : settings.defaultVolume;
        if (resumeStart > 0) {
          try {
            el.currentTime = resumeStart;
          } catch {
            // handled in onLoadedMetadata
          }
        }
        el.play()
          .then(() => {
            setIsPlaying(true);
            void updateAudioPlaybackProgress({
              trackId: track.id,
              positionSec: resumeStart,
              durationSec: track.durationSec,
              recordHistory: true,
            });
          })
          .catch(() => {
            setIsPlaying(false);
            if (!compat.supported && compat.reason) {
              setPlaybackError({ reason: compat.reason });
            }
          });
      }, 40);
    },
    [muted, settings.defaultSpeed, settings.defaultVolume, settings.resumeLastPosition, showBanner]
  );

  const handleTogglePlayPause = useCallback(() => {
    if (!currentTrack) return;
    if (usingNativeExoRef.current) {
      if (isPlaying) {
        pauseNativeDirectAudio();
        setIsPlaying(false);
        void updateAudioPlaybackProgress({
          trackId: currentTrack.id,
          positionSec: currentTimeSec,
          durationSec: durationSec || currentTrack.durationSec,
        });
      } else {
        resumeNativeDirectAudio();
        setIsPlaying(true);
      }
      return;
    }
    const el = audioElRef.current;
    if (!el || !audioSrcUrl) return;
    if (el.paused) {
      el.play()
        .then(() => setIsPlaying(true))
        .catch(() => setIsPlaying(false));
    } else {
      el.pause();
      setIsPlaying(false);
      void updateAudioPlaybackProgress({
        trackId: currentTrack.id,
        positionSec: el.currentTime || 0,
        durationSec: el.duration || currentTrack.durationSec,
      });
    }
  }, [audioSrcUrl, currentTimeSec, currentTrack, durationSec, isPlaying]);

  const handleNextTrack = useCallback(
    (fromEnded = false) => {
      if (!currentTrack || playQueue.length === 0) return;

      if (fromEnded && settings.repeatMode === 'one') {
        if (usingNativeExoRef.current) {
          seekNativeDirectAudio(0);
          resumeNativeDirectAudio();
          setCurrentTimeSec(0);
          setIsPlaying(true);
          return;
        }
        const el = audioElRef.current;
        if (el) {
          el.currentTime = 0;
          void el.play();
        }
        return;
      }

      if (settings.shuffleEnabled && playQueue.length > 1) {
        const pool = playQueue.filter((t) => t.id !== currentTrack.id);
        const pick = pool[Math.floor(Math.random() * pool.length)];
        if (pick) void startTrackPlayback(pick, playQueue);
        return;
      }

      const idx = playQueue.findIndex((t) => t.id === currentTrack.id);
      if (idx === -1) return;
      if (idx + 1 < playQueue.length) {
        void startTrackPlayback(playQueue[idx + 1], playQueue);
      } else if (settings.repeatMode === 'all' && playQueue.length > 0) {
        void startTrackPlayback(playQueue[0], playQueue);
      } else {
        setIsPlaying(false);
      }
    },
    [currentTrack, playQueue, settings.repeatMode, settings.shuffleEnabled, startTrackPlayback]
  );

  const handlePrevTrack = useCallback(() => {
    if (!currentTrack || playQueue.length === 0) return;
    const activeTime = usingNativeExoRef.current ? currentTimeSec : audioElRef.current?.currentTime || 0;
    if (activeTime > 3) {
      if (usingNativeExoRef.current) {
        seekNativeDirectAudio(0);
      } else if (audioElRef.current) {
        audioElRef.current.currentTime = 0;
      }
      setCurrentTimeSec(0);
      return;
    }
    const idx = playQueue.findIndex((t) => t.id === currentTrack.id);
    if (idx > 0) {
      void startTrackPlayback(playQueue[idx - 1], playQueue);
    } else if (settings.repeatMode === 'all' && playQueue.length > 0) {
      void startTrackPlayback(playQueue[playQueue.length - 1], playQueue);
    }
  }, [currentTimeSec, currentTrack, playQueue, settings.repeatMode, startTrackPlayback]);

  handleNextTrackRef.current = handleNextTrack;
  handlePrevTrackRef.current = handlePrevTrack;

  // Sync playback state & notification controls from AndroidX Media3 ExoPlayer when active
  useEffect(() => {
    const onNativeState = (ev: Event) => {
      if (!usingNativeExoRef.current) return;
      const detail = (ev as CustomEvent<NativeServiceStateSnapshot>).detail;
      if (!detail || detail.mode !== 'direct-audio') return;
      if (!detail.active) {
        usingNativeExoRef.current = false;
        setUsingNativeExo(false);
        setIsPlaying(false);
        if (detail.error) {
          setPlaybackError({ reason: detail.error });
        }
        return;
      }
      if (detail.error) {
        setIsPlaying(false);
        setPlaybackError({ reason: detail.error });
        return;
      }
      setIsPlaying(Boolean(detail.playing));
      const posSec = Math.max(0, (detail.positionMs || 0) / 1000);
      const durSec = Math.max(0, (detail.durationMs || 0) / 1000);
      setCurrentTimeSec(posSec);
      if (durSec > 0) setDurationSec(durSec);
      const track = currentTrackRef.current;
      const now = Date.now();
      if (track && now - lastProgressFlushRef.current > 4000) {
        lastProgressFlushRef.current = now;
        void updateAudioPlaybackProgress({
          trackId: track.id,
          positionSec: posSec,
          durationSec: durSec || track.durationSec,
        });
      }
    };
    const onNativeControl = (ev: Event) => {
      if (!usingNativeExoRef.current) return;
      const action = (ev as CustomEvent<{ action?: string }>).detail?.action;
      if (!action) return;
      if (action === 'ended' || action === 'next') {
        handleNextTrackRef.current(action === 'ended');
      } else if (action === 'previous') {
        handlePrevTrackRef.current();
      } else if (action === 'stop') {
        usingNativeExoRef.current = false;
        setUsingNativeExo(false);
        setIsPlaying(false);
      } else if (action === 'error') {
        usingNativeExoRef.current = false;
        setUsingNativeExo(false);
        setIsPlaying(false);
        setPlaybackError({
          reason: 'Native Android Media3 ExoPlayer could not play this audio source.',
        });
      }
    };
    window.addEventListener('waqas:native-service-state', onNativeState);
    window.addEventListener('waqas:native-yt-control', onNativeControl);
    return () => {
      window.removeEventListener('waqas:native-service-state', onNativeState);
      window.removeEventListener('waqas:native-yt-control', onNativeControl);
    };
  }, []);

  // Lock-screen / Notification / Headphone Media Session controls
  useEffect(() => {
    if (!currentTrack || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      const artwork = currentTrack.artworkDataUrl
        ? [{ src: currentTrack.artworkDataUrl, sizes: '512x512', type: 'image/jpeg' }]
        : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentTrack.title,
        artist: currentTrack.artist || 'Unknown Artist',
        album: currentTrack.album || 'WAQAS AUDIO PLAYER',
        artwork,
      });
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
      navigator.mediaSession.setActionHandler('play', () => handleTogglePlayPause());
      navigator.mediaSession.setActionHandler('pause', () => handleTogglePlayPause());
      navigator.mediaSession.setActionHandler('previoustrack', () => handlePrevTrack());
      navigator.mediaSession.setActionHandler('nexttrack', () => handleNextTrack(false));
      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (audioElRef.current && typeof details.seekTime === 'number') {
          audioElRef.current.currentTime = details.seekTime;
          setCurrentTimeSec(details.seekTime);
        }
      });
    } catch {
      // Ignore unsupported MediaSession actions
    }
  }, [currentTrack, handleNextTrack, handlePrevTrack, handleTogglePlayPause, isPlaying]);

  const handleGrantMediaAccess = async () => {
    setSyncProgress({
      phase: 'scanning',
      message: 'Waiting for folder access permission...',
      done: 0,
      total: 0,
    });
    const res = await grantMediaFolderAccess({
      myUid: myProfile.uid,
      onProgress: (p) => setSyncProgress(p.phase === 'done' ? null : p),
    });
    if (res.outcome === 'granted') {
      await reloadAll(false);
      showBanner(
        `Folder "${res.folderName}" connected — auto-discovered ${res.summary?.newAudio ?? 0} new audio track(s).`
      );
      return;
    }
    setSyncProgress(null);
    if (res.outcome === 'unsupported') {
      multiAudioInputRef.current?.click();
    }
  };

  const handleReallowAccess = async () => {
    const res = await reauthorizeMediaRoots({
      myUid: myProfile.uid,
      onProgress: (p) => setSyncProgress(p.phase === 'done' ? null : p),
    });
    setSyncProgress(null);
    await reloadAll(false);
    showBanner(
      res.grantedCount > 0
        ? `Restored folder access and refreshed audio tracks.`
        : 'Folder permission was not granted.'
    );
  };

  const handleMultiAudioFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    setSyncProgress({
      phase: 'audio',
      message: `Importing ${files.length} selected audio file(s)...`,
      done: 0,
      total: files.length,
    });
    const res = await importMixedMediaFilesStrict({
      files,
      origin: 'local-file',
      onProgress: (p) => setSyncProgress(p),
    });
    setSyncProgress(null);
    await reloadAll(false);
    showBanner(
      `Imported ${res.addedAudio} song(s)${
        res.addedPhotos > 0 ? `, ${res.addedPhotos} photo(s)` : ''
      }${res.addedVideos > 0 ? `, ${res.addedVideos} video(s)` : ''} across your libraries.`
    );
  };

  const handleShareAudio = async (track: AudioLibraryItem) => {
    const resolved = await resolvePlayableAudioSource(track);
    try {
      if (resolved.ok && resolved.blob && 'canShare' in navigator) {
        const file =
          resolved.blob instanceof File
            ? resolved.blob
            : new File([resolved.blob], track.fileName, { type: track.mimeType || 'audio/mpeg' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: track.title,
            text: `${track.title} — ${track.artist}`,
          });
          if (resolved.revokeOnCleanup) URL.revokeObjectURL(resolved.url);
          return;
        }
      }
      if (track.remoteUrl && 'share' in navigator) {
        await navigator.share({ title: track.title, url: track.remoteUrl });
        if (resolved.ok && resolved.revokeOnCleanup) URL.revokeObjectURL(resolved.url);
        return;
      }
      if (resolved.ok) {
        const a = document.createElement('a');
        a.href = resolved.url;
        a.download = track.fileName;
        a.click();
        showBanner('Audio file downloaded for sharing.');
        if (resolved.revokeOnCleanup) {
          window.setTimeout(() => URL.revokeObjectURL(resolved.url), 1500);
        }
      } else {
        showBanner('Relink the audio file first before sharing.');
      }
    } catch {
      if (resolved.ok && resolved.revokeOnCleanup) URL.revokeObjectURL(resolved.url);
    }
  };

  const handleCreatePlaylist = async () => {
    const clean = newPlaylistName.trim();
    if (!clean) return;
    const now = Date.now();
    const pl: AudioPlaylist = {
      id: `apl_${now}_${Math.random().toString(36).slice(2, 7)}`,
      name: clean,
      trackIds: playlistModalTrack ? [playlistModalTrack.id] : [],
      createdAtMs: now,
      updatedAtMs: now,
    };
    await saveAudioPlaylist(pl);
    setNewPlaylistName('');
    await reloadAll(false);
    showBanner(`Created audio playlist "${pl.name}".`);
  };

  const handleTogglePlaylistMembership = async (pl: AudioPlaylist, trackId: string) => {
    const exists = pl.trackIds.includes(trackId);
    const nextIds = exists
      ? pl.trackIds.filter((id) => id !== trackId)
      : [...pl.trackIds, trackId];
    await saveAudioPlaylist({ ...pl, trackIds: nextIds, updatedAtMs: Date.now() });
    await reloadAll(false);
  };

  const filteredAndSorted = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = tracks.filter((tr) => {
      if (q) {
        const hay = `${tr.title} ${tr.artist} ${tr.album} ${tr.fileName} ${tr.folderName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (section === 'recent') return tr.lastPlayedAtMs !== null;
      if (section === 'favorites') return tr.isFavorite;
      if (section === 'folders' && selectedGroupName) return tr.folderName === selectedGroupName;
      if (section === 'albums' && selectedGroupName) return (tr.album || 'Unknown Album') === selectedGroupName;
      if (section === 'artists' && selectedGroupName) return (tr.artist || 'Unknown Artist') === selectedGroupName;
      return true;
    });

    return [...list].sort((a, b) => {
      if (section === 'recent') {
        return (b.lastPlayedAtMs || 0) - (a.lastPlayedAtMs || 0);
      }
      let cmp = 0;
      if (sortField === 'name') cmp = a.title.localeCompare(b.title);
      else if (sortField === 'size') cmp = a.sizeBytes - b.sizeBytes;
      else if (sortField === 'duration') cmp = a.durationSec - b.durationSec;
      else cmp = (a.fileModifiedAtMs || a.addedAtMs) - (b.fileModifiedAtMs || b.addedAtMs);
      return sortOrder === 'asc' ? cmp : -cmp;
    });
  }, [tracks, searchQuery, section, selectedGroupName, sortField, sortOrder]);

  const folderGroups = useMemo(() => {
    const map = new Map<string, { name: string; count: number; totalBytes: number }>();
    for (const tr of tracks) {
      const key =
        section === 'albums'
          ? tr.album || 'Unknown Album'
          : section === 'artists'
            ? tr.artist || 'Unknown Artist'
            : tr.folderName || 'Music / Selected';
      const prev = map.get(key) || { name: key, count: 0, totalBytes: 0 };
      prev.count += 1;
      prev.totalBytes += tr.sizeBytes || 0;
      map.set(key, prev);
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [tracks, section]);

  const activePlaylist = useMemo(
    () => playlists.find((p) => p.id === selectedPlaylistId) || null,
    [playlists, selectedPlaylistId]
  );

  const activePlaylistTracks = useMemo(() => {
    if (!activePlaylist) return [];
    const byId = new Map(tracks.map((tr) => [tr.id, tr]));
    return activePlaylist.trackIds
      .map((id) => byId.get(id))
      .filter((tr): tr is AudioLibraryItem => Boolean(tr));
  }, [activePlaylist, tracks]);

  const sectionTabs: Array<{
    id: AudioPlayerSectionTab;
    label: string;
    icon: React.ReactNode;
  }> = [
    { id: 'all', label: t(language, 'audioAll'), icon: <Music className="w-4 h-4" /> },
    { id: 'recent', label: t(language, 'audioRecent'), icon: <Clock className="w-4 h-4" /> },
    { id: 'favorites', label: t(language, 'audioFavorites'), icon: <Heart className="w-4 h-4" /> },
    { id: 'playlists', label: t(language, 'audioPlaylists'), icon: <ListMusic className="w-4 h-4" /> },
    { id: 'folders', label: t(language, 'audioFolders'), icon: <Folder className="w-4 h-4" /> },
    { id: 'albums', label: t(language, 'audioAlbums'), icon: <Disc className="w-4 h-4" /> },
    { id: 'artists', label: t(language, 'audioArtists'), icon: <Mic2 className="w-4 h-4" /> },
  ];

  const cycleRepeatMode = () => {
    const order: AudioRepeatMode[] = ['all', 'one', 'off'];
    const idx = order.indexOf(settings.repeatMode);
    updateSettings({ repeatMode: order[(idx + 1) % order.length] });
  };

  const renderArtworkBox = (item: AudioLibraryItem, sizeClass = 'w-12 h-12') => {
    const showArt = Boolean(item.artworkDataUrl && !brokenArtworkIds[item.id]);
    return (
      <div
        className={`${sizeClass} rounded-xl bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-100 dark:border-emerald-900 overflow-hidden flex items-center justify-center shrink-0 text-emerald-700 dark:text-emerald-300`}
      >
        {showArt ? (
          <img
            src={item.artworkDataUrl}
            alt={item.title}
            onError={() => setBrokenArtworkIds((prev) => ({ ...prev, [item.id]: true }))}
            className="w-full h-full object-cover"
          />
        ) : (
          <Music className="w-5 h-5" />
        )}
      </div>
    );
  };

  const renderTrackRow = (item: AudioLibraryItem, queue: AudioLibraryItem[]) => {
    const active = currentTrack?.id === item.id;
    return (
      <div
        key={item.id}
        className={`rounded-2xl border p-3 flex items-center justify-between gap-3 transition-colors ${
          active
            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-400 dark:border-emerald-700'
            : 'bg-white dark:bg-[#111B21] border-emerald-100 dark:border-slate-800 hover:border-emerald-300'
        }`}
      >
        <button
          type="button"
          onClick={() => void startTrackPlayback(item, queue)}
          className="flex items-center gap-3 min-w-0 flex-1 text-left"
        >
          {renderArtworkBox(item)}
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
              {item.title}
            </p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
              {item.artist} · {item.album} · {formatDuration(item.durationSec)} ·{' '}
              {formatSize(item.sizeBytes)}
            </p>
          </div>
        </button>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={async () => {
              await toggleFavoriteAudio(item.id);
              await reloadAll(false);
            }}
            className="p-2 rounded-xl hover:bg-emerald-100/60 dark:hover:bg-slate-800"
            title="Favorite"
          >
            <Heart
              className={`w-4 h-4 ${
                item.isFavorite ? 'fill-rose-500 text-rose-500' : 'text-slate-400'
              }`}
            />
          </button>
          <button
            type="button"
            onClick={() => setPlaylistModalTrack(item)}
            className="p-2 rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            title="Add to Playlist"
          >
            <ListPlus className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => void handleShareAudio(item)}
            className="p-2 rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            title="Share Audio"
          >
            <Share2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setInfoTrack(item)}
            className="p-2 rounded-xl text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            title="Audio Information"
          >
            <Info className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setDeleteTarget(item)}
            className="p-2 rounded-xl text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
            title="Delete Audio"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      </div>
    );
  };

  const showGroupOverview =
    (section === 'folders' || section === 'albums' || section === 'artists') && !selectedGroupName;

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#F4FBF7] dark:bg-[#0B141A]">
      {/* Multi-select audio picker */}
      <input
        ref={multiAudioInputRef}
        type="file"
        multiple
        accept={AUDIO_PICKER_ACCEPT}
        className="hidden"
        onChange={(e) => {
          void handleMultiAudioFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={relinkInputRef}
        type="file"
        accept={AUDIO_PICKER_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f || !currentTrack) return;
          registerSessionAudioFile(currentTrack.id, f);
          void startTrackPlayback(currentTrack, playQueue);
        }}
      />

      {/* Persistent HTML5 Audio Engine */}
      <audio
        ref={audioElRef}
        src={audioSrcUrl || undefined}
        preload="auto"
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
          if (dur > 0) setDurationSec(dur);
          el.playbackRate = settings.defaultSpeed;
          el.volume = muted ? 0 : settings.defaultVolume;
        }}
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          setCurrentTimeSec(el.currentTime || 0);
          const now = Date.now();
          if (currentTrack && now - lastProgressFlushRef.current > 4000) {
            lastProgressFlushRef.current = now;
            void updateAudioPlaybackProgress({
              trackId: currentTrack.id,
              positionSec: el.currentTime || 0,
              durationSec: el.duration || durationSec,
            });
          }
        }}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onEnded={() => handleNextTrack(true)}
        onError={() => {
          setIsPlaying(false);
          if (currentTrack) {
            const compat = checkAudioBrowserPlayability(currentTrack.fileName, currentTrack.mimeType);
            setPlaybackError({
              reason:
                compat.reason ||
                'Audio playback failed — format or local storage permission is unavailable.',
              needsReselect: !currentTrack.remoteUrl,
            });
          }
        }}
      />

      {/* Header */}
      <header className="bg-white dark:bg-[#111B21] border-b border-emerald-100 dark:border-slate-800 px-4 sm:px-6 py-4 space-y-3 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
              <Headphones className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="font-display font-bold text-lg sm:text-xl text-slate-900 dark:text-white truncate">
                {t(language, 'audioPlayerTitle')}
              </h1>
              <p className="text-xs text-emerald-700 dark:text-emerald-400 tabular-nums">
                {tracks.length} song(s) ·{' '}
                {usingNativeExo
                  ? 'Native Android · Media3 ExoPlayer Active'
                  : nativeExoSupported
                    ? 'Native Android APK Ready (Media3 ExoPlayer)'
                    : 'Browser / PWA Audio'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {permissionState === 'needs-reprompt' ? (
              <button
                type="button"
                onClick={() => void handleReallowAccess()}
                className="min-h-[44px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-2"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>{t(language, 'reallowMediaAccess')}</span>
              </button>
            ) : supportsDirPicker ? (
              <button
                type="button"
                onClick={() => void handleGrantMediaAccess()}
                className="min-h-[44px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-2"
              >
                <FolderOpen className="w-4 h-4" />
                <span>
                  {permissionState === 'granted' ? 'Add Music Folder' : t(language, 'grantMediaAccess')}
                </span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => multiAudioInputRef.current?.click()}
              className={`min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center gap-2 ${
                supportsDirPicker
                  ? 'border border-emerald-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-slate-800 text-emerald-800 dark:text-emerald-300'
                  : 'bg-emerald-600 hover:bg-emerald-700 text-white'
              }`}
            >
              <Upload className="w-4 h-4" />
              <span>Select Multiple Songs</span>
            </button>

            <button
              type="button"
              onClick={() => void reloadAll(true)}
              className="min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold flex items-center gap-1.5"
              title={t(language, 'refreshLibrary')}
            >
              <RefreshCw className={`w-4 h-4 ${syncProgress ? 'animate-spin text-emerald-600' : ''}`} />
              <span className="hidden sm:inline">{t(language, 'refreshLibrary')}</span>
            </button>
          </div>
        </div>

        {/* Search & Sort */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-slate-400 absolute top-3 left-3.5" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t(language, 'searchAudio')}
              className="w-full min-h-[42px] pl-10 pr-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <select
              value={sortField}
              onChange={(e) => setSortField(e.target.value as AudioSortField)}
              className="min-h-[42px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-xs font-medium"
              aria-label="Sort audio by"
            >
              <option value="date">Sort: Date</option>
              <option value="name">Sort: Name</option>
              <option value="size">Sort: Size</option>
              <option value="duration">Sort: Duration</option>
            </select>
            <button
              type="button"
              onClick={() => setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'))}
              className="min-h-[42px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-xs font-semibold flex items-center gap-1.5"
            >
              <ArrowUpDown className="w-3.5 h-3.5 text-emerald-600" />
              <span className="uppercase">{sortOrder}</span>
            </button>
          </div>
        </div>

        {/* Section Tabs */}
        <nav className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar">
          {sectionTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setSection(tab.id);
                setSelectedGroupName(null);
                if (tab.id !== 'playlists') setSelectedPlaylistId(null);
              }}
              className={`min-h-[40px] px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                section === tab.id
                  ? 'bg-emerald-600 text-white'
                  : 'bg-emerald-50/70 dark:bg-slate-800/70 text-slate-700 dark:text-slate-300 hover:bg-emerald-100'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </nav>
      </header>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
        {syncProgress && (
          <div className="px-4 py-3 rounded-xl bg-white dark:bg-[#111B21] border border-emerald-200 dark:border-emerald-800 flex items-center gap-3 text-xs">
            <Loader2 className="w-4 h-4 animate-spin text-emerald-600 shrink-0" />
            <p className="font-semibold truncate flex-1">{syncProgress.message}</p>
          </div>
        )}

        {bannerMsg && (
          <div className="px-4 py-3 rounded-xl bg-white dark:bg-[#111B21] border border-emerald-200 dark:border-emerald-800 text-xs font-medium text-emerald-800 dark:text-emerald-200 flex items-center justify-between gap-2">
            <span>{bannerMsg}</span>
            <button type="button" onClick={() => setBannerMsg('')} className="p-1">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {!hasNativeBridge && (!supportsDirPicker || tracks.length === 0) && (
          <UnifiedMediaSyncBanner
            language={language}
            hasNativeBridge={hasNativeBridge}
            supportsDirectoryPicker={supportsDirPicker}
            onFilesPicked={(files) => void handleMultiAudioFiles(files)}
          />
        )}

        {grantedRoots.length > 0 && permissionState === 'granted' && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-600 dark:text-slate-400">
            <span>Auto-synced folders:</span>
            {grantedRoots.map((root) => (
              <span
                key={root.id}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 font-medium"
              >
                <Folder className="w-3 h-3 text-emerald-600" />
                <span>{root.name}</span>
                <button
                  type="button"
                  onClick={async () => {
                    await removeMediaRoot(root.id);
                    await reloadAll(false);
                  }}
                  className="text-slate-400 hover:text-rose-500"
                  title={`Unlink ${root.name}`}
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {onOpenNearbyShare && (
          <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
              <Wifi className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>Received audio files & voice notes from WAQAS SHARE sync here automatically.</span>
            </div>
            <button
              type="button"
              onClick={onOpenNearbyShare}
              className="min-h-[36px] px-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 text-xs font-semibold"
            >
              Open WAQAS SHARE
            </button>
          </div>
        )}

        {section === 'playlists' && !activePlaylist ? (
          <div className="max-w-4xl mx-auto space-y-4">
            <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-4 flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder="Create audio playlist (e.g. Naat, Gym, Chill)..."
                className="flex-1 min-w-[200px] min-h-[42px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs"
              />
              <button
                type="button"
                onClick={() => void handleCreatePlaylist()}
                disabled={!newPlaylistName.trim()}
                className="min-h-[42px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-semibold flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                <span>Create Playlist</span>
              </button>
            </div>

            {playlists.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-10 text-center space-y-2">
                <ListMusic className="w-8 h-8 text-emerald-600 mx-auto" />
                <p className="text-sm font-semibold">No audio playlists yet</p>
                <p className="text-xs text-slate-500">
                  Create a playlist above or tap the playlist icon on any song.
                </p>
              </div>
            ) : (
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {playlists.map((pl) => (
                  <div
                    key={pl.id}
                    className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-4 flex items-center justify-between gap-3"
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedPlaylistId(pl.id)}
                      className="text-left min-w-0 flex-1"
                    >
                      <p className="text-sm font-bold truncate">{pl.name}</p>
                      <p className="text-xs text-slate-500 tabular-nums">{pl.trackIds.length} song(s)</p>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await deleteAudioPlaylist(pl.id);
                        await reloadAll(false);
                      }}
                      className="p-2 rounded-xl text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : section === 'playlists' && activePlaylist ? (
          <div className="max-w-4xl mx-auto space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedPlaylistId(null)}
                  className="min-h-[40px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs font-semibold"
                >
                  All Playlists
                </button>
                <h2 className="text-base font-bold">{activePlaylist.name}</h2>
              </div>
              {activePlaylistTracks.length > 0 && (
                <button
                  type="button"
                  onClick={() => void startTrackPlayback(activePlaylistTracks[0], activePlaylistTracks)}
                  className="min-h-[40px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-semibold flex items-center gap-1.5"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Play All ({activePlaylistTracks.length})</span>
                </button>
              )}
            </div>
            {activePlaylistTracks.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-8 text-center text-xs text-slate-500">
                This playlist is empty. Add songs from All Songs.
              </div>
            ) : (
              <div className="space-y-2.5">
                {activePlaylistTracks.map((tr) => renderTrackRow(tr, activePlaylistTracks))}
              </div>
            )}
          </div>
        ) : showGroupOverview ? (
          <div className="max-w-5xl mx-auto">
            {folderGroups.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-10 text-center space-y-3">
                <Music className="w-9 h-9 text-emerald-600 mx-auto" />
                <p className="text-sm font-semibold">No {section} discovered yet</p>
                <button
                  type="button"
                  onClick={() => multiAudioInputRef.current?.click()}
                  className="min-h-[44px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
                >
                  Select Multiple Songs
                </button>
              </div>
            ) : (
              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {folderGroups.map((grp) => (
                  <button
                    key={grp.name}
                    type="button"
                    onClick={() => setSelectedGroupName(grp.name)}
                    className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 hover:border-emerald-400 p-4 flex items-center gap-3 text-left"
                  >
                    <div className="w-11 h-11 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 flex items-center justify-center shrink-0">
                      {section === 'albums' ? (
                        <Disc className="w-5 h-5" />
                      ) : section === 'artists' ? (
                        <Mic2 className="w-5 h-5" />
                      ) : (
                        <Folder className="w-5 h-5" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold truncate">{grp.name}</p>
                      <p className="text-xs text-slate-500 tabular-nums">
                        {grp.count} song(s) · {formatSize(grp.totalBytes)}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : loading ? (
          <div className="p-10 text-center text-xs text-slate-500">{t(language, 'discoveringMedia')}</div>
        ) : filteredAndSorted.length === 0 ? (
          <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-10 text-center space-y-4 max-w-xl mx-auto">
            <Headphones className="w-10 h-10 text-emerald-600 mx-auto" />
            <div className="space-y-1.5">
              <h3 className="text-base font-bold">{t(language, 'noAudioYet')}</h3>
              <p className="text-xs text-slate-500 leading-relaxed">{t(language, 'noAudioHint')}</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {supportsDirPicker && (
                <button
                  type="button"
                  onClick={() => void handleGrantMediaAccess()}
                  className="min-h-[44px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-semibold flex items-center gap-2"
                >
                  <FolderOpen className="w-4 h-4" />
                  <span>{t(language, 'grantMediaAccess')}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => multiAudioInputRef.current?.click()}
                className="min-h-[44px] px-4 rounded-xl border border-emerald-200 dark:border-slate-700 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 text-xs font-semibold flex items-center gap-2"
              >
                <Upload className="w-4 h-4" />
                <span>Select Multiple Songs</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="max-w-4xl mx-auto space-y-2.5">
            {selectedGroupName && (
              <div className="flex items-center gap-2 pb-1">
                <button
                  type="button"
                  onClick={() => setSelectedGroupName(null)}
                  className="min-h-[38px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs font-semibold"
                >
                  All {section}
                </button>
                <h2 className="text-base font-bold truncate">{selectedGroupName}</h2>
              </div>
            )}
            {filteredAndSorted.map((tr) => renderTrackRow(tr, filteredAndSorted))}
          </div>
        )}
      </div>

      {/* Persistent Bottom Interactive Audio Player Dock */}
      {currentTrack && (
        <footer className="bg-white dark:bg-[#111B21] border-t border-emerald-200 dark:border-slate-800 px-4 sm:px-6 py-3 space-y-2.5 shrink-0">
          {playbackError && (
            <div className="px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-amber-800 dark:text-amber-300">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{playbackError.reason}</span>
              </div>
              {playbackError.needsReselect && (
                <button
                  type="button"
                  onClick={() => relinkInputRef.current?.click()}
                  className="min-h-[34px] px-3 rounded-lg bg-emerald-600 text-white font-semibold"
                >
                  Relink File
                </button>
              )}
            </div>
          )}

          {/* Seek Bar */}
          <div className="flex items-center gap-2.5">
            <span className="text-[11px] font-mono tabular-nums text-slate-500 w-11 text-right">
              {formatDuration(currentTimeSec)}
            </span>
            <input
              type="range"
              min={0}
              max={durationSec > 0 ? durationSec : 1}
              step={0.5}
              value={Math.min(currentTimeSec, durationSec > 0 ? durationSec : 1)}
              onChange={(e) => {
                const next = Number(e.target.value);
                setCurrentTimeSec(next);
                if (usingNativeExoRef.current) {
                  seekNativeDirectAudio(next);
                } else if (audioElRef.current) {
                  audioElRef.current.currentTime = next;
                }
              }}
              className="flex-1 accent-emerald-600 cursor-pointer"
              aria-label="Seek audio position"
            />
            <span className="text-[11px] font-mono tabular-nums text-slate-500 w-11">
              {formatDuration(durationSec)}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Track Info */}
            <div className="flex items-center gap-3 min-w-0 flex-1">
              {renderArtworkBox(currentTrack, 'w-11 h-11')}
              <div className="min-w-0">
                <p className="text-sm font-bold truncate">{currentTrack.title}</p>
                <p className="text-[11px] text-slate-500 truncate">
                  {currentTrack.artist} · {currentTrack.album}
                </p>
              </div>
            </div>

            {/* Transport Controls */}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => updateSettings({ shuffleEnabled: !settings.shuffleEnabled })}
                className={`min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center ${
                  settings.shuffleEnabled
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                    : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
                title="Shuffle"
              >
                <Shuffle className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={handlePrevTrack}
                className="min-h-[40px] min-w-[40px] rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center"
                title="Previous"
              >
                <SkipBack className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={handleTogglePlayPause}
                className="w-11 h-11 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white flex items-center justify-center"
                title={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
              </button>
              <button
                type="button"
                onClick={() => handleNextTrack(false)}
                className="min-h-[40px] min-w-[40px] rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center"
                title="Next"
              >
                <SkipForward className="w-5 h-5" />
              </button>
              <button
                type="button"
                onClick={cycleRepeatMode}
                className={`min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center ${
                  settings.repeatMode !== 'off'
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                    : 'text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
                title={`Repeat: ${settings.repeatMode}`}
              >
                {settings.repeatMode === 'one' ? (
                  <Repeat1 className="w-4 h-4" />
                ) : (
                  <Repeat className="w-4 h-4" />
                )}
              </button>
            </div>

            {/* Speed & Volume */}
            <div className="flex items-center gap-2">
              <select
                value={settings.defaultSpeed}
                onChange={(e) => {
                  const spd = Number(e.target.value);
                  updateSettings({ defaultSpeed: spd });
                  if (audioElRef.current) audioElRef.current.playbackRate = spd;
                }}
                className="min-h-[36px] px-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs font-semibold tabular-nums"
                aria-label="Playback speed"
              >
                {SPEED_OPTIONS.map((s) => (
                  <option key={s} value={s}>
                    {s}x
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => {
                  const next = !muted;
                  setMuted(next);
                  if (audioElRef.current) {
                    audioElRef.current.volume = next ? 0 : settings.defaultVolume;
                  }
                }}
                className="p-2 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
                title={muted ? 'Unmute' : 'Mute'}
              >
                {muted || settings.defaultVolume === 0 ? (
                  <VolumeX className="w-4 h-4 text-rose-500" />
                ) : (
                  <Volume2 className="w-4 h-4 text-emerald-600" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : settings.defaultVolume}
                onChange={(e) => {
                  const vol = Number(e.target.value);
                  setMuted(vol === 0);
                  updateSettings({ defaultVolume: vol });
                  if (audioElRef.current) audioElRef.current.volume = vol;
                }}
                className="w-20 accent-emerald-600 hidden sm:block"
                aria-label="Volume"
              />
            </div>
          </div>
        </footer>
      )}

      {/* Playlist Picker Modal */}
      {playlistModalTrack && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold truncate">Add "{playlistModalTrack.title}" to Playlist</h3>
              <button
                type="button"
                onClick={() => setPlaylistModalTrack(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder="New playlist name..."
                className="flex-1 min-h-[40px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs"
              />
              <button
                type="button"
                onClick={() => void handleCreatePlaylist()}
                disabled={!newPlaylistName.trim()}
                className="min-h-[40px] px-3 rounded-xl bg-emerald-600 disabled:opacity-40 text-white text-xs font-semibold"
              >
                Create
              </button>
            </div>
            <div className="space-y-1.5 max-h-56 overflow-y-auto">
              {playlists.map((pl) => {
                const inList = pl.trackIds.includes(playlistModalTrack.id);
                return (
                  <button
                    key={pl.id}
                    type="button"
                    onClick={() => void handleTogglePlaylistMembership(pl, playlistModalTrack.id)}
                    className={`w-full min-h-[42px] px-3 rounded-xl border flex items-center justify-between text-xs font-medium ${
                      inList
                        ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                        : 'border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <span>{pl.name}</span>
                    <span>{inList ? 'Added' : 'Add'}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Track Info Modal */}
      {infoTrack && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold">Audio File Information</h3>
              <button
                type="button"
                onClick={() => setInfoTrack(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-1.5 text-slate-600 dark:text-slate-300">
              <p><strong className="text-slate-900 dark:text-white">Title:</strong> {infoTrack.title}</p>
              <p><strong className="text-slate-900 dark:text-white">Artist:</strong> {infoTrack.artist}</p>
              <p><strong className="text-slate-900 dark:text-white">Album:</strong> {infoTrack.album}</p>
              <p><strong className="text-slate-900 dark:text-white">File:</strong> {infoTrack.fileName}</p>
              <p><strong className="text-slate-900 dark:text-white">Folder:</strong> {infoTrack.folderName}</p>
              <p><strong className="text-slate-900 dark:text-white">Duration:</strong> {formatDuration(infoTrack.durationSec)}</p>
              <p><strong className="text-slate-900 dark:text-white">Size:</strong> {formatSize(infoTrack.sizeBytes)}</p>
              <p><strong className="text-slate-900 dark:text-white">Format:</strong> {infoTrack.mimeType}</p>
              <p><strong className="text-slate-900 dark:text-white">Source:</strong> {infoTrack.origin}</p>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-5 space-y-4">
            <h3 className="text-base font-bold">Delete Audio Track?</h3>
            <p className="text-xs text-slate-500">
              Remove "{deleteTarget.fileName}" from AUDIO PLAYER? If folder/MediaStore delete access is granted, it will remove from storage too.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="min-h-[40px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  const target = deleteTarget;
                  setDeleteTarget(null);
                  const res = await deleteAudioTrack(target);
                  if (currentTrack?.id === target.id) {
                    setCurrentTrack(null);
                    setAudioSrcUrl('');
                    setIsPlaying(false);
                  }
                  await reloadAll(false);
                  showBanner(res.message);
                }}
                className="min-h-[40px] px-4 rounded-xl bg-rose-600 text-white text-xs font-semibold"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
