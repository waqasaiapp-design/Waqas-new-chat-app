import React, { useEffect, useMemo, useRef } from 'react';
import {
  AlertCircle,
  ExternalLink,
  Globe,
  Loader2,
  PictureInPicture2,
  Play,
  X,
} from 'lucide-react';
import {
  formatPlatformLabel,
  parseUniversalMediaUrl,
  type UniversalPlatform,
} from '../lib/universalMediaLink';
import type { Language } from '../types/chat';
import { useMusicPlayer } from './MusicPlayerContext';

interface UniversalVideoEmbedCardProps {
  language: Language;
  onBeforePlayEmbed?: () => void;
}

const PLATFORM_STYLES: Record<UniversalPlatform, string> = {
  youtube: 'bg-rose-100 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800',
  tiktok: 'bg-cyan-100 text-cyan-800 border-cyan-200 dark:bg-cyan-950/50 dark:text-cyan-300 dark:border-cyan-800',
  facebook: 'bg-blue-100 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800',
};

export const UniversalVideoEmbedCard: React.FC<UniversalVideoEmbedCardProps> = ({
  language,
}) => {
  const isUr = language === 'ur';
  const {
    embedLinkInput,
    setEmbedLinkInput,
    embedLoading,
    embedError,
    clearEmbedError,
    activeEmbed,
    embedIframeFailed,
    isEmbedPipSupported,
    loadUniversalEmbed,
    closeUniversalEmbed,
    requestEmbedPip,
    registerEmbedSlot,
  } = useMusicPlayer();

  const slotRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    registerEmbedSlot(slotRef.current);
    return () => {
      registerEmbedSlot(null);
    };
  }, [registerEmbedSlot, activeEmbed, embedIframeFailed]);

  const liveDetection = useMemo(() => {
    const trimmed = embedLinkInput.trim();
    if (!trimmed) return null;
    return parseUniversalMediaUrl(trimmed);
  }, [embedLinkInput]);

  const handleLoadLink = async (e: React.FormEvent) => {
    e.preventDefault();
    await loadUniversalEmbed();
  };

  const canRenderIframe = Boolean(
    activeEmbed &&
      activeEmbed.embedStatus !== 'unavailable' &&
      activeEmbed.embedUrl &&
      !embedIframeFailed
  );

  return (
    <section
      className="rounded-2xl border border-emerald-500/30 bg-white dark:bg-[#111B21] p-4 sm:p-5 shadow-sm space-y-4"
      aria-label="Universal Video and Music Link Player"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-emerald-600/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
            <Globe className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-slate-900 dark:text-white">
              {isUr ? 'یونیورسل ویڈیو لنک پلیئر' : 'Universal Video Link Player'}
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {isUr
                ? 'YouTube ویڈیو/Shorts، TikTok اور Facebook پبلک ویڈیو/Reel کے آفیشل ایمبیڈ پلیئر'
                : 'Official embeds for YouTube (Video & Shorts), TikTok, and Facebook (Video & Reel)'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold">
          <span className="px-2 py-0.5 rounded-md border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300">
            YouTube
          </span>
          <span className="px-2 py-0.5 rounded-md border border-cyan-200 dark:border-cyan-800 bg-cyan-50 dark:bg-cyan-950/40 text-cyan-800 dark:text-cyan-300">
            TikTok
          </span>
          <span className="px-2 py-0.5 rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300">
            Facebook
          </span>
        </div>
      </div>

      {/* Single Universal Input Field */}
      <form onSubmit={handleLoadLink} className="space-y-2">
        <div className="flex flex-col sm:flex-row gap-2">
          <div className="relative flex-1 min-w-0">
            <input
              type="text"
              value={embedLinkInput}
              onChange={(e) => {
                setEmbedLinkInput(e.target.value);
                clearEmbedError();
              }}
              placeholder={
                isUr
                  ? 'YouTube، Shorts، TikTok یا Facebook Video/Reel لنک چسپاں کریں...'
                  : 'Paste YouTube, Shorts, TikTok, or Facebook Video/Reel link...'
              }
              className="w-full ps-3 pe-9 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
              aria-label="Universal video link input"
            />
            {embedLinkInput && (
              <button
                type="button"
                onClick={() => {
                  setEmbedLinkInput('');
                  clearEmbedError();
                }}
                className="absolute end-2 top-1/2 -translate-y-1/2 p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                aria-label="Clear link"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          <button
            type="submit"
            disabled={embedLoading || !embedLinkInput.trim()}
            className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5 shrink-0"
          >
            {embedLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
            {isUr ? 'چلائیں' : 'Load Player'}
          </button>
        </div>

        {/* Live auto-detected platform badge */}
        {liveDetection && liveDetection.ok && (
          <div className="flex items-center gap-2 text-[11px]">
            <span className="text-slate-500 dark:text-slate-400">
              {isUr ? 'پلیٹ فارم:' : 'Detected:'}
            </span>
            <span
              className={`px-2 py-0.5 rounded-md border font-semibold ${PLATFORM_STYLES[liveDetection.platform]}`}
            >
              {formatPlatformLabel(liveDetection.platform, liveDetection.kind)}
            </span>
            {liveDetection.needsRedirectResolution && (
              <span className="text-slate-500 dark:text-slate-400">
                {isUr ? '(شارٹ لنک خودکار کھولا جائے گا)' : '(short link will be resolved)'}
              </span>
            )}
          </div>
        )}
      </form>

      {/* Invalid URL / Parse Error */}
      {embedError && (
        <div className="flex items-start gap-2.5 text-xs px-3.5 py-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="flex-1">{embedError}</span>
        </div>
      )}

      {/* Active Embedded Player Slot (backed by persistent iframe in MusicPlayerContext) */}
      {activeEmbed && (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B141A] p-3 sm:p-4 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${PLATFORM_STYLES[activeEmbed.platform]}`}
                >
                  {formatPlatformLabel(activeEmbed.platform, activeEmbed.kind)}
                </span>
                {activeEmbed.authorName && (
                  <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {activeEmbed.authorName}
                  </span>
                )}
              </div>
              {activeEmbed.title && (
                <p className="text-sm font-semibold text-slate-900 dark:text-white line-clamp-2">
                  {activeEmbed.title}
                </p>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {canRenderIframe && isEmbedPipSupported && (
                <button
                  type="button"
                  onClick={requestEmbedPip}
                  className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
                  title={isUr ? 'پکچر ان پکچر (PiP)' : 'Picture-in-Picture'}
                  aria-label="Enter Picture-in-Picture"
                >
                  <PictureInPicture2 className="w-4 h-4" />
                </button>
              )}
              <button
                type="button"
                onClick={closeUniversalEmbed}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800"
                aria-label="Close embedded player"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {activeEmbed.embedStatus === 'unavailable' && activeEmbed.statusMessage && (
            <div className="flex items-start gap-2 text-xs px-3 py-2 rounded-xl border bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{activeEmbed.statusMessage}</span>
            </div>
          )}

          {canRenderIframe ? (
            <div
              ref={slotRef}
              className={`w-full rounded-xl bg-black border border-slate-300 dark:border-slate-700 overflow-hidden ${
                activeEmbed.aspectRatio === '9:16'
                  ? 'max-w-[310px] sm:max-w-[350px] mx-auto aspect-[9/16] max-h-[62dvh] min-h-[340px]'
                  : 'aspect-video min-h-[200px]'
              }`}
              aria-label="Embedded video display slot"
            />
          ) : (
            <div className="rounded-xl border border-dashed border-rose-300 dark:border-rose-800 bg-white dark:bg-[#111B21] p-6 text-center space-y-2.5">
              <AlertCircle className="w-7 h-7 text-rose-500 mx-auto" />
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                {isUr ? 'یہ ویڈیو ایپ کے اندر نہیں چلائی جا سکتی' : 'This video cannot be embedded here'}
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {isUr
                  ? 'ویڈیو پرائیویٹ، ڈیلیٹ، لاگ ان سے محفوظ، غیر حل شدہ شارٹ لنک یا ایمبیڈ کے لیے بند ہو سکتی ہے۔'
                  : 'The video may be private, deleted, login-restricted, an unresolved share link, or disabled for embedding.'}
              </p>
            </div>
          )}

          {/* Always provide Open Original Video fallback */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <a
              href={activeEmbed.canonicalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 dark:bg-emerald-600 hover:bg-slate-800 dark:hover:bg-emerald-700 text-white text-xs font-semibold"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              {isUr ? 'اصل ویڈیو کھولیں' : 'Open Original Video'}
            </a>
            <p className="text-[10px] text-slate-500 dark:text-slate-400">
              {activeEmbed.embedStatus === 'unverified' && activeEmbed.statusMessage
                ? activeEmbed.statusMessage
                : isUr
                  ? 'ایپ کے اندر پیج تبدیل کرنے پر ویڈیو چلتی رہے گی؛ Facebook/TikTok کے لیے اسکرین لاک بیک گراؤنڈ پلے بیک کی ضمانت نہیں ہے۔'
                  : 'Stays active while navigating inside WAQAS CHAT. Background playback on screen lock is not guaranteed for embedded platform videos.'}
            </p>
          </div>
        </div>
      )}
    </section>
  );
};
