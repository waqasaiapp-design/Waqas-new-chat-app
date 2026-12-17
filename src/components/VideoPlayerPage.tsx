import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  Clock,
  Download,
  Film,
  Folder,
  FolderOpen,
  Heart,
  History,
  Inbox,
  Info,
  ListPlus,
  ListVideo,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Share2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Wifi,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import { Language, ThemeMode, UserProfile } from '../types/chat';
import {
  GrantedMediaRootRecord,
  MediaPermissionState,
} from '../types/photoGallery';
import {
  VideoHistoryEntry,
  VideoLibraryItem,
  VideoPlayerSectionTab,
  VideoPlayerSettings,
  VideoPlaylist,
  VideoSortField,
  VideoSortOrder,
} from '../types/videoPlayer';
import { VIDEO_PICKER_ACCEPT } from '../lib/videoCodecUtils';
import {
  getMediaAccessStatus,
  grantMediaFolderAccess,
  importMixedMediaFilesStrict,
  MediaSyncProgress,
  reauthorizeMediaRoots,
  removeMediaRoot,
  syncAllAccessibleMedia,
} from '../lib/deviceMediaAccess';
import {
  clearVideoHistory,
  deleteHistoryEntry,
  deletePlaylist,
  deleteVideoItem,
  getDefaultVideoPlayerSettings,
  listLibraryVideos,
  listPlaylists,
  listVideoHistory,
  loadVideoPlayerSettings,
  renameVideoItem,
  resolvePlayableVideoSource,
  saveDownloadedOrRemoteVideoToLibrary,
  savePlaylist,
  saveVideoPlayerSettings,
  toggleFavoriteVideo,
} from '../lib/videoLibraryStore';
import { VideoPlayerSettingsPanel } from './VideoPlayerSettingsPanel';
import { WaqasVideoPlaybackModal } from './WaqasVideoPlaybackModal';
import { UnifiedMediaSyncBanner } from './UnifiedMediaSyncBanner';

interface VideoPlayerPageProps {
  myProfile: UserProfile;
  language: Language;
  theme: ThemeMode;
  onThemeChange: (next: ThemeMode) => void;
  onLanguageChange: (next: Language) => void;
  onOpenNearbyShare?: () => void;
  initialVideoUrlRequest?: { url: string; fileName: string; title?: string } | null;
  onConsumedInitialVideoRequest?: () => void;
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const VideoPlayerPage: React.FC<VideoPlayerPageProps> = ({
  myProfile,
  language,
  theme,
  onThemeChange,
  onLanguageChange,
  onOpenNearbyShare,
  initialVideoUrlRequest,
  onConsumedInitialVideoRequest,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const [section, setSection] = useState<VideoPlayerSectionTab>('all');
  const [videos, setVideos] = useState<VideoLibraryItem[]>([]);
  const [playlists, setPlaylists] = useState<VideoPlaylist[]>([]);
  const [history, setHistory] = useState<VideoHistoryEntry[]>([]);
  const [settings, setSettings] = useState<VideoPlayerSettings>(getDefaultVideoPlayerSettings());
  const [loading, setLoading] = useState<boolean>(true);
  const [syncProgress, setSyncProgress] = useState<MediaSyncProgress | null>(null);
  const [permissionState, setPermissionState] = useState<MediaPermissionState>('not-granted');
  const [grantedRoots, setGrantedRoots] = useState<GrantedMediaRootRecord[]>([]);
  const [supportsDirPicker, setSupportsDirPicker] = useState<boolean>(true);
  const [hasNativeBridge, setHasNativeBridge] = useState<boolean>(false);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortField, setSortField] = useState<VideoSortField>('date');
  const [sortOrder, setSortOrder] = useState<VideoSortOrder>('desc');
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string>('');
  const [brokenThumbIds, setBrokenThumbIds] = useState<Record<string, boolean>>({});

  // Playback modal state
  const [activePlayback, setActivePlayback] = useState<{
    video: VideoLibraryItem;
    queue: VideoLibraryItem[];
  } | null>(null);

  // Action modals
  const [detailsItem, setDetailsItem] = useState<VideoLibraryItem | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ item: VideoLibraryItem; value: string } | null>(
    null
  );
  const [deleteTarget, setDeleteTarget] = useState<VideoLibraryItem | null>(null);
  const [playlistModalVideo, setPlaylistModalVideo] = useState<VideoLibraryItem | null>(null);
  const [newPlaylistName, setNewPlaylistName] = useState<string>('');
  const [savingOfflineId, setSavingOfflineId] = useState<string | null>(null);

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
        const [vList, pList, hList, sData, access] = await Promise.all([
          listLibraryVideos(),
          listPlaylists(),
          listVideoHistory(),
          loadVideoPlayerSettings(),
          getMediaAccessStatus(),
        ]);
        setVideos(vList);
        setPlaylists(pList);
        setHistory(hList);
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

