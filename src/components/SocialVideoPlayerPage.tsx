import React, { useEffect, useMemo, useRef } from 'react';
import {
  AlertCircle,
  ClipboardPaste,
  Clock,
  ExternalLink,
  Film,
  History,
  Info,
  Loader2,
  Maximize2,
  Minimize2,
  PictureInPicture2,
  Play,
  RotateCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import { formatPlatformLabel, parseUniversalMediaUrl } from '../lib/universalMediaLink';
import type { Language } from '../types/chat';
import { useSocialVideoPlayer } from './SocialVideoPlayerContext';

interface SocialVideoPlayerPageProps {
  language: Language;
}

const PLATFORM_BADGE_STYLES: Record<'youtube' | 'facebook' | 'tiktok', string> = {
  youtube:
    'bg-red-100 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800',
  facebook:
    'bg-blue-100 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800',
  tiktok:
    'bg-cyan-100 text-cyan-800 border-cyan-200 dark:bg-cyan-950/50 dark:text-cyan-300 dark:border-cyan-800',
};

function formatRelativeTime(tsMs: number, isUr: boolean): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return isUr ? 'ابھی ابھی' : 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isUr ? `${diffMin} منٹ پہلے` : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return isUr ? `${diffHr} گھنٹے پہلے` : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return isUr ? `${diffDay} دن پہلے` : `${diffDay}d ago`;
}

