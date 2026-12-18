import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  Clock,
  Folder,
  FolderOpen,
  Heart,
  Image as ImageIcon,
  Inbox,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import { Language, UserProfile } from '../types/chat';
import {
  GrantedMediaRootRecord,
  MediaPermissionState,
  PhotoGalleryFilterTab,
  PhotoLibraryItem,
  PhotoSortField,
  PhotoSortOrder,
} from '../types/photoGallery';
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
  getPhotoStorageSummary,
  IMAGE_PICKER_ACCEPT,
  listLibraryPhotos,
  PhotoStorageSummary,
  repairMissingPhotoThumbnail,
  toggleFavoritePhoto,
} from '../lib/photoGalleryStore';
import { PhotoLightboxModal } from './PhotoLightboxModal';
import { UnifiedMediaSyncBanner } from './UnifiedMediaSyncBanner';

interface PhotoGalleryPageProps {
  myProfile: UserProfile;
  language: Language;
  onOpenNearbyShare?: () => void;
}

function getDateGroupLabel(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 24 * 60 * 60 * 1000;
  const targetStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (targetStart === todayStart) return 'Today';
  if (targetStart === yesterdayStart) return 'Yesterday';
  return d.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const PhotoGalleryPage: React.FC<PhotoGalleryPageProps> = ({
  myProfile,
  language,
  onOpenNearbyShare,
}) => {
  const folderFallbackRef = useRef<HTMLInputElement | null>(null);
  const multiFallbackRef = useRef<HTMLInputElement | null>(null);

  const [photos, setPhotos] = useState<PhotoLibraryItem[]>([]);
  const [filterTab, setFilterTab] = useState<PhotoGalleryFilterTab>('all');
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [sortField, setSortField] = useState<PhotoSortField>('date');
  const [sortOrder, setSortOrder] = useState<PhotoSortOrder>('desc');

  const [permissionState, setPermissionState] = useState<MediaPermissionState>('not-granted');
  const [grantedRoots, setGrantedRoots] = useState<GrantedMediaRootRecord[]>([]);
  const [supportsDirPicker, setSupportsDirPicker] = useState<boolean>(true);
  const [hasNativeBridge, setHasNativeBridge] = useState<boolean>(false);
  const [syncProgress, setSyncProgress] = useState<MediaSyncProgress | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [bannerMsg, setBannerMsg] = useState<string>('');
  const [brokenThumbIds, setBrokenThumbIds] = useState<Record<string, boolean>>({});
  const [repairedThumbs, setRepairedThumbs] = useState<Record<string, string>>({});
  const [storageSummary, setStorageSummary] = useState<PhotoStorageSummary | null>(null);
  const repairedAttemptedRef = useRef<Set<string>>(new Set());

  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  const showBanner = useCallback((msg: string) => {
    setBannerMsg(msg);
    window.setTimeout(() => setBannerMsg(''), 4500);
  }, []);

  const refreshGallery = useCallback(
    async (withSync = true) => {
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
        const [list, access] = await Promise.all([
          listLibraryPhotos(),
          getMediaAccessStatus(),
        ]);
        const storage = await getPhotoStorageSummary(list).catch(() => null);
        setPhotos(list);
        setStorageSummary(storage);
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

  // Lazily repair missing thumbnails for locally stored photo blobs (up to 12 per refresh)
  useEffect(() => {
    const missing = photos
      .filter(
        (p) =>
          !p.thumbnailDataUrl &&
          !p.remoteUrl &&
          p.hasStoredBlob &&
          !repairedAttemptedRef.current.has(p.id)
      )
      .slice(0, 12);
    if (missing.length === 0) return;
    let active = true;
    missing.forEach((p) => repairedAttemptedRef.current.add(p.id));
    (async () => {
      for (const p of missing) {
        if (!active) break;
        const url = await repairMissingPhotoThumbnail(p);
        if (url && active) {
          setRepairedThumbs((prev) => ({ ...prev, [p.id]: url }));
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [photos]);

  // Automatic initial discovery + auto-refresh when tab/window regains focus or media changes
  useEffect(() => {
    void refreshGallery(true);

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void refreshGallery(true);
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);

    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshGallery(true);
      }
    }, 25000);

    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.clearInterval(interval);
    };
  }, [refreshGallery]);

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
      await refreshGallery(false);
      showBanner(
        `Folder "${res.folderName}" connected — auto-discovered ${res.summary?.newPhotos ?? 0} new photo(s).`
      );
      return;
    }
    setSyncProgress(null);
    if (res.outcome === 'unsupported') {
      // Fallback for Android browsers where showDirectoryPicker is disabled
      folderFallbackRef.current?.click();
    }
  };

  const handleReallowAccess = async () => {
    const res = await reauthorizeMediaRoots({
      myUid: myProfile.uid,
      onProgress: (p) => setSyncProgress(p.phase === 'done' ? null : p),
    });
    setSyncProgress(null);
    await refreshGallery(false);
    if (res.grantedCount > 0) {
      showBanner(`Restored folder permission (${res.grantedCount} folder) and refreshed photos.`);
    } else {
      showBanner('Folder permission was not granted.');
    }
  };

  const handleFallbackFiles = async (fileList: FileList | null, origin: 'folder-handle' | 'local-file') => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    setSyncProgress({
      phase: 'photos',
      message: 'Importing selected photos & separating videos...',
      done: 0,
      total: files.length,
    });
    const res = await importMixedMediaFilesStrict({
      files,
      origin,
      onProgress: (p) => setSyncProgress(p),
    });
    setSyncProgress(null);
    await refreshGallery(false);
    const quotaNote = res.photoQuotaExceeded
      ? ` — Warning: Storage is full, so ${res.photoFailedBlobCount} photo(s) were saved as thumbnails only.`
      : res.photoFailedBlobCount > 0
        ? ` — ${res.photoFailedBlobCount} photo(s) could not be stored offline.`
        : '';
    showBanner(
      `Imported ${res.addedPhotos} photo(s)${
        res.addedVideos > 0 ? `, ${res.addedVideos} video(s)` : ''
      }${res.addedAudio > 0 ? `, ${res.addedAudio} song(s)` : ''} across your libraries.${quotaNote}`
    );
  };

  const filteredAndSorted = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = photos.filter((p) => {
      if (q) {
        const hay = `${p.title} ${p.fileName} ${p.folderName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (filterTab === 'favorites') return p.isFavorite;
      if (filterTab === 'received') return p.origin === 'waqas-share' || Boolean(p.nearbyMessageId);
      if (filterTab === 'folders' && selectedFolder) return p.folderName === selectedFolder;
      return true;
    });

    return [...list].sort((a, b) => {
      if (filterTab === 'recent') {
        return (b.takenAtMs || b.addedAtMs) - (a.takenAtMs || a.addedAtMs);
      }
      let cmp = 0;
      if (sortField === 'name') cmp = a.title.localeCompare(b.title);
      else if (sortField === 'size') cmp = a.sizeBytes - b.sizeBytes;
      else cmp = (a.takenAtMs || a.addedAtMs) - (b.takenAtMs || b.addedAtMs);
      return sortOrder === 'asc' ? cmp : -cmp;
    });
  }, [photos, searchQuery, filterTab, selectedFolder, sortField, sortOrder]);

  // Group filtered photos by Date for Android Phone Gallery look
  const dateGroups = useMemo(() => {
    const groups: Array<{ dateLabel: string; items: Array<{ item: PhotoLibraryItem; flatIndex: number }> }> = [];
    const map = new Map<string, Array<{ item: PhotoLibraryItem; flatIndex: number }>>();
    filteredAndSorted.forEach((item, idx) => {
      const label = getDateGroupLabel(item.takenAtMs || item.addedAtMs);
      if (!map.has(label)) {
        const arr: Array<{ item: PhotoLibraryItem; flatIndex: number }> = [];
        map.set(label, arr);
        groups.push({ dateLabel: label, items: arr });
      }
      map.get(label)!.push({ item, flatIndex: idx });
    });
    return groups;
  }, [filteredAndSorted]);

  const folderGroups = useMemo(() => {
    const map = new Map<string, { name: string; count: number; totalBytes: number; cover: string }>();
    for (const p of photos) {
      const f = p.folderName || 'Device Photos';
      const prev = map.get(f) || {
        name: f,
        count: 0,
        totalBytes: 0,
        cover: p.thumbnailDataUrl || p.remoteUrl || '',
      };
      prev.count += 1;
      prev.totalBytes += p.sizeBytes || 0;
      if (!prev.cover && (p.thumbnailDataUrl || p.remoteUrl)) {
        prev.cover = p.thumbnailDataUrl || p.remoteUrl || '';
      }
      map.set(f, prev);
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [photos]);

  const filterTabs: Array<{ id: PhotoGalleryFilterTab; label: string; icon: React.ReactNode }> = [
    { id: 'all', label: t(language, 'photoAll'), icon: <ImageIcon className="w-4 h-4" /> },
    { id: 'recent', label: t(language, 'photoRecent'), icon: <Clock className="w-4 h-4" /> },
    { id: 'folders', label: t(language, 'photoFolders'), icon: <Folder className="w-4 h-4" /> },
    { id: 'favorites', label: t(language, 'photoFavorites'), icon: <Heart className="w-4 h-4" /> },
    { id: 'received', label: t(language, 'photoReceived'), icon: <Inbox className="w-4 h-4" /> },
  ];

  return (
    <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#F4FBF7] dark:bg-[#0B141A]">
      {/* Fallback inputs for browsers lacking showDirectoryPicker */}
      <input
        ref={folderFallbackRef}
        type="file"
        multiple
        webkitdirectory=""
        className="hidden"
        onChange={(e) => {
          void handleFallbackFiles(e.target.files, 'folder-handle');
          e.target.value = '';
        }}
      />
      <input
        ref={multiFallbackRef}
        type="file"
        multiple
        accept={IMAGE_PICKER_ACCEPT}
        className="hidden"
        onChange={(e) => {
          void handleFallbackFiles(e.target.files, 'local-file');
          e.target.value = '';
        }}
      />

      {/* Header */}
      <header className="bg-white dark:bg-[#111B21] border-b border-emerald-100 dark:border-slate-800 px-4 sm:px-6 py-4 space-y-3 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
              <ImageIcon className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="font-display font-bold text-lg sm:text-xl text-slate-900 dark:text-white truncate">
                {t(language, 'photoGalleryTitle')}
              </h1>
              <p className="text-xs text-emerald-700 dark:text-emerald-400 tabular-nums">
                {photos.length} photo(s)
                {storageSummary && storageSummary.totalPhotoBytes > 0
                  ? ` · ${formatSize(storageSummary.totalPhotoBytes)}`
                  : ''}
                {storageSummary && storageSummary.availableBytes !== null
                  ? ` · ${formatSize(storageSummary.availableBytes)} free`
                  : ''}
                {` · ${t(language, 'tagline')}`}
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
                  {permissionState === 'granted' ? 'Add Media Folder' : t(language, 'grantMediaAccess')}
                </span>
              </button>
            ) : null}

            <button
              type="button"
              onClick={() => multiFallbackRef.current?.click()}
              className={`min-h-[44px] px-4 rounded-xl text-xs font-semibold flex items-center gap-2 ${
                supportsDirPicker
                  ? 'border border-emerald-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-slate-800 text-emerald-800 dark:text-emerald-300'
                  : 'bg-emerald-600 hover:bg-emerald-700 text-white'
              }`}
            >
              <Upload className="w-4 h-4" />
              <span>Select Multiple Photos</span>
            </button>

            <button
              type="button"
              onClick={() => void refreshGallery(true)}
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
              placeholder={t(language, 'searchPhotos')}
              className="w-full min-h-[42px] pl-10 pr-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <select
              value={sortField}
              onChange={(e) => setSortField(e.target.value as PhotoSortField)}
              className="min-h-[42px] px-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-xs font-medium"
              aria-label="Sort photos by"
            >
              <option value="date">Sort: Date</option>
              <option value="name">Sort: Name</option>
              <option value="size">Sort: Size</option>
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

        {/* Filter Tabs */}
        <nav className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar">
          {filterTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setFilterTab(tab.id);
                if (tab.id !== 'folders') setSelectedFolder(null);
              }}
              className={`min-h-[40px] px-3.5 rounded-xl text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                filterTab === tab.id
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
        {/* Progress Indicator while Discovering */}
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

        {storageSummary?.lowStorage && (
          <div className="px-4 py-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2">
            <span>
              Low device/browser storage detected (
              {storageSummary.availableBytes !== null
                ? `${formatSize(storageSummary.availableBytes)} free`
                : 'nearly full'}
              ). Link folders directly instead of copying large photos into app storage.
            </span>
          </div>
        )}

        {/* Permission Notice Banner when needed */}
        {permissionState === 'needs-reprompt' && (
          <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-200 dark:border-emerald-800 p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5 text-xs max-w-2xl">
              <p className="font-bold text-slate-900 dark:text-white">
                Folder permission paused after browser restart
              </p>
              <p className="text-slate-500">
                Tap "Re-allow Folder Access" once to refresh your linked folders ({grantedRoots.map((r) => r.name).join(', ')}) automatically.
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

        {!hasNativeBridge && (!supportsDirPicker || photos.length === 0) && (
          <UnifiedMediaSyncBanner
            language={language}
            hasNativeBridge={hasNativeBridge}
            supportsDirectoryPicker={supportsDirPicker}
            onFilesPicked={(files) => void handleFallbackFiles(files, 'local-file')}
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
                    await refreshGallery(false);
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

        {/* Folders View */}
        {filterTab === 'folders' && !selectedFolder ? (
          folderGroups.length === 0 ? (
            <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-10 text-center space-y-3 max-w-xl mx-auto">
              <FolderOpen className="w-9 h-9 text-emerald-600 mx-auto" />
              <p className="text-sm font-bold">No photo folders discovered yet</p>
              <p className="text-xs text-slate-500">
                Grant access to your Pictures / DCIM / Download folder once so WAQAS PHOTO GALLERY can organize photos automatically.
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
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4">
              {folderGroups.map((grp) => (
                <button
                  key={grp.name}
                  type="button"
                  onClick={() => setSelectedFolder(grp.name)}
                  className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 hover:border-emerald-400 overflow-hidden text-left transition-colors"
                >
                  <div className="aspect-[4/3] bg-emerald-50 dark:bg-slate-900 overflow-hidden flex items-center justify-center">
                    {grp.cover && !brokenThumbIds[`fld_${grp.name}`] ? (
                      <img
                        src={grp.cover}
                        alt={grp.name}
                        referrerPolicy="no-referrer"
                        onError={() =>
                          setBrokenThumbIds((prev) => ({ ...prev, [`fld_${grp.name}`]: true }))
                        }
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <Folder className="w-8 h-8 text-emerald-600" />
                    )}
                  </div>
                  <div className="p-3">
                    <p className="text-sm font-bold truncate">{grp.name}</p>
                    <p className="text-[11px] text-slate-500 tabular-nums">
                      {grp.count} photo(s) · {formatSize(grp.totalBytes)}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          )
        ) : loading ? (
          <div className="p-10 text-center text-xs text-slate-500">
            {t(language, 'discoveringMedia')}
          </div>
        ) : filteredAndSorted.length === 0 ? (
          <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-100 dark:border-slate-800 p-8 sm:p-10 text-center space-y-4 max-w-xl mx-auto">
            <ImageIcon className="w-10 h-10 text-emerald-600 mx-auto" />
            <div className="space-y-1.5">
              <h3 className="text-base font-bold">{t(language, 'noPhotosYet')}</h3>
              <p className="text-xs text-slate-500 leading-relaxed">
                {t(language, 'noPhotosHint')}
              </p>
              {!supportsDirPicker && (
                <p className="text-[11px] text-amber-700 dark:text-amber-400 pt-1">
                  This mobile browser limits direct background directory handles; select a folder or photos using the Android picker, or install a native Android MediaStore wrapper for zero-prompt full storage scanning.
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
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
                  onClick={() => multiFallbackRef.current?.click()}
                  className="min-h-[44px] px-4 rounded-xl border border-emerald-200 dark:border-slate-700 text-xs font-semibold"
                >
                  Select Photos
                </button>
              )}
              {filterTab === 'received' && onOpenNearbyShare && (
                <button
                  type="button"
                  onClick={onOpenNearbyShare}
                  className="min-h-[44px] px-4 rounded-xl border border-emerald-200 dark:border-slate-700 text-xs font-semibold"
                >
                  Open WAQAS SHARE
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-6">
            {filterTab === 'folders' && selectedFolder && (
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

            {dateGroups.map((group) => (
              <section key={group.dateLabel} className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs sm:text-sm font-bold text-slate-700 dark:text-slate-200">
                    {group.dateLabel}
                  </h2>
                  <span className="text-[11px] text-slate-500 tabular-nums">
                    {group.items.length} photo(s)
                  </span>
                </div>

                <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-2 sm:gap-3">
                  {group.items.map(({ item, flatIndex }) => {
                    const thumb = !brokenThumbIds[item.id]
                      ? item.thumbnailDataUrl || repairedThumbs[item.id] || item.remoteUrl || ''
                      : '';
                    return (
                      <div
                        key={item.id}
                        className="group relative aspect-square rounded-xl overflow-hidden bg-emerald-50 dark:bg-slate-900 border border-emerald-100 dark:border-slate-800"
                      >
                        <button
                          type="button"
                          onClick={() => setLightboxIndex(flatIndex)}
                          className="w-full h-full block focus:outline-none"
                          title={item.title}
                        >
                          {thumb ? (
                            <img
                              src={thumb}
                              alt={item.title}
                              referrerPolicy="no-referrer"
                              loading="lazy"
                              onError={() =>
                                setBrokenThumbIds((prev) => ({ ...prev, [item.id]: true }))
                              }
                              className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform"
                            />
                          ) : (
                            <div className="w-full h-full flex flex-col items-center justify-center p-2 text-center text-emerald-700 dark:text-emerald-300">
                              <ImageIcon className="w-6 h-6 mb-1" />
                              <span className="text-[10px] truncate w-full">{item.title}</span>
                            </div>
                          )}
                        </button>

                        <button
                          type="button"
                          onClick={async (e) => {
                            e.stopPropagation();
                            await toggleFavoritePhoto(item.id);
                            await refreshGallery(false);
                          }}
                          className={`absolute top-1.5 right-1.5 p-1.5 rounded-full bg-black/45 text-white transition-opacity ${
                            item.isFavorite ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                          }`}
                          aria-label="Toggle favorite photo"
                        >
                          <Heart
                            className={`w-3.5 h-3.5 ${
                              item.isFavorite ? 'fill-rose-500 text-rose-500' : 'text-white'
                            }`}
                          />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>

      {/* Fullscreen Photo Viewer */}
      {lightboxIndex !== null && (
        <PhotoLightboxModal
          photos={filteredAndSorted}
          initialIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onPhotoUpdated={() => void refreshGallery(false)}
        />
      )}
    </div>
  );
};
