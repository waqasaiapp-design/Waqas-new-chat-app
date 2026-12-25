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
  Maximize2,
  PictureInPicture2,
  RotateCw,
  X,
} from 'lucide-react';
import { auth } from '../lib/firebase';
import {
  formatPlatformLabel,
  parseUniversalMediaUrl,
  type UniversalMediaKind,
  type UniversalPlatform,
} from '../lib/universalMediaLink';
import {
  isDirectAudioBackgroundSupported,
  isPictureInPictureSupportedOnDevice,
  requestNativeAndroidPip,
  setNativeEmbeddedVideoPipState,
} from '../lib/youtubeBackgroundBridge';
import type { Language, MainTab } from '../types/chat';

export type SocialVideoPlatform = UniversalPlatform;

export interface ActiveSocialVideo {
  platform: SocialVideoPlatform;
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

export interface SocialVideoHistoryItem {
  id: string;
  platform: SocialVideoPlatform;
  kind: UniversalMediaKind;
  aspectRatio: '16:9' | '9:16';
  originalUrl: string;
  canonicalUrl: string;
  title?: string;
  authorName?: string;
  playedAtMs: number;
}

interface SocialVideoPlayerContextValue {
  linkInput: string;
  setLinkInput: (val: string) => void;
  loading: boolean;
  error: string | null;
  clearError: () => void;
  activeVideo: ActiveSocialVideo | null;
  iframeFailed: boolean;
  reloadCount: number;
  returnedFromBackground: boolean;
  dismissBackgroundNotice: () => void;
  isNativeAndroid: boolean;
  isPipSupported: boolean;
  nativePipActive: boolean;
  isFullscreen: boolean;
  history: SocialVideoHistoryItem[];
  loadSocialVideo: (explicitUrl?: string) => Promise<void>;
  reloadPlayer: () => void;
  closePlayer: () => void;
  requestPip: () => boolean;
  toggleFullscreen: () => Promise<void>;
  removeHistoryItem: (id: string) => void;
  clearHistory: () => void;
  registerSlot: (el: HTMLDivElement | null) => void;
}

const SocialVideoPlayerContext = createContext<SocialVideoPlayerContextValue | null>(null);

const MAX_HISTORY_ITEMS = 25;

function historyStorageKey(uid: string): string {
  return `waqas_social_video_history_${uid}`;
}

function loadStoredHistory(uid: string): SocialVideoHistoryItem[] {
  try {
    const raw = window.localStorage.getItem(historyStorageKey(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is SocialVideoHistoryItem =>
          item &&
          typeof item.id === 'string' &&
          (item.platform === 'youtube' ||
            item.platform === 'facebook' ||
            item.platform === 'tiktok') &&
          typeof item.originalUrl === 'string' &&
          typeof item.canonicalUrl === 'string'
      )
      .slice(0, MAX_HISTORY_ITEMS);
  } catch {
    return [];
  }
}

function saveStoredHistory(uid: string, items: SocialVideoHistoryItem[]): void {
  try {
    window.localStorage.setItem(
      historyStorageKey(uid),
      JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS))
    );
  } catch {
    // Ignore storage quota errors
  }
}

export function useSocialVideoPlayer(): SocialVideoPlayerContextValue {
  const ctx = useContext(SocialVideoPlayerContext);
  if (!ctx) {
    throw new Error('useSocialVideoPlayer must be used inside SocialVideoPlayerProvider');
  }
  return ctx;
}

interface SocialVideoPlayerProviderProps {
  uid: string;
  language: Language;
  activeTab: MainTab;
  onNavigateToSocialVideo: () => void;
  children: React.ReactNode;
}