export const SocialVideoPlayerPage: React.FC<SocialVideoPlayerPageProps> = ({ language }) => {
  const isUr = language === 'ur';
  const {
    linkInput,
    setLinkInput,
    loading,
    error,
    clearError,
    activeVideo,
    iframeFailed,
    returnedFromBackground,
    dismissBackgroundNotice,
    isNativeAndroid,
    isPipSupported,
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
  } = useSocialVideoPlayer();

  const slotRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    registerSlot(slotRef.current);
    return () => {
      registerSlot(null);
    };
  }, [registerSlot, activeVideo, iframeFailed]);

  const liveDetection = useMemo(() => {
    const trimmed = linkInput.trim();
    if (!trimmed) return null;
    return parseUniversalMediaUrl(trimmed);
  }, [linkInput]);

  const handlePaste = async () => {
    clearError();
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) {
        setLinkInput(text.trim());
      }
    } catch {
      // Clipboard API may be unavailable or denied; user can paste manually
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await loadSocialVideo();
  };

  const canRenderIframe = Boolean(
    activeVideo &&
      activeVideo.embedStatus !== 'unavailable' &&
      activeVideo.embedUrl &&
      !iframeFailed
  );

  return (
    <div
      dir={isUr ? 'rtl' : 'ltr'}
      className="h-full w-full overflow-y-auto bg-slate-50 dark:bg-[#0B141A] pb-24 md:pb-8"
    >
      <div className="max-w-3xl mx-auto px-3 sm:px-6 py-4 sm:py-6 space-y-5">
        {/* Header */}
        <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-sm">
              <Film className="w-5 h-5" />
            </div>
            <div>
              <h1 className="font-display font-bold text-lg text-slate-900 dark:text-white tracking-tight">
                {isUr ? 'وقاص سوشل ویڈیو پلیئر' : 'WAQAS SOCIAL VIDEO PLAYER'}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {isUr
                  ? 'YouTube، Facebook Videos/Reels اور TikTok Videos کے لیے آفیشل ایمبیڈ پلیئر'
                  : 'Official embedded player for YouTube, Facebook Videos/Reels, and TikTok Videos'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold">
            <span className="px-2.5 py-1 rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300">
              YouTube & Shorts
            </span>
            <span className="px-2.5 py-1 rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300">
              Facebook Video & Reel
            </span>
            <span className="px-2.5 py-1 rounded-lg border border-cyan-200 dark:border-cyan-800 bg-cyan-50 dark:bg-cyan-950/40 text-cyan-800 dark:text-cyan-300">
              TikTok Video
            </span>
          </div>
        </header>

        {/* Universal Link Input Card */}
        <section
          className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 sm:p-5 shadow-sm space-y-3"
          aria-label="Social video link input"
        >
          <form onSubmit={handleSubmit} className="space-y-2.5">
            <label
              htmlFor="social-video-url-input"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
            >
              {isUr
                ? 'YouTube (Video/Shorts)، Facebook (Video/Reel) یا TikTok ویڈیو لنک چسپاں کریں'
                : 'Paste a YouTube (Video/Shorts), Facebook (Video/Reel), or TikTok Video link'}
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1 min-w-0">
                <input
                  id="social-video-url-input"
                  type="text"
                  value={linkInput}
                  onChange={(e) => {
                    setLinkInput(e.target.value);
                    clearError();
                  }}
                  placeholder={
                    isUr
                      ? 'https://youtu.be/... ، https://www.facebook.com/reel/... یا https://www.tiktok.com/...'
                      : 'https://youtu.be/... , https://www.facebook.com/reel/... , or https://www.tiktok.com/...'
                  }
                  className="w-full ps-3 pe-16 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500"
                />
                <div className="absolute end-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
                  {linkInput ? (
                    <button
                      type="button"
                      onClick={() => {
                        setLinkInput('');
                        clearError();
                      }}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                      aria-label="Clear link"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handlePaste}
                      className="p-1.5 rounded-lg text-slate-500 hover:text-emerald-600 dark:hover:text-emerald-400"
                      title={isUr ? 'پیسٹ کریں' : 'Paste'}
                      aria-label="Paste link"
                    >
                      <ClipboardPaste className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>
              <button
                type="submit"
                disabled={loading || !linkInput.trim()}
                className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 shrink-0 transition-colors"
              >
                {loading ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Play className="w-4 h-4" />
                )}
                <span>{isUr ? 'چلائیں' : 'Play Video'}</span>
              </button>
            </div>

            {/* Live platform auto-detection */}
            {liveDetection && (
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                {liveDetection.ok ? (
                  <>
                    <span className="text-slate-500 dark:text-slate-400">
                      {isUr ? 'پلیٹ فارم کی پہچان:' : 'Detected:'}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-md border font-semibold ${PLATFORM_BADGE_STYLES[liveDetection.platform]}`}
                    >
                      {formatPlatformLabel(liveDetection.platform, liveDetection.kind)}
                    </span>
                    {liveDetection.needsRedirectResolution && (
                      <span className="text-slate-500 dark:text-slate-400">
                        {isUr
                          ? '(شیئر/شارٹ لنک خودکار حل ہوگا)'
                          : '(share/short link will be resolved)'}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="text-slate-500 dark:text-slate-400">
                    {isUr
                      ? 'درست YouTube، Facebook Video/Reel یا TikTok لنک درج کریں۔'
                      : 'Enter a valid YouTube, Facebook Video/Reel, or TikTok URL.'}
                  </span>
                )}
              </div>
            )}
          </form>

          {error && (
            <div className="flex items-start gap-2.5 text-xs px-3.5 py-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="flex-1">{error}</span>
            </div>
          )}
        </section>

        {/* Active Video Player Section */}
        {activeVideo && (
          <section className="rounded-2xl border border-emerald-500/30 bg-white dark:bg-[#111B21] p-4 sm:p-5 shadow-sm space-y-3.5">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${PLATFORM_BADGE_STYLES[activeVideo.platform]}`}
                  >
                    {formatPlatformLabel(activeVideo.platform, activeVideo.kind)}
                  </span>
                  {activeVideo.authorName && (
                    <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                      {activeVideo.authorName}
                    </span>
                  )}
                </div>
                {activeVideo.title && (
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white line-clamp-2">
                    {activeVideo.title}
                  </h2>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {canRenderIframe && (
                  <>
                    <button
                      type="button"
                      onClick={reloadPlayer}
                      className="p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                      title={isUr ? 'پلیئر ری لوڈ کریں' : 'Reload player'}
                      aria-label="Reload player"
                    >
                      <RotateCw className="w-4 h-4" />
                    </button>
                    {isPipSupported && (
                      <button
                        type="button"
                        onClick={requestPip}
                        className="p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                        title={isUr ? 'پکچر ان پکچر (PiP)' : 'Picture-in-Picture'}
                        aria-label="Enter Picture-in-Picture"
                      >
                        <PictureInPicture2 className="w-4 h-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={toggleFullscreen}
                      className="p-2 rounded-xl text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                      title={isUr ? 'فل اسکرین' : 'Fullscreen'}
                      aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                    >
                      {isFullscreen ? (
                        <Minimize2 className="w-4 h-4" />
                      ) : (
                        <Maximize2 className="w-4 h-4" />
                      )}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={closePlayer}
                  className="p-2 rounded-xl text-slate-500 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40"
                  title={isUr ? 'پلیئر بند کریں' : 'Close player'}
                  aria-label="Close player"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {returnedFromBackground && (
              <div className="flex items-start gap-2.5 text-xs px-3 py-2.5 rounded-xl border bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300">
                <Info className="w-4 h-4 shrink-0 mt-0.5" />
                <div className="flex-1 space-y-1">
                  <p>
                    {isUr
                      ? 'آپ دوسری ایپ یا اسکرین لاک سے واپس آئے ہیں۔ YouTube، Facebook اور TikTok کے آفیشل ایمبیڈ پلیئرز پالیسی کے تحت بیک گراؤنڈ میں خودکار طور پر رک جاتے ہیں — دوبارہ چلانے کے لیے ویڈیو پر Play دبائیں۔'
                      : 'You returned from another app or locked screen. Official YouTube, Facebook, and TikTok embedded players pause automatically in the background per platform policy — tap Play inside the video to resume.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={dismissBackgroundNotice}
                  className="p-0.5 hover:opacity-75"
                  aria-label="Dismiss notice"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {activeVideo.embedStatus !== 'unavailable' && activeVideo.statusMessage && (
              <div className="flex items-start gap-2 text-[11px] px-3 py-2 rounded-xl border bg-slate-50 dark:bg-[#0B141A] border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-slate-500" />
                <span>{activeVideo.statusMessage}</span>
              </div>
            )}

            {canRenderIframe ? (
              <div
                ref={slotRef}
                className={`w-full rounded-2xl bg-black border border-slate-300 dark:border-slate-700 overflow-hidden ${
                  activeVideo.aspectRatio === '9:16'
                    ? 'max-w-[310px] sm:max-w-[350px] mx-auto aspect-[9/16] max-h-[64dvh] min-h-[340px]'
                    : 'aspect-video min-h-[210px]'
                }`}
                aria-label="Social video display slot"
              />
            ) : (
              <div className="rounded-2xl border border-dashed border-rose-300 dark:border-rose-800 bg-rose-50/40 dark:bg-rose-950/20 p-5 sm:p-6 text-center space-y-3">
                <AlertCircle className="w-7 h-7 text-rose-500 mx-auto" />
                <p className="text-sm font-semibold text-slate-900 dark:text-white">
                  {isUr
                    ? 'یہ ویڈیو ایپ کے اندر ایمبیڈ نہیں ہو سکتی'
                    : 'This video cannot be embedded inside the app'}
                </p>
                <p className="text-xs text-slate-600 dark:text-slate-300 max-w-md mx-auto leading-relaxed">
                  {activeVideo.statusMessage ||
                    (isUr
                      ? 'یہ ویڈیو کاپی رائٹ مواد (مثلاً میوزک)، پرائیویسی یا ایمبیڈ پابندی کی وجہ سے بند ہے۔ براہِ کرم اصل پلیٹ فارم پر دیکھیں۔'
                      : 'This video may be blocked from embedding due to copyrighted/third-party content, privacy settings, login requirements, or removal.')}
                </p>
                <div className="pt-1">
                  <a
                    href={activeVideo.canonicalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-sm transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>{isUr ? 'اصل ویڈیو کھولیں' : 'Open Original Video'}</span>
                  </a>
                </div>
              </div>
            )}

            {canRenderIframe && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {isUr
                    ? 'پلے، پاز، والیوم اور ٹائم لائن کنٹرولز آفیشل ویڈیو پلیئر کے اندر موجود ہیں۔'
                    : 'Play, pause, volume, and seek controls are provided directly by the official player.'}
                </p>
                <a
                  href={activeVideo.canonicalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold text-slate-800 dark:text-slate-100 inline-flex items-center gap-1.5"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>{isUr ? 'اصل ویڈیو کھولیں' : 'Open Original Video'}</span>
                </a>
              </div>
            )}
          </section>
        )}

        {/* Honest Runtime & Background Playback Policy Card */}
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
              <Smartphone className="w-4 h-4 text-emerald-600" />
              <span>
                {isUr ? 'بیک گراؤنڈ پلے بیک اور رن ٹائم کی صورتحال' : 'Background Playback & Runtime Status'}
              </span>
            </div>
            <span
              className={`text-[10px] font-semibold px-2 py-0.5 rounded-md border ${
                isNativeAndroid
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                  : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
              }`}
            >
              {isNativeAndroid
                ? isUr
                  ? 'نیٹو Android APK (PiP + Media3 دستیاب)'
                  : 'Native Android APK (PiP + Media3 available)'
                : isUr
                  ? 'ویب براؤزر / PWA موڈ'
                  : 'Web Browser / PWA Mode'}
            </span>
          </div>

          <ul className="text-[11px] text-slate-600 dark:text-slate-400 space-y-1.5 list-disc ps-4 leading-relaxed">
            <li>
              {isUr
                ? 'WAQAS CHAT کے اندر دوسرے ٹیبز (Chats، Contacts وغیرہ) پر جانے سے ویڈیو بند یا ری لوڈ نہیں ہوتی اور فلوٹنگ منی پلیئر میں چلتی رہتی ہے۔'
                : 'Switching tabs inside WAQAS CHAT (Chats, Contacts, Settings) never unmounts or reloads your video — it stays active in the floating mini-player.'}
            </li>
            <li>
              {isUr
                ? 'YouTube، Facebook اور TikTok کے آفیشل ایمبیڈ پلیئرز اسکرین لاک یا آف ہونے پر مفت بیک گراؤنڈ آڈیو کی اجازت نہیں دیتے۔ ہم DRM، لاگ ان، اشتہارات یا پلیٹ فارم پالیسی بائی پاس نہیں کرتے اور نہ ہی جعلی "Playing" اسٹیٹس دکھاتے ہیں۔'
                : 'Official YouTube, Facebook, and TikTok embedded players do not permit audio-only playback when the screen is locked or turned off. WAQAS CHAT never extracts streams, bypasses policies, or shows fake Playing states.'}
            </li>
            <li>
              {isUr
                ? 'اصل Android APK میں دوسری ایپ استعمال کرتے وقت Picture-in-Picture (PiP) دستیاب ہے، اور مقامی آڈیو فائلوں کے لیے Audio Player میں Media3 ExoPlayer اسکرین لاک بیک گراؤنڈ سروس محفوظ ہے۔'
                : 'In the native Android APK, Picture-in-Picture (PiP) stays active when switching apps, and local audio files in Audio Player continue with the shared Media3 ExoPlayer foreground service when the screen is locked.'}
            </li>
          </ul>
          <p className="text-[10px] text-slate-400 flex items-center gap-1.5 pt-0.5">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            <span>
              {isUr
                ? 'صرف آفیشل YouTube، Facebook اور TikTok ایمبیڈ پلیئرز استعمال کیے جاتے ہیں۔'
                : 'Uses only official YouTube, Facebook, and TikTok embedded players.'}
            </span>
          </p>
        </section>

        {/* Recent History */}
        {history.length > 0 && (
          <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
                <History className="w-4 h-4 text-slate-500" />
                <span>{isUr ? 'حالیہ چلائی گئی ویڈیوز' : 'Recent Social Videos'}</span>
              </div>
              <button
                type="button"
                onClick={clearHistory}
                className="text-[11px] font-semibold text-rose-600 dark:text-rose-400 hover:underline"
              >
                {isUr ? 'سب صاف کریں' : 'Clear all'}
              </button>
            </div>

            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {history.map((item) => (
                <div key={item.id} className="py-2.5 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => void loadSocialVideo(item.originalUrl)}
                    className="flex-1 min-w-0 text-start group"
                  >
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`text-[10px] font-semibold px-1.5 py-0.5 rounded border ${PLATFORM_BADGE_STYLES[item.platform]}`}
                      >
                        {formatPlatformLabel(item.platform, item.kind)}
                      </span>
                      <span className="text-[10px] text-slate-400 inline-flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        {formatRelativeTime(item.playedAtMs, isUr)}
                      </span>
                    </div>
                    <p className="text-xs font-medium text-slate-800 dark:text-slate-100 truncate mt-1 group-hover:text-emerald-600 dark:group-hover:text-emerald-400">
                      {item.title || item.canonicalUrl}
                    </p>
                  </button>
                  <button
                    type="button"
                    onClick={() => removeHistoryItem(item.id)}
                    className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 shrink-0"
                    aria-label="Remove history item"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