  // Automatic discovery on open, window focus, visibility change, and periodic background check
  useEffect(() => {
    void reloadAll(true);

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void reloadAll(true);
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void reloadAll(true);
      }
    }, 25000);

    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.clearInterval(interval);
    };
  }, [reloadAll]);

  // Support launching a video directly from a chat message
  useEffect(() => {
    if (!initialVideoUrlRequest) return;
    let cancelled = false;
    (async () => {
      const entry = await saveDownloadedOrRemoteVideoToLibrary({
        fileName: initialVideoUrlRequest.fileName || 'chat_video.mp4',
        remoteUrl: initialVideoUrlRequest.url,
        folderName: 'WAQAS Chat Videos',
        origin: 'chat-download',
      });
      if (cancelled) return;
      await reloadAll(false);
      setActivePlayback({ video: entry, queue: [entry] });
      onConsumedInitialVideoRequest?.();
    })();
    return () => {
      cancelled = true;
    };
  }, [initialVideoUrlRequest, onConsumedInitialVideoRequest, reloadAll]);

  const handleFallbackFiles = async (
    fileList: FileList | null,
    origin: 'local-file' | 'folder-handle' = 'local-file'
  ) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    setSyncProgress({
      phase: 'videos',
      message: 'Discovering selected videos & separating photos...',
      done: 0,
      total: files.length,
    });
    const res = await importMixedMediaFilesStrict({
      files,
      origin,
      onProgress: (p) => setSyncProgress(p),
    });
    setSyncProgress(null);
    await reloadAll(false);
    showBanner(
      `Imported ${res.addedVideos} video(s)${
        res.addedPhotos > 0 ? `, ${res.addedPhotos} photo(s)` : ''
      }${res.addedAudio > 0 ? `, ${res.addedAudio} song(s)` : ''} across your libraries.`
    );
  };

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
        `Folder "${res.folderName}" connected — auto-discovered ${res.summary?.newVideos ?? 0} new video(s).`
      );
      return;
    }
    setSyncProgress(null);
    if (res.outcome === 'unsupported') {
      folderInputRef.current?.click();
    }
  };

  const handleReallowAccess = async () => {
    const res = await reauthorizeMediaRoots({
      myUid: myProfile.uid,
      onProgress: (p) => setSyncProgress(p.phase === 'done' ? null : p),
    });
    setSyncProgress(null);
    await reloadAll(false);
    if (res.grantedCount > 0) {
      showBanner(`Restored folder permission (${res.grantedCount} folder) and refreshed videos.`);
    } else {
      showBanner('Folder permission was not granted.');
    }
  };

  // Save a remote chat video locally into IndexedDB for offline playback
  const handleSaveOffline = async (item: VideoLibraryItem) => {
    if (!item.remoteUrl || savingOfflineId) return;
    setSavingOfflineId(item.id);
    try {
      const resp = await fetch(item.remoteUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      if (blob.size > 150 * 1024 * 1024) {
        showBanner('Video exceeds 150 MB browser IndexedDB offline cache limit. Use browser download instead.');
        return;
      }
      await saveDownloadedOrRemoteVideoToLibrary({
        fileName: item.fileName,
        remoteUrl: item.remoteUrl,
        blob,
        folderName: 'WAQAS Offline Downloads',
        origin: 'chat-download',
        sourceConvId: item.sourceConvId,
      });
      await reloadAll(false);
      showBanner(`Saved "${item.title}" to Offline Downloads.`);
    } catch {
      showBanner('Could not download video for offline cache (check internet or CORS settings).');
    } finally {
      setSavingOfflineId(null);
    }
  };

  const handleShareVideo = async (item: VideoLibraryItem) => {
    const resolved = await resolvePlayableVideoSource(item);
    try {
      if (resolved.ok && resolved.blob && 'canShare' in navigator) {
        const file =
          resolved.blob instanceof File
            ? resolved.blob
            : new File([resolved.blob], item.fileName, { type: item.mimeType || 'video/mp4' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: item.title,
            text: `Shared via WAQAS VIDEO PLAYER`,
          });
          if (resolved.revokeOnCleanup) URL.revokeObjectURL(resolved.url);
          return;
        }
      }
      if (item.remoteUrl && 'share' in navigator) {
        await navigator.share({ title: item.title, url: item.remoteUrl });
        if (resolved.ok && resolved.revokeOnCleanup) URL.revokeObjectURL(resolved.url);
        return;
      }
      if (resolved.ok) {
        const a = document.createElement('a');
        a.href = resolved.url;
        a.download = item.fileName;
        a.click();
        showBanner('Started browser download so you can share the file.');
        if (resolved.revokeOnCleanup) {
          window.setTimeout(() => URL.revokeObjectURL(resolved.url), 1500);
        }
      } else {
        showBanner('Relink the file once before sharing it from this device.');
      }
    } catch {
      if (resolved.ok && resolved.revokeOnCleanup) URL.revokeObjectURL(resolved.url);
    }
  };

  const handleToggleFavorite = async (id: string) => {
    await toggleFavoriteVideo(id);
    await reloadAll(false);
  };

  const handleConfirmRename = async () => {
    if (!renameTarget) return;
    const res = await renameVideoItem(renameTarget.item.id, renameTarget.value);
    setRenameTarget(null);
    await reloadAll(false);
    showBanner(res.message);
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    await deleteVideoItem(deleteTarget.id);
    setDeleteTarget(null);
    await reloadAll(false);
    showBanner('Video removed from WAQAS VIDEO PLAYER library.');
  };

  const handleCreatePlaylistAndAdd = async () => {
    const clean = newPlaylistName.trim();
    if (!clean) return;
    const now = Date.now();
    const pl: VideoPlaylist = {
      id: `pl_${now}_${Math.random().toString(36).slice(2, 7)}`,
      name: clean,
      videoIds: playlistModalVideo ? [playlistModalVideo.id] : [],
      createdAtMs: now,
      updatedAtMs: now,
    };
    await savePlaylist(pl);
    setNewPlaylistName('');
    await reloadAll(false);
    showBanner(`Created playlist "${pl.name}".`);
  };

  const handleTogglePlaylistMembership = async (pl: VideoPlaylist, videoId: string) => {
    const exists = pl.videoIds.includes(videoId);
    const nextIds = exists
      ? pl.videoIds.filter((id) => id !== videoId)
      : [...pl.videoIds, videoId];
    await savePlaylist({ ...pl, videoIds: nextIds, updatedAtMs: Date.now() });
    await reloadAll(false);
  };

  // Filter & Sort computed videos
  const filteredAndSorted = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = videos.filter((v) => {
      if (q) {
        const hay = `${v.title} ${v.fileName} ${v.folderName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (section === 'recent') return v.lastPlayedAtMs !== null;
      if (section === 'continue') {
        return v.lastPositionSec > 3 && (v.durationSec <= 0 || v.lastPositionSec < v.durationSec - 4);
      }
      if (section === 'favorites') return v.isFavorite;
      if (section === 'downloads') {
        return v.origin === 'chat-download' || v.origin === 'converted' || Boolean(v.hasStoredBlob);
      }
      if (section === 'received') {
        return v.origin === 'waqas-share' || Boolean(v.nearbyMessageId);
      }
      if (section === 'folders' && selectedFolder) {
        return v.folderName === selectedFolder;
      }
      return true;
    });

    const sorted = [...list].sort((a, b) => {
      if (section === 'recent') {
        return (b.lastPlayedAtMs || 0) - (a.lastPlayedAtMs || 0);
      }
      if (section === 'added') {
        return (b.fileModifiedAtMs || b.addedAtMs) - (a.fileModifiedAtMs || a.addedAtMs);
      }
      let cmp = 0;
      if (sortField === 'name') cmp = a.title.localeCompare(b.title);
      else if (sortField === 'size') cmp = a.sizeBytes - b.sizeBytes;
      else if (sortField === 'duration') cmp = a.durationSec - b.durationSec;
      else cmp = (a.fileModifiedAtMs || a.addedAtMs) - (b.fileModifiedAtMs || b.addedAtMs);
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    return sorted;
  }, [videos, searchQuery, section, selectedFolder, sortField, sortOrder]);

  // Folder groups
  const folderGroups = useMemo(() => {
    const map = new Map<string, { name: string; count: number; totalBytes: number }>();
    for (const v of videos) {
      const f = v.folderName || 'Selected Videos';
      const prev = map.get(f) || { name: f, count: 0, totalBytes: 0 };
      prev.count += 1;
      prev.totalBytes += v.sizeBytes || 0;
      map.set(f, prev);
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [videos]);

  const activePlaylist = useMemo(
    () => playlists.find((p) => p.id === selectedPlaylistId) || null,
    [playlists, selectedPlaylistId]
  );

  const activePlaylistVideos = useMemo(() => {
    if (!activePlaylist) return [];
    const byId = new Map(videos.map((v) => [v.id, v]));
    return activePlaylist.videoIds
      .map((id) => byId.get(id))
      .filter((v): v is VideoLibraryItem => Boolean(v));
  }, [activePlaylist, videos]);

  const sectionTabs: Array<{
    id: VideoPlayerSectionTab;
    label: string;
    icon: React.ReactNode;
  }> = [
    { id: 'all', label: t(language, 'videoAll'), icon: <Film className="w-4 h-4" /> },
    { id: 'folders', label: t(language, 'videoFolders'), icon: <Folder className="w-4 h-4" /> },
    { id: 'added', label: t(language, 'videoAddedRecent'), icon: <Sparkles className="w-4 h-4" /> },
    { id: 'recent', label: t(language, 'videoRecent'), icon: <Clock className="w-4 h-4" /> },
    { id: 'continue', label: t(language, 'videoContinue'), icon: <Play className="w-4 h-4" /> },
    { id: 'favorites', label: t(language, 'videoFavorites'), icon: <Heart className="w-4 h-4" /> },
    { id: 'playlists', label: t(language, 'videoPlaylists'), icon: <ListVideo className="w-4 h-4" /> },
    { id: 'downloads', label: t(language, 'videoDownloads'), icon: <Download className="w-4 h-4" /> },
    { id: 'received', label: t(language, 'videoReceived'), icon: <Inbox className="w-4 h-4" /> },
    { id: 'history', label: t(language, 'videoHistory'), icon: <History className="w-4 h-4" /> },
    { id: 'settings', label: t(language, 'videoSettings'), icon: <Settings className="w-4 h-4" /> },
  ];

  const renderVideoCard = (item: VideoLibraryItem, queue: VideoLibraryItem[]) => {
    const progressPct =
      item.durationSec > 0 && item.lastPositionSec > 0
        ? Math.min(100, Math.round((item.lastPositionSec / item.durationSec) * 100))
        : 0;
    const canCacheOffline = Boolean(item.remoteUrl && !item.hasStoredBlob && !item.nearbyMessageId);

    return (
      <article
        key={item.id}
        className="group rounded-2xl border border-emerald-100 dark:border-slate-800 bg-white dark:bg-[#111B21] overflow-hidden hover:border-emerald-300 dark:hover:border-emerald-700 transition-colors flex flex-col"
      >
        {/* Thumbnail */}
        <button
          type="button"
          onClick={() => setActivePlayback({ video: item, queue })}
          className="relative aspect-video w-full bg-emerald-950/90 overflow-hidden text-left"
        >
          {item.thumbnailDataUrl && !brokenThumbIds[item.id] ? (
            <img
              src={item.thumbnailDataUrl}
              alt={item.title}
              onError={() => setBrokenThumbIds((prev) => ({ ...prev, [item.id]: true }))}
              className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform"
            />
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center gap-1.5 text-emerald-200/80 bg-gradient-to-br from-emerald-950 to-slate-900">
              <Film className="w-8 h-8" />
              <span className="text-[11px] font-semibold uppercase tracking-wide">
                {item.container.toUpperCase()}
              </span>
            </div>
          )}

          <div className="absolute inset-0 bg-black/0 group-hover:bg-black/20 transition-colors flex items-center justify-center">
            <span className="w-11 h-11 rounded-full bg-emerald-600/95 text-white flex items-center justify-center shadow-md opacity-90 group-hover:scale-105 transition-transform">
              <Play className="w-5 h-5 ml-0.5" />
            </span>
          </div>

          {item.durationSec > 0 && (
            <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/75 text-white text-[11px] font-mono tabular-nums">
              {formatDuration(item.durationSec)}
            </span>
          )}

          {progressPct > 0 && (
            <div className="absolute bottom-0 left-0 right-0 h-1 bg-white/25">
              <div className="h-full bg-emerald-500" style={{ width: `${progressPct}%` }} />
            </div>
          )}
        </button>

        {/* Body */}
        <div className="p-3.5 flex-1 flex flex-col justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex items-start justify-between gap-2">
              <button
                type="button"
                onClick={() => setActivePlayback({ video: item, queue })}
                className="text-left min-w-0 flex-1"
              >
                <h3 className="text-sm font-semibold text-slate-900 dark:text-white truncate hover:text-emerald-700 dark:hover:text-emerald-400">
                  {item.title}
                </h3>
              </button>
              <button
                type="button"
                onClick={() => void handleToggleFavorite(item.id)}
                className="p-1.5 rounded-lg hover:bg-emerald-50 dark:hover:bg-slate-800 shrink-0"
                title={item.isFavorite ? 'Remove favorite' : 'Add to favorites'}
                aria-label="Toggle favorite"
              >
                <Heart
                  className={`w-4 h-4 ${
                    item.isFavorite ? 'fill-rose-500 text-rose-500' : 'text-slate-400'
                  }`}
                />
              </button>
            </div>

            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
              {item.qualityLabel !== 'Unknown' ? item.qualityLabel : item.container.toUpperCase()}
              {` · ${formatSize(item.sizeBytes)}`}
              {` · ${new Date(item.fileModifiedAtMs || item.addedAtMs).toLocaleDateString()}`}
              {` · ${item.folderName}`}
            </p>
          </div>

          {/* Actions Row */}
          <div className="flex items-center justify-between gap-1 pt-2 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              onClick={() => setActivePlayback({ video: item, queue })}
              className="min-h-[38px] px-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 text-xs font-semibold flex items-center gap-1.5"
            >
              <Play className="w-3.5 h-3.5" />
              <span>{progressPct > 0 ? 'Resume' : 'Play'}</span>
            </button>

            <div className="flex items-center gap-0.5">
              {canCacheOffline && (
                <button
                  type="button"
                  disabled={savingOfflineId === item.id}
                  onClick={() => void handleSaveOffline(item)}
                  className="p-2 rounded-lg text-emerald-600 hover:bg-emerald-50 dark:hover:bg-slate-800"
                  title="Download for Offline Playback"
                >
                  <Download className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setPlaylistModalVideo(item)}
                className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                title="Add to Playlist"
              >
                <ListPlus className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => void handleShareVideo(item)}
                className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                title="Share"
              >
                <Share2 className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setDetailsItem(item)}
                className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                title="File & Codec Details"
              >
                <Info className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setRenameTarget({ item, value: item.title })}
                className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                title="Rename"
              >
                <Pencil className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setDeleteTarget(item)}
                className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                title="Delete"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </article>
    );
  };

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#F4FBF7] dark:bg-[#0B141A]">
      {/* Hidden inputs for standard browsers */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={VIDEO_PICKER_ACCEPT}
        className="hidden"
        onChange={(e) => {
          void handleFallbackFiles(e.target.files, 'local-file');
          e.target.value = '';
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        className="hidden"
        onChange={(e) => {
          void handleFallbackFiles(e.target.files, 'folder-handle');
          e.target.value = '';
        }}
      />

      {/* Top Header */}
      <header className="bg-white dark:bg-[#111B21] border-b border-emerald-100 dark:border-slate-800 px-4 sm:px-6 py-4 space-y-3 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
              <Film className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="font-display font-bold text-lg sm:text-xl text-slate-900 dark:text-white truncate">
                {t(language, 'videoPlayerTitle')}
              </h1>
              <p className="text-xs text-emerald-700 dark:text-emerald-400 tabular-nums">
                {videos.length} video(s) · {t(language, 'tagline')}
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
                className={`min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center gap-2 ${
                  permissionState === 'granted'
                    ? 'border border-emerald-200 dark:border-slate-700 bg-emerald-50/70 dark:bg-slate-800 text-emerald-800 dark:text-emerald-300'
                    : 'bg-emerald-600 hover:bg-emerald-700 text-white'
                }`}
              >
                <FolderOpen className="w-4 h-4" />
                <span>
                  {permissionState === 'granted'
                    ? 'Add Media Folder'
                    : t(language, 'grantMediaAccess')}
                </span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className={`min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center gap-2 ${
                supportsDirPicker
                  ? 'border border-emerald-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-slate-800 text-emerald-800 dark:text-emerald-300'
                  : 'bg-emerald-600 hover:bg-emerald-700 text-white'
              }`}
            >
              <Upload className="w-4 h-4" />
              <span>Select Multiple Videos</span>
            </button>

            <button
              type="button"
              onClick={() => void reloadAll(true)}
              className="min-h-[44px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-semibold flex items-center gap-1.5"
              title={t(language, 'refreshLibrary')}
            >
              <RefreshCw
                className={`w-4 h-4 ${syncProgress ? 'animate-spin text-emerald-600' : ''}`}
              />
              <span className="hidden sm:inline">{t(language, 'refreshLibrary')}</span>
            </button>
          </div>
        </div>

        {/* Search & Sort Controls (hidden inside settings) */}
        {section !== 'settings' && (
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-slate-400 absolute top-3 left-3.5" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t(language, 'searchVideos')}
                className="w-full min-h-[42px] pl-10 pr-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>

            <div className="flex items-center gap-1.5">
              <select
                value={sortField}
                onChange={(e) => setSortField(e.target.value as VideoSortField)}
                className="min-h-[42px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-xs font-medium"
                aria-label="Sort videos by"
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
                title={`Order: ${sortOrder === 'asc' ? 'Ascending' : 'Descending'}`}
              >
                <ArrowUpDown className="w-3.5 h-3.5 text-emerald-600" />
                <span className="uppercase">{sortOrder}</span>
              </button>
            </div>
          </div>
        )}

        {/* Section Navigation Strip (All 10 Sections) */}
        <nav className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar">
          {sectionTabs.map((tab) => {
            const active = section === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setSection(tab.id);
                  if (tab.id !== 'folders') setSelectedFolder(null);
                  if (tab.id !== 'playlists') setSelectedPlaylistId(null);
                }}
                className={`min-h-[40px] px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap transition-colors shrink-0 ${
                  active
                    ? 'bg-emerald-600 text-white'
                    : 'bg-emerald-50/70 dark:bg-slate-800/70 text-slate-700 dark:text-slate-300 hover:bg-emerald-100 dark:hover:bg-slate-800'
                }`}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>
      </header>

      {/* Main Content Area */}
      <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
        {syncProgress && (
          <div className="px-4 py-3 rounded-xl bg-white dark:bg-[#111B21] border border-emerald-200 dark:border-emerald-800 flex items-center gap-3 text-xs">
            <Loader2 className="w-4 h-4 animate-spin text-emerald-600 shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                {syncProgress.message}
              </p>
              {syncProgress.total > 0 && (
                <div className="mt-1.5 h-1.5 rounded-full bg-emerald-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-emerald-600 transition-all"
                    style={{
                      width: `${Math.min(100, Math.round((syncProgress.done / syncProgress.total) * 100))}%`,
                    }}
                  />
                </div>
              )}
            </div>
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

        {permissionState === 'needs-reprompt' && section !== 'settings' && (
          <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-200 dark:border-emerald-800 p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5 text-xs max-w-2xl">
              <p className="font-bold text-slate-900 dark:text-white">
                Folder permission paused after browser restart
              </p>
              <p className="text-slate-500">
                Tap "Re-allow Folder Access" once to refresh your linked folders (
                {grantedRoots.map((r) => r.name).join(', ')}) automatically.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleReallowAccess()}
              className="min-h-[42px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
            >
              {t(language, 'reallowMediaAccess')}
            </button>
          </div>
        )}

        {!hasNativeBridge && (!supportsDirPicker || videos.length === 0) && section !== 'settings' && (
          <UnifiedMediaSyncBanner
            language={language}
            hasNativeBridge={hasNativeBridge}
            supportsDirectoryPicker={supportsDirPicker}
            onFilesPicked={(files) => void handleFallbackFiles(files, 'local-file')}
          />
        )}

        {grantedRoots.length > 0 && permissionState === 'granted' && section !== 'settings' && (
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

        {section === 'settings' ? (
          <VideoPlayerSettingsPanel
            settings={settings}
            language={language}
            theme={theme}
            historyCount={history.length}
            onChange={(next) => {
              setSettings(next);
              void saveVideoPlayerSettings(next);
            }}
            onThemeChange={onThemeChange}
            onLanguageChange={onLanguageChange}
            onClearHistory={async () => {
              await clearVideoHistory();
              await reloadAll(false);
            }}
          />
        ) : section === 'history' ? (
          <div className="max-w-4xl mx-auto space-y-3">
            {history.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-10 text-center space-y-2">
                <History className="w-8 h-8 text-emerald-600 mx-auto" />
                <p className="text-sm font-semibold">No video playback history yet</p>
                <p className="text-xs text-slate-500">
                  Videos you play in WAQAS VIDEO PLAYER appear here with timestamp and progress.
                </p>
              </div>
            ) : (
              history.map((entry) => {
                const matchedVideo = videos.find((v) => v.id === entry.videoId);
                return (
                  <div
                    key={entry.id}
                    className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-3 flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-24 aspect-video rounded-xl bg-emerald-950 overflow-hidden shrink-0 flex items-center justify-center">
                        {entry.thumbnailDataUrl && !brokenThumbIds[`h_${entry.id}`] ? (
                          <img
                            src={entry.thumbnailDataUrl}
                            alt={entry.title}
                            onError={() =>
                              setBrokenThumbIds((prev) => ({ ...prev, [`h_${entry.id}`]: true }))
                            }
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <Film className="w-5 h-5 text-emerald-300" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold truncate">{entry.title}</p>
                        <p className="text-[11px] text-slate-500 tabular-nums">
                          {new Date(entry.playedAtMs).toLocaleString()} ·{' '}
                          {formatDuration(entry.positionSec)} / {formatDuration(entry.durationSec)}
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {matchedVideo && (
                        <button
                          type="button"
                          onClick={() =>
                            setActivePlayback({ video: matchedVideo, queue: [matchedVideo] })
                          }
                          className="min-h-[40px] px-3 rounded-xl bg-emerald-600 text-white text-xs font-semibold flex items-center gap-1.5"
                        >
                          <Play className="w-3.5 h-3.5" />
                          <span>Play</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={async () => {
                          await deleteHistoryEntry(entry.id);
                          await reloadAll(false);
                        }}
                        className="p-2 rounded-xl text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                        title="Remove entry"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : section === 'playlists' && !activePlaylist ? (
          <div className="max-w-4xl mx-auto space-y-4">
            <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-4 flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder="Create new playlist (e.g. Tutorials, Movies, Family)..."
                className="flex-1 min-w-[200px] min-h-[42px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs"
              />
              <button
                type="button"
                onClick={() => void handleCreatePlaylistAndAdd()}
                disabled={!newPlaylistName.trim()}
                className="min-h-[42px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-semibold flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                <span>Create Playlist</span>
              </button>
            </div>

            {playlists.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-10 text-center space-y-2">
                <ListVideo className="w-8 h-8 text-emerald-600 mx-auto" />
                <p className="text-sm font-semibold">No playlists created yet</p>
                <p className="text-xs text-slate-500">
                  Create a playlist above or tap the playlist icon on any video card.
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
                      <p className="text-xs text-slate-500 tabular-nums">
                        {pl.videoIds.length} video(s)
                      </p>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await deletePlaylist(pl.id);
                        await reloadAll(false);
                      }}
                      className="p-2 rounded-xl text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                      title="Delete playlist"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : section === 'playlists' && activePlaylist ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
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
              {activePlaylistVideos.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    setActivePlayback({
                      video: activePlaylistVideos[0],
                      queue: activePlaylistVideos,
                    })
                  }
                  className="min-h-[42px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-semibold flex items-center gap-1.5"
                >
                  <Play className="w-4 h-4" />
                  <span>Play All ({activePlaylistVideos.length})</span>
                </button>
              )}
            </div>
            {activePlaylistVideos.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-8 text-center text-xs text-slate-500">
                This playlist has no videos yet. Add videos from All Videos.
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {activePlaylistVideos.map((v) => renderVideoCard(v, activePlaylistVideos))}
              </div>
            )}
          </div>
        ) : section === 'folders' && !selectedFolder ? (
          <div className="max-w-5xl mx-auto">
            {folderGroups.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-10 text-center space-y-3">
                <FolderOpen className="w-9 h-9 text-emerald-600 mx-auto" />
                <p className="text-sm font-semibold">No video folders scanned yet</p>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Grant access to your device Movies / DCIM / Download folder once so VIDEO GALLERY organizes your videos by folder automatically.
                </p>
                <button
                  type="button"
                  onClick={() => void handleGrantMediaAccess()}
                  className="min-h-[44px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
                >
                  {t(language, 'grantMediaAccess')}
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {folderGroups.map((grp) => (
                  <button
                    key={grp.name}
                    type="button"
                    onClick={() => setSelectedFolder(grp.name)}
                    className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 hover:border-emerald-400 p-4 flex items-center gap-3.5 text-left transition-colors"
                  >
                    <div className="w-12 h-12 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 flex items-center justify-center shrink-0">
                      <Folder className="w-6 h-6" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-bold truncate">{grp.name}</p>
                      <p className="text-xs text-slate-500 tabular-nums">
                        {grp.count} video(s) · {formatSize(grp.totalBytes)}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {section === 'folders' && selectedFolder && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedFolder(null)}
                  className="min-h-[40px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs font-semibold"
                >
                  All Folders
                </button>
                <h2 className="text-base font-bold truncate">{selectedFolder}</h2>
              </div>
            )}

            {section === 'received' && onOpenNearbyShare && (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 text-xs">
                  <Wifi className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>
                    Received WAQAS NEARBY SHARE and incoming chat videos appear here for offline playback.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={onOpenNearbyShare}
                  className="min-h-[38px] px-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 text-xs font-semibold"
                >
                  Open WAQAS SHARE
                </button>
              </div>
            )}

            {loading ? (
              <div className="p-10 text-center text-xs text-slate-500">Loading offline video library...</div>
            ) : filteredAndSorted.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-10 text-center space-y-3 max-w-xl mx-auto">
                <Film className="w-10 h-10 text-emerald-600 mx-auto" />
                <h3 className="text-base font-bold">{t(language, 'noVideosYet')}</h3>
                <p className="text-xs text-slate-500 leading-relaxed">{t(language, 'noVideosHint')}</p>
                {!supportsDirPicker && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-400">
                    This mobile browser limits direct background directory handles; select your media folder with the Android picker, or use a native Android MediaStore wrapper for zero-prompt full storage scanning.
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleGrantMediaAccess()}
                    className="min-h-[44px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-semibold flex items-center gap-2"
                  >
                    <FolderOpen className="w-4 h-4" />
                    <span>{t(language, 'grantMediaAccess')}</span>
                  </button>
                  {!supportsDirPicker && (
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="min-h-[44px] px-4 rounded-xl border border-emerald-200 dark:border-slate-700 text-xs font-semibold"
                    >
                      Select Videos
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {filteredAndSorted.map((v) => renderVideoCard(v, filteredAndSorted))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Active Playback Modal */}
      {activePlayback && (
        <WaqasVideoPlaybackModal
          video={activePlayback.video}
          playlistQueue={activePlayback.queue}
          settings={settings}
          language={language}
          onClose={() => setActivePlayback(null)}
          onVideoUpdated={() => void reloadAll(false)}
          onSelectVideo={(nextItem) =>
            setActivePlayback({ video: nextItem, queue: activePlayback.queue })
          }
          onSettingsChange={(next) => {
            setSettings(next);
            void saveVideoPlayerSettings(next);
          }}
        />
      )}

      {/* Details Modal */}
      {detailsItem && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold">Video & Codec Details</h3>
              <button
                type="button"
                onClick={() => setDetailsItem(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-1.5 text-xs text-slate-600 dark:text-slate-300">
              <p><span className="font-semibold">Title:</span> {detailsItem.title}</p>
              <p><span className="font-semibold">File Name:</span> {detailsItem.fileName}</p>
              <p><span className="font-semibold">Folder:</span> {detailsItem.folderName}</p>
              <p><span className="font-semibold">Origin:</span> {detailsItem.origin}</p>
              <p><span className="font-semibold">Size:</span> {formatSize(detailsItem.sizeBytes)}</p>
              <p><span className="font-semibold">Duration:</span> {formatDuration(detailsItem.durationSec)}</p>
              <p>
                <span className="font-semibold">Resolution:</span>{' '}
                {detailsItem.width > 0 ? `${detailsItem.width}×${detailsItem.height}` : 'Unknown'} ({detailsItem.qualityLabel})
              </p>
              <p><span className="font-semibold">Container:</span> {detailsItem.container.toUpperCase()}</p>
              <p><span className="font-semibold">Video Codec:</span> {detailsItem.detectedVideoCodec}</p>
              <p><span className="font-semibold">Audio Codec:</span> {detailsItem.detectedAudioCodec}</p>
              <p className="pt-1 text-emerald-700 dark:text-emerald-400">
                {detailsItem.compatibilityReason}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Rename Modal */}
      {renameTarget && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-5 space-y-4">
            <h3 className="text-base font-bold">Rename Video</h3>
            <input
              type="text"
              value={renameTarget.value}
              onChange={(e) => setRenameTarget({ ...renameTarget, value: e.target.value })}
              className="w-full min-h-[44px] px-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="min-h-[40px] px-4 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmRename()}
                className="min-h-[40px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
              >
                Save Name
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-5 space-y-4">
            <h3 className="text-base font-bold">Remove Video from Library?</h3>
            <p className="text-xs text-slate-500">
              "{deleteTarget.title}" will be removed from WAQAS VIDEO PLAYER library and playlists. Original device files outside IndexedDB are left untouched.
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
                onClick={() => void handleConfirmDelete()}
                className="min-h-[40px] px-4 rounded-xl bg-rose-600 text-white text-xs font-semibold"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add to Playlist Modal */}
      {playlistModalVideo && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold">Add to Playlist</h3>
              <button
                type="button"
                onClick={() => setPlaylistModalVideo(null)}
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
                disabled={!newPlaylistName.trim()}
                onClick={() => void handleCreatePlaylistAndAdd()}
                className="min-h-[40px] px-3.5 rounded-xl bg-emerald-600 disabled:opacity-40 text-white text-xs font-semibold"
              >
                Create
              </button>
            </div>
            <div className="max-h-52 overflow-y-auto space-y-1.5">
              {playlists.length === 0 ? (
                <p className="text-xs text-slate-500 text-center py-3">
                  Create a playlist above to add "{playlistModalVideo.title}".
                </p>
              ) : (
                playlists.map((pl) => {
                  const included = pl.videoIds.includes(playlistModalVideo.id);
                  return (
                    <button
                      key={pl.id}
                      type="button"
                      onClick={() =>
                        void handleTogglePlaylistMembership(pl, playlistModalVideo.id)
                      }
                      className={`w-full min-h-[42px] px-3 rounded-xl border text-left text-xs font-semibold flex items-center justify-between ${
                        included
                          ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
                          : 'border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      <span className="truncate">{pl.name}</span>
                      <span>{included ? 'Added' : 'Add'}</span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
