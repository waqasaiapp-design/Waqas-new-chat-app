import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Heart,
  Info,
  Loader2,
  RotateCcw,
  Share2,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { PhotoLibraryItem } from '../types/photoGallery';
import {
  deletePhotoItem,
  IMAGE_PICKER_ACCEPT,
  registerSessionPhotoFile,
  resolvePlayablePhotoSource,
  toggleFavoritePhoto,
} from '../lib/photoGalleryStore';

interface PhotoLightboxModalProps {
  photos: PhotoLibraryItem[];
  initialIndex: number;
  onClose: () => void;
  onPhotoUpdated: () => void;
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const PhotoLightboxModal: React.FC<PhotoLightboxModalProps> = ({
  photos,
  initialIndex,
  onClose,
  onPhotoUpdated,
}) => {
  const [index, setIndex] = useState<number>(() =>
    Math.max(0, Math.min(photos.length - 1, initialIndex))
  );
  const currentPhoto = photos[index] || null;

  const relinkInputRef = useRef<HTMLInputElement | null>(null);
  const [srcUrl, setSrcUrl] = useState<string>('');
  const [srcRevoke, setSrcRevoke] = useState<boolean>(false);
  const [srcBlob, setSrcBlob] = useState<Blob | undefined>(undefined);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<{ needsReselect?: boolean; reason: string } | null>(
    null
  );

  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [showInfo, setShowInfo] = useState<boolean>(false);
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);
  const [deleting, setDeleting] = useState<boolean>(false);
  const [notice, setNotice] = useState<string>('');