export const SocialVideoPlayerProvider: React.FC<SocialVideoPlayerProviderProps> = ({
  uid,
  language,
  activeTab,
  onNavigateToSocialVideo,
  children,
}) => {
  const isUr = language === 'ur';
  const isNativeAndroid = useMemo(() => isDirectAudioBackgroundSupported(), []);
  const isPipSupported = useMemo(() => isPictureInPictureSupportedOnDevice(), []);

  const [linkInput, setLinkInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeVideo, setActiveVideo] = useState<ActiveSocialVideo | null>(null);
  const [iframeFailed, setIframeFailed] = useState(false);
  const [reloadCount, setReloadCount] = useState(0);
  const [returnedFromBackground, setReturnedFromBackground] = useState(false);
  const [nativePipActive, setNativePipActive] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [history, setHistory] = useState<SocialVideoHistoryItem[]>(() => loadStoredHistory(uid));

  const slotRef = useRef<HTMLDivElement | null>(null);
  const persistentBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setHistory(loadStoredHistory(uid));
  }, [uid]);

  const appendHistory = useCallback(
    (video: ActiveSocialVideo) => {
      const id = `${video.platform}:${video.canonicalUrl}`;
      const nextItem: SocialVideoHistoryItem = {
        id,
        platform: video.platform,
        kind: video.kind,
        aspectRatio: video.aspectRatio,
        originalUrl: video.originalUrl,
        canonicalUrl: video.canonicalUrl,
        title: video.title,
        authorName: video.authorName,
        playedAtMs: Date.now(),
      };
      setHistory((prev) => {
        const updated = [nextItem, ...prev.filter((item) => item.id !== id)].slice(
          0,
          MAX_HISTORY_ITEMS
        );
        saveStoredHistory(uid, updated);
        return updated;
      });
    },
    [uid]
  );

  const removeHistoryItem = useCallback(
    (id: string) => {
      setHistory((prev) => {
        const updated = prev.filter((item) => item.id !== id);
        saveStoredHistory(uid, updated);
        return updated;
      });
    },
    [uid]
  );

  const clearHistory = useCallback(() => {
    setHistory([]);
    saveStoredHistory(uid, []);
  }, [uid]);

  const clearError = useCallback(() => setError(null), []);
  const dismissBackgroundNotice = useCallback(() => setReturnedFromBackground(false), []);
  const registerSlot = useCallback((el: HTMLDivElement | null) => {
    slotRef.current = el;
  }, []);

  const closePlayer = useCallback(() => {
    setActiveVideo(null);
    setIframeFailed(false);
    setError(null);
    setReturnedFromBackground(false);
    setNativeEmbeddedVideoPipState(false, 16, 9);
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  const reloadPlayer = useCallback(() => {
    setIframeFailed(false);
    setReturnedFromBackground(false);
    setReloadCount((n) => n + 1);
  }, []);

  const loadSocialVideo = useCallback(
    async (explicitUrl?: string) => {
      const raw = (explicitUrl ?? linkInput).trim();
      setError(null);
      setIframeFailed(false);
      setReturnedFromBackground(false);

      const parsed = parseUniversalMediaUrl(raw);
      if (!parsed.ok) {
        setActiveVideo(null);
        setNativeEmbeddedVideoPipState(false, 16, 9);
        setError(
          isUr
            ? 'براہِ کرم صرف درست YouTube (Video یا Shorts)، Facebook (Video یا Reel) یا TikTok ویڈیو لنک چسپاں کریں۔'
            : parsed.reason
        );
        return;
      }

      setLoading(true);
      if (explicitUrl) {
        setLinkInput(explicitUrl);
      }

      try {
        const token = await auth.currentUser?.getIdToken();
        const headers: Record<string, string> = token
          ? { Authorization: `Bearer ${token}` }
          : {};

        const res = await fetch(
          `/api/social-video/resolve?url=${encodeURIComponent(parsed.originalUrl)}`,
          { headers }
        );
        const data = (await res.json()) as Partial<ActiveSocialVideo> & {
          ok?: boolean;
          message?: string;
        };

        if (!res.ok || !data.ok) {
          setActiveVideo(null);
          setNativeEmbeddedVideoPipState(false, 16, 9);
          setError(
            data.message ||
              (isUr
                ? 'یہ ویڈیو لنک اس وقت تصدیق نہیں ہو سکا۔'
                : 'Unable to load this social video link right now.')
          );
          return;
        }

        const platform: SocialVideoPlatform =
          data.platform === 'youtube' ||
          data.platform === 'facebook' ||
          data.platform === 'tiktok'
            ? data.platform
            : parsed.platform;
        const nextVideo: ActiveSocialVideo = {
          platform,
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
        setActiveVideo(nextVideo);
        setReloadCount((n) => n + 1);
        appendHistory(nextVideo);
        const [aw, ah] = nextVideo.aspectRatio === '9:16' ? [9, 16] : [16, 9];
        setNativeEmbeddedVideoPipState(
          Boolean(nextVideo.embedUrl && nextVideo.embedStatus !== 'unavailable'),
          aw,
          ah
        );
      } catch {
        if (parsed.embedUrl) {
          const fallbackVideo: ActiveSocialVideo = {
            platform: parsed.platform,
            kind: parsed.kind,
            aspectRatio: parsed.aspectRatio,
            originalUrl: parsed.originalUrl,
            canonicalUrl: parsed.canonicalUrl,
            embedUrl: parsed.embedUrl,
            embedStatus: 'unverified',
            statusMessage: isUr
              ? 'سرور تصدیق مکمل نہیں ہو سکی؛ آفیشل ایمبیڈ پلیئر لوڈ کیا جا رہا ہے۔ اگر نہ چلے تو اصل ویڈیو کھولیں۔'
              : 'Could not verify availability with the server; loading the official embed player.',
          };
          setActiveVideo(fallbackVideo);
          setReloadCount((n) => n + 1);
          appendHistory(fallbackVideo);
          const [aw, ah] = fallbackVideo.aspectRatio === '9:16' ? [9, 16] : [16, 9];
          setNativeEmbeddedVideoPipState(true, aw, ah);
        } else {
          setActiveVideo(null);
          setNativeEmbeddedVideoPipState(false, 16, 9);
          setError(
            isUr
              ? 'یہ شارٹ/شیئر لنک اس وقت کھولا نہیں جا سکا۔ پورا YouTube، Facebook یا TikTok ویڈیو لنک چسپاں کریں۔'
              : 'Could not resolve this short/share link right now. Try pasting the full YouTube, Facebook, or TikTok video URL.'
          );
        }
      } finally {
        setLoading(false);
      }
    },
    [appendHistory, isUr, linkInput]
  );

  const requestPip = useCallback((): boolean => {
    if (!activeVideo?.embedUrl || activeVideo.embedStatus === 'unavailable') return false;
    const [aw, ah] = activeVideo.aspectRatio === '9:16' ? [9, 16] : [16, 9];
    setNativeEmbeddedVideoPipState(true, aw, ah);
    return requestNativeAndroidPip(aw, ah);
  }, [activeVideo]);

  const toggleFullscreen = useCallback(async () => {
    const box = persistentBoxRef.current;
    if (!box) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (typeof box.requestFullscreen === 'function') {
        await box.requestFullscreen();
      }
    } catch {
      // Browser/WebView may restrict fullscreen on certain embeds
    }
  }, []);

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

  // Listen to fullscreen transitions
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Honestly inform user on return from background/screen-off (official FB/TikTok embeds pause automatically)
  useEffect(() => {
    if (!activeVideo || activeVideo.embedStatus === 'unavailable') return;
    let wentHidden = false;
    const onVisibility = () => {
      if (document.hidden) {
        wentHidden = true;
      } else if (wentHidden) {
        wentHidden = false;
        if (!nativePipActive) {
          setReturnedFromBackground(true);
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [activeVideo, nativePipActive]);

  // Keep the single persistent iframe smoothly aligned over the inline page slot without unmounting
  useEffect(() => {
    const hasPlayable = Boolean(
      activeVideo &&
        activeVideo.embedStatus !== 'unavailable' &&
        activeVideo.embedUrl &&
        !iframeFailed
    );
    if (!hasPlayable || activeTab !== 'socialVideo' || nativePipActive || isFullscreen) return;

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
      const box = persistentBoxRef.current;
      const slot = slotRef.current;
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
        box.style.clipPath = `inset(${topClip}px ${rightClip}px ${bottomClip}px ${leftClip}px round 14px)`;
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
    if (typeof ResizeObserver !== 'undefined' && slotRef.current) {
      ro = new ResizeObserver(schedule);
      ro.observe(slotRef.current);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
      ro?.disconnect();
      if (persistentBoxRef.current) {
        persistentBoxRef.current.style.visibility = 'visible';
        persistentBoxRef.current.style.top = '';
        persistentBoxRef.current.style.left = '';
        persistentBoxRef.current.style.width = '';
        persistentBoxRef.current.style.height = '';
        persistentBoxRef.current.style.clipPath = '';
      }
    };
  }, [activeVideo, activeTab, iframeFailed, nativePipActive, isFullscreen]);

  const contextValue = useMemo<SocialVideoPlayerContextValue>(
    () => ({
      linkInput,
      setLinkInput,
      loading,
      error,
      clearError,
      activeVideo,
      iframeFailed,
      reloadCount,
      returnedFromBackground,
      dismissBackgroundNotice,
      isNativeAndroid,
      isPipSupported,
      nativePipActive,
      isFullscreen,
      history,
      loadSocialVideo,
      reloadPlayer,
      closePlayer,
      requestPip,
      toggleFullscreen,
      removeHistoryItem,
      clearHistory,
      registerSlot,
    }),
    [
      linkInput,
      loading,
      error,
      clearError,
      activeVideo,
      iframeFailed,
      reloadCount,
      returnedFromBackground,
      dismissBackgroundNotice,
      isNativeAndroid,
      isPipSupported,
      nativePipActive,
      isFullscreen,
      history,
      loadSocialVideo,
      reloadPlayer,
      closePlayer,
      requestPip,
      toggleFullscreen,
      removeHistoryItem,
      clearHistory,
      registerSlot,
    ]
  );

  const canRenderPersistentIframe = Boolean(
    activeVideo &&
      activeVideo.embedStatus !== 'unavailable' &&
      activeVideo.embedUrl &&
      !iframeFailed
  );
  const isFloatingMini = Boolean(
    canRenderPersistentIframe &&
      activeTab !== 'socialVideo' &&
      !nativePipActive &&
      !isFullscreen
  );

  return (
    <SocialVideoPlayerContext.Provider value={contextValue}>
      {children}

      {/* Single Persistent Official Facebook / TikTok Embed Iframe — NEVER unmounts on internal tab switch */}
      {canRenderPersistentIframe && activeVideo && activeVideo.embedUrl && (
        <div
          ref={persistentBoxRef}
          className={
            nativePipActive || isFullscreen
              ? 'fixed inset-0 z-[100] bg-black flex flex-col'
              : isFloatingMini
                ? `fixed end-2 md:end-4 bottom-16 md:bottom-4 z-40 rounded-2xl overflow-hidden bg-black border border-emerald-500/40 shadow-2xl flex flex-col ${
                    activeVideo.aspectRatio === '9:16'
                      ? 'w-[178px] sm:w-[214px]'
                      : 'w-[280px] sm:w-[348px]'
                  }`
                : 'fixed z-20 rounded-2xl overflow-hidden bg-black border border-slate-300 dark:border-slate-700'
          }
          style={
            !nativePipActive && !isFullscreen && !isFloatingMini
              ? { top: 0, left: 0, width: 0, height: 0, visibility: 'hidden' }
              : undefined
          }
          role="region"
          aria-label="WAQAS Social Video Player"
        >
          {isFloatingMini && (
            <div className="flex items-center justify-between gap-1.5 px-2.5 py-1.5 bg-[#111B21] text-white border-b border-slate-700">
              <span className="text-[10px] font-semibold truncate">
                {formatPlatformLabel(activeVideo.platform, activeVideo.kind)}
              </span>
              <div className="flex items-center gap-0.5 shrink-0">
                {isPipSupported && (
                  <button
                    type="button"
                    onClick={requestPip}
                    className="p-1 rounded hover:bg-slate-700"
                    title="Picture-in-Picture"
                    aria-label="Enter Picture-in-Picture"
                  >
                    <PictureInPicture2 className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={reloadPlayer}
                  className="p-1 rounded hover:bg-slate-700"
                  title="Reload player"
                  aria-label="Reload video"
                >
                  <RotateCw className="w-3.5 h-3.5" />
                </button>
                <a
                  href={activeVideo.canonicalUrl}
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
                  onClick={onNavigateToSocialVideo}
                  className="p-1 rounded hover:bg-slate-700"
                  title="Open WAQAS Social Video Player"
                  aria-label="Expand player"
                >
                  <Maximize2 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={closePlayer}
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
              isFloatingMini
                ? activeVideo.aspectRatio === '9:16'
                  ? 'w-full aspect-[9/16]'
                  : 'w-full aspect-video'
                : 'w-full h-full flex-1'
            }
          >
            <iframe
              key={`${activeVideo.embedUrl}#${reloadCount}`}
              src={activeVideo.embedUrl}
              title={
                activeVideo.title || formatPlatformLabel(activeVideo.platform, activeVideo.kind)
              }
              className="w-full h-full border-0"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture; web-share"
              referrerPolicy="strict-origin-when-cross-origin"
              allowFullScreen
              onError={() => setIframeFailed(true)}
            />
          </div>
        </div>
      )}
    </SocialVideoPlayerContext.Provider>
  );
};