  const gestureRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
    swipeDx: number;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    startPanX: 0,
    startPanY: 0,
    swipeDx: 0,
  });
  const pinchRef = useRef<{ dist: number; zoom: number } | null>(null);
  const lastTapRef = useRef<number>(0);

  const showToast = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(''), 3200);
  }, []);

  const loadSource = useCallback(async () => {
    if (!currentPhoto) return;
    setLoading(true);
    setLoadError(null);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    const res = await resolvePlayablePhotoSource(currentPhoto);
    if (!res.ok) {
      setSrcUrl('');
      setSrcRevoke(false);
      setSrcBlob(undefined);
      setLoadError({ needsReselect: res.needsReselect, reason: res.reason });
      setLoading(false);
      return;
    }
    setSrcUrl(res.url);
    setSrcRevoke(res.revokeOnCleanup);
    setSrcBlob(res.blob);
    setLoading(false);
  }, [currentPhoto]);

  useEffect(() => {
    void loadSource();
  }, [loadSource]);

  useEffect(() => {
    return () => {
      if (srcRevoke && srcUrl) {
        URL.revokeObjectURL(srcUrl);
      }
    };
  }, [srcRevoke, srcUrl]);

  const goPrev = useCallback(() => {
    setIndex((i) => Math.max(0, i - 1));
  }, []);

  const goNext = useCallback(() => {
    setIndex((i) => Math.min(photos.length - 1, i + 1));
  }, [photos.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (confirmDelete) setConfirmDelete(false);
        else if (showInfo) setShowInfo(false);
        else onClose();
      } else if (e.key === 'ArrowLeft') {
        goPrev();
      } else if (e.key === 'ArrowRight') {
        goNext();
      } else if (e.key === '+' || e.key === '=') {
        setZoom((z) => Math.min(4, +(z + 0.5).toFixed(2)));
      } else if (e.key === '-') {
        setZoom((z) => {
          const next = Math.max(1, +(z - 0.5).toFixed(2));
          if (next === 1) setPan({ x: 0, y: 0 });
          return next;
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [confirmDelete, showInfo, onClose, goPrev, goNext]);

  if (!currentPhoto) return null;

  const handleToggleFavorite = async () => {
    await toggleFavoritePhoto(currentPhoto.id);
    onPhotoUpdated();
  };

  const handleShare = async () => {
    try {
      if (srcBlob && 'canShare' in navigator) {
        const file =
          srcBlob instanceof File
            ? srcBlob
            : new File([srcBlob], currentPhoto.fileName, {
                type: currentPhoto.mimeType || 'image/jpeg',
              });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: currentPhoto.title,
          });
          return;
        }
      }
      if (currentPhoto.remoteUrl && 'share' in navigator) {
        await navigator.share({ title: currentPhoto.title, url: currentPhoto.remoteUrl });
        return;
      }
      if (srcUrl) {
        const a = document.createElement('a');
        a.href = srcUrl;
        a.download = currentPhoto.fileName;
        a.click();
        showToast('Photo downloaded for sharing.');
      }
    } catch {
      // User dismissed share sheet
    }
  };

  const handleConfirmDelete = async () => {
    setDeleting(true);
    try {
      const res = await deletePhotoItem(currentPhoto);
      setConfirmDelete(false);
      onPhotoUpdated();
      if (photos.length <= 1) {
        onClose();
      } else {
        setIndex((i) => Math.max(0, Math.min(photos.length - 2, i)));
        showToast(res.message);
      }
    } finally {
      setDeleting(false);
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement)?.closest('[data-photo-control="true"]')) return;
    if (pinchRef.current) return;

    const now = Date.now();
    if (now - lastTapRef.current < 260) {
      lastTapRef.current = 0;
      setZoom((z) => {
        if (z > 1.05) {
          setPan({ x: 0, y: 0 });
          return 1;
        }
        return 2.4;
      });
      return;
    }
    lastTapRef.current = now;

    gestureRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      startPanX: pan.x,
      startPanY: pan.y,
      swipeDx: 0,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g.active || pinchRef.current) return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    g.swipeDx = dx;
    if (zoom > 1.05) {
      setPan({ x: g.startPanX + dx, y: g.startPanY + dy });
    }
  };

  const handlePointerUp = () => {
    const g = gestureRef.current;
    if (!g.active) return;
    g.active = false;
    if (zoom <= 1.05) {
      if (g.swipeDx < -55 && index < photos.length - 1) {
        goNext();
      } else if (g.swipeDx > 55 && index > 0) {
        goPrev();
      }
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 2) {
      gestureRef.current.active = false;
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      );
      pinchRef.current = { dist: dist || 1, zoom };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!pinchRef.current || e.touches.length !== 2) return;
    const dist = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    );
    const next = Math.max(1, Math.min(4, pinchRef.current.zoom * (dist / pinchRef.current.dist)));
    setZoom(next);
    if (next <= 1.02) setPan({ x: 0, y: 0 });
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2) {
      pinchRef.current = null;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black text-white flex flex-col select-none touch-none overflow-hidden"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
    >
      <input
        ref={relinkInputRef}
        type="file"
        accept={IMAGE_PICKER_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          registerSessionPhotoFile(currentPhoto.id, f);
          void loadSource();
        }}
      />

      {/* Top Controls */}
      <header
        data-photo-control="true"
        className="relative z-20 flex items-center justify-between gap-3 px-3 sm:px-5 py-3 bg-gradient-to-b from-black/85 to-transparent"
      >
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center shrink-0"
            aria-label="Back to PHOTO GALLERY"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold truncate">{currentPhoto.title}</h2>
            <p className="text-[11px] text-slate-300 tabular-nums truncate">
              {index + 1} / {photos.length} ·{' '}
              {new Date(currentPhoto.takenAtMs || currentPhoto.addedAtMs).toLocaleDateString()} ·{' '}
              {formatSize(currentPhoto.sizeBytes)}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleToggleFavorite}
            className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center"
            title="Favorite"
          >
            <Heart
              className={`w-5 h-5 ${
                currentPhoto.isFavorite ? 'fill-rose-500 text-rose-500' : 'text-white'
              }`}
            />
          </button>
          <button
            type="button"
            onClick={handleShare}
            className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-white/10 flex items-center justify-center"
            title="Share"
          >
            <Share2 className="w-5 h-5" />
          </button>
          <button
            type="button"
            onClick={() => setShowInfo((s) => !s)}
            className={`min-h-[44px] min-w-[44px] rounded-xl flex items-center justify-center ${
              showInfo ? 'bg-white/15 text-emerald-400' : 'hover:bg-white/10'
            }`}
            title="Photo Details"
          >
            <Info className="w-5 h-5" />
          </button>
          <button
            type="button"
            onClick={() => setConfirmDelete(true)}
            className="min-h-[44px] min-w-[44px] rounded-xl hover:bg-rose-500/20 text-rose-400 flex items-center justify-center"
            title="Delete Photo"
          >
            <Trash2 className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Main Image Stage */}
      <div className="relative flex-1 flex items-center justify-center overflow-hidden">
        {loading ? (
          <Loader2 className="w-8 h-8 animate-spin text-emerald-400" />
        ) : loadError ? (
          <div
            data-photo-control="true"
            className="max-w-md mx-4 p-6 rounded-2xl bg-slate-900/95 border border-white/15 text-center space-y-4"
          >
            <AlertTriangle className="w-8 h-8 text-amber-400 mx-auto" />
            <p className="text-xs text-slate-200 leading-relaxed">{loadError.reason}</p>
            {loadError.needsReselect && (
              <button
                type="button"
                onClick={() => relinkInputRef.current?.click()}
                className="min-h-[44px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-semibold inline-flex items-center gap-2"
              >
                <Upload className="w-4 h-4" />
                <span>Relink Photo</span>
              </button>
            )}
          </div>
        ) : (
          <img
            src={srcUrl}
            alt={currentPhoto.title}
            referrerPolicy="no-referrer"
            draggable={false}
            onError={() =>
              setLoadError({
                needsReselect: true,
                reason:
                  'Could not render this image format or cached link in the browser. Relink the photo from device storage to view.',
              })
            }
            className="max-w-full max-h-full object-contain transition-transform duration-100"
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            }}
          />
        )}

        {/* Prev / Next Navigation Buttons */}
        {index > 0 && (
          <button
            data-photo-control="true"
            type="button"
            onClick={goPrev}
            className="hidden sm:flex absolute left-4 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full bg-black/60 hover:bg-black/85 border border-white/15 items-center justify-center"
            aria-label="Previous photo"
          >
            <ChevronLeft className="w-6 h-6" />
          </button>
        )}
        {index < photos.length - 1 && (
          <button
            data-photo-control="true"
            type="button"
            onClick={goNext}
            className="hidden sm:flex absolute right-4 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full bg-black/60 hover:bg-black/85 border border-white/15 items-center justify-center"
            aria-label="Next photo"
          >
            <ChevronRight className="w-6 h-6" />
          </button>
        )}

        {notice && (
          <div className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 px-4 py-2 rounded-xl bg-black/80 border border-white/15 text-xs">
            {notice}
          </div>
        )}
      </div>

      {/* Bottom Zoom Controls */}
      <footer
        data-photo-control="true"
        className="relative z-20 flex items-center justify-center gap-2 px-4 py-3 bg-gradient-to-t from-black/85 to-transparent"
      >
        <button
          type="button"
          onClick={() =>
            setZoom((z) => {
              const next = Math.max(1, +(z - 0.5).toFixed(2));
              if (next <= 1.02) setPan({ x: 0, y: 0 });
              return next;
            })
          }
          disabled={zoom <= 1}
          className="min-h-[42px] px-3 rounded-xl bg-white/10 hover:bg-white/20 disabled:opacity-40 flex items-center gap-1.5 text-xs font-semibold"
        >
          <ZoomOut className="w-4 h-4" />
          <span>Zoom Out</span>
        </button>

        <span className="px-3 text-xs font-mono tabular-nums text-emerald-300">
          {zoom.toFixed(1)}x
        </span>

        <button
          type="button"
          onClick={() => setZoom((z) => Math.min(4, +(z + 0.5).toFixed(2)))}
          disabled={zoom >= 4}
          className="min-h-[42px] px-3 rounded-xl bg-white/10 hover:bg-white/20 disabled:opacity-40 flex items-center gap-1.5 text-xs font-semibold"
        >
          <ZoomIn className="w-4 h-4" />
          <span>Zoom In</span>
        </button>

        {zoom > 1.05 && (
          <button
            type="button"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            className="min-h-[42px] px-3 rounded-xl bg-emerald-600 text-white flex items-center gap-1 text-xs font-semibold"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset</span>
          </button>
        )}
      </footer>

      {/* Photo Info Drawer */}
      {showInfo && (
        <aside
          data-photo-control="true"
          className="absolute right-0 top-0 bottom-0 z-30 w-full max-w-xs bg-slate-950/95 border-l border-white/15 p-5 space-y-4 text-xs"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold">Photo Details</h3>
            <button
              type="button"
              onClick={() => setShowInfo(false)}
              className="p-2 rounded-xl hover:bg-white/10"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="space-y-2 text-slate-300">
            <p><span className="text-white font-semibold">Name:</span> {currentPhoto.fileName}</p>
            <p><span className="text-white font-semibold">Folder:</span> {currentPhoto.folderName}</p>
            <p>
              <span className="text-white font-semibold">Date:</span>{' '}
              {new Date(currentPhoto.takenAtMs || currentPhoto.addedAtMs).toLocaleString()}
            </p>
            <p><span className="text-white font-semibold">Size:</span> {formatSize(currentPhoto.sizeBytes)}</p>
            <p>
              <span className="text-white font-semibold">Dimensions:</span>{' '}
              {currentPhoto.width > 0 ? `${currentPhoto.width} × ${currentPhoto.height}` : 'Unknown'}
            </p>
            <p><span className="text-white font-semibold">Type:</span> {currentPhoto.mimeType}</p>
            <p><span className="text-white font-semibold">Source:</span> {currentPhoto.origin}</p>
          </div>
        </aside>
      )}

      {/* Delete Confirmation */}
      {confirmDelete && (
        <div
          data-photo-control="true"
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
        >
          <div className="w-full max-w-sm rounded-2xl bg-slate-900 border border-white/15 p-5 space-y-4">
            <h3 className="text-base font-bold">Delete Photo?</h3>
            <p className="text-xs text-slate-300">
              Remove "{currentPhoto.fileName}" from PHOTO GALLERY? If write permission was granted on the folder, it will also remove the file from device storage.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="min-h-[40px] px-4 rounded-xl border border-white/15 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={handleConfirmDelete}
                className="min-h-[40px] px-4 rounded-xl bg-rose-600 text-white text-xs font-semibold"
              >
                {deleting ? 'Deleting...' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
