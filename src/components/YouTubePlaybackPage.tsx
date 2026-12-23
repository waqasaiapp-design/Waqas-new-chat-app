import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Clock,
  ExternalLink,
  Headphones,
  Heart,
  History,
  Info,
  ListVideo,
  Loader2,
  Minimize2,
  Pause,
  Pencil,
  PictureInPicture2,
  Play,
  PlaySquare,
  Plus,
  Search,
  SkipBack,
  SkipForward,
  Square,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import type { Language } from '../types/chat';
import {
  buildSafeYouTubeWatchUrl,
  buildYouTubeThumbnail,
  extractYouTubeVideoId,
  formatVideoDuration,
  formatViewCount,
  YouTubeVideoItem,
} from '../lib/youtubeUtils';
import {
  fetchYouTubeApiStatus,
  fetchYouTubeVideoDetails,
  searchYouTubeVideos,
  YouTubeApiClientError,
  YouTubeApiStatus,
} from '../lib/youtubeApiClient';
import { useYouTubePlayback } from './YouTubePlaybackContext';

type SubTab = 'search' | 'history' | 'favorites' | 'playlists';

interface YouTubePlaybackPageProps {
  language: Language;
}

export const YouTubePlaybackPage: React.FC<YouTubePlaybackPageProps> = ({ language }) => {
  const isUr = language === 'ur';
  const yt = useYouTubePlayback();

  const [subTab, setSubTab] = useState<SubTab>('search');
  const [queryInput, setQueryInput] = useState('');
  const [apiStatus, setApiStatus] = useState<YouTubeApiStatus | null>(null);
  const [results, setResults] = useState<YouTubeVideoItem[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>();
  const [lastQuery, setLastQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Playlist UI state
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [editingPlaylistId, setEditingPlaylistId] = useState<string | null>(null);
  const [editingPlaylistName, setEditingPlaylistName] = useState('');
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [playlistModalVideo, setPlaylistModalVideo] = useState<YouTubeVideoItem | null>(null);
  const [quickPlaylistName, setQuickPlaylistName] = useState('');

  const formatYouTubeSearchError = useCallback(
    (err: unknown): string => {
      if (err instanceof YouTubeApiClientError) {
        switch (err.code) {
          case 'youtube_api_unconfigured':
            return isUr
              ? 'سرور پر YOUTUBE_API_KEY ابھی سیٹ نہیں ہے۔ Google Cloud Console میں YouTube Data API v3 فعال کر کے API Key بنائیں اور اسے Railway Variables / AI Studio Settings > Secrets میں YOUTUBE_API_KEY کے طور پر شامل کریں۔ البتہ کوئی بھی YouTube ویڈیو لنک یا آئی ڈی پیسٹ کر کے ابھی چلائیں۔'
              : 'YOUTUBE_API_KEY is missing on the server. Enable "YouTube Data API v3" in Google Cloud Console, create an API key, and set YOUTUBE_API_KEY in Railway Variables or AI Studio Settings > Secrets. Direct YouTube URL/ID playback works immediately.';
          case 'youtube_api_disabled':
            return isUr
              ? `آپ کے Google Cloud پروجیکٹ میں YouTube Data API v3 فعال نہیں ہے۔ Google Cloud Console > APIs & Services > Library سے اسے Enable کریں۔ (${err.message})`
              : `YouTube Data API v3 is not enabled for this Google Cloud project. Enable it in Google Cloud Console > APIs & Services > Library. (${err.message})`;
          case 'youtube_key_invalid':
            return isUr
              ? `سرور پر سیٹ کی گئی YOUTUBE_API_KEY درست نہیں یا ختم ہو چکی ہے۔ درست API Key دوبارہ سیٹ کریں۔ (${err.message})`
              : `The configured YOUTUBE_API_KEY is invalid or expired. Verify and update the key in server environment variables. (${err.message})`;
          case 'youtube_key_restricted':
            return isUr
              ? `Google Cloud پابندیوں (HTTP Referrer / IP / API restriction) نے اس YOUTUBE_API_KEY کو بلاک کر دیا ہے۔ سرور استعمال کے لیے HTTP Referrer پابندی ہٹائیں اور YouTube Data API v3 کی اجازت دیں۔ (${err.message})`
              : `Google Cloud restrictions (referrer, IP, or API restriction) blocked this YOUTUBE_API_KEY. For server-side requests, remove HTTP referrer restrictions and allow YouTube Data API v3. (${err.message})`;
          case 'youtube_quota_exceeded':
            return isUr
              ? `YouTube Data API v3 کی روزانہ حد (Quota) پوری ہو گئی ہے۔ کوٹہ ری سیٹ ہونے کا انتظار کریں یا Google Cloud Console میں کوٹہ بڑھائیں۔`
              : `YouTube Data API v3 daily quota has been exceeded. Wait for the quota reset or increase quota in Google Cloud Console.`;
          case 'unauthorized':
            return isUr
              ? `لاگ اِن سیشن کی تصدیق نہیں ہو سکی (401)۔ براہ کرم دوبارہ سائن ان کریں۔ (${err.message})`
              : `Authentication failed (HTTP 401). Please sign in again. (${err.message})`;
          case 'forbidden':
            return isUr
              ? `YouTube سرچ استعمال کرنے کے لیے ای میل کی تصدیق درکار ہے (403)۔ (${err.message})`
              : `Email verification is required for YouTube search (HTTP 403). (${err.message})`;
          case 'youtube_timeout':
            return isUr
              ? 'YouTube سرور سے رابطہ ٹائم آؤٹ ہو گیا۔ انٹرنیٹ چیک کریں اور دوبارہ کوشش کریں۔'
              : 'Request to YouTube Data API timed out. Check internet connectivity and retry.';
          case 'youtube_network_error':
          case 'network_error':
            return isUr
              ? `نیٹ ورک خرابی: سرور یا YouTube سے رابطہ نہیں ہو سکا۔ (${err.message})`
              : `Network error: could not reach server or YouTube API. (${err.message})`;
          case 'invalid_query':
            return isUr
              ? 'درست تلاش لکھیں (1 سے 120 حروف) یا YouTube لنک پیسٹ کریں۔'
              : err.message;
          case 'rate_limited':
            return isUr
              ? 'بہت زیادہ درخواستیں بھیجی گئیں۔ چند منٹ انتظار کر کے دوبارہ کوشش کریں۔'
              : err.message;
          default:
            return err.message;
        }
      }
      return err instanceof Error ? err.message : isUr ? 'نامعلوم خرابی پیش آئی۔' : 'Unexpected error while searching YouTube.';
    },
    [isUr]
  );

  useEffect(() => {
    let active = true;
    fetchYouTubeApiStatus()
      .then((status) => {
        if (active) setApiStatus(status);
      })
      .catch((err) => {
        if (active) {
          setSearchError(formatYouTubeSearchError(err));
        }
      });
    return () => {
      active = false;
    };
  }, [formatYouTubeSearchError]);

  const handleSubmit = useCallback(
    async (e?: React.FormEvent) => {
      if (e) e.preventDefault();
      const raw = queryInput.trim();
      if (!raw) {
        setSearchError(
          isUr
            ? 'براہ کرم کوئی ویڈیو کا نام، گانا، چینل یا YouTube لنک درج کریں۔'
            : 'Please enter a video title, song name, channel name, or YouTube URL.'
        );
        return;
      }

      setSearchError(null);
      setSubTab('search');

      // Direct YouTube URL or 11-char ID plays immediately using official IFrame API + oEmbed
      const extractedId = extractYouTubeVideoId(raw);
      if (extractedId) {
        setLoading(true);
        try {
          const video = await fetchYouTubeVideoDetails(extractedId);
          setResults((prev) => [video, ...prev.filter((v) => v.videoId !== video.videoId)].slice(0, 20));
          setNextPageToken(undefined);
          yt.playVideo(video, [video], 0);
        } catch (err) {
          // Even if metadata lookup fails, official IFrame Player can still attempt real playback
          const fallbackVideo: YouTubeVideoItem = {
            videoId: extractedId,
            title: `YouTube Video (${extractedId})`,
            channelTitle: 'YouTube',
            thumbnailUrl: buildYouTubeThumbnail(extractedId),
            durationSeconds: 0,
            durationFormatted: '',
            embeddable: true,
          };
          yt.playVideo(fallbackVideo, [fallbackVideo], 0);
          setSearchError(formatYouTubeSearchError(err));
        } finally {
          setLoading(false);
        }
        return;
      }

      setLoading(true);
      setLastQuery(raw);
      try {
        const res = await searchYouTubeVideos({
          query: raw,
          maxResults: 12,
          languageHint: isUr ? 'ur' : undefined,
        });
        setResults(res.items);
        setNextPageToken(res.nextPageToken);
        if (res.items.length === 0) {
          setSearchError(
            isUr
              ? `"${raw}" کے لیے YouTube پر کوئی ایمبیڈایبل ویڈیو نہیں ملی۔`
              : `No embeddable YouTube videos found for "${raw}".`
          );
        }
      } catch (err) {
        setSearchError(formatYouTubeSearchError(err));
      } finally {
        setLoading(false);
      }
    },
    [formatYouTubeSearchError, isUr, queryInput, yt]
  );

  const handleLoadMore = useCallback(async () => {
    if (!lastQuery || !nextPageToken || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await searchYouTubeVideos({
        query: lastQuery,
        pageToken: nextPageToken,
        maxResults: 12,
        languageHint: isUr ? 'ur' : undefined,
      });
      setResults((prev) => {
        const seen = new Set(prev.map((v) => v.videoId));
        return [...prev, ...res.items.filter((v) => !seen.has(v.videoId))];
      });
      setNextPageToken(res.nextPageToken);
    } catch (err) {
      setSearchError(formatYouTubeSearchError(err));
    } finally {
      setLoadingMore(false);
    }
  }, [formatYouTubeSearchError, isUr, lastQuery, loadingMore, nextPageToken]);

  const handlePasteLink = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text?.trim()) {
        setQueryInput(text.trim());
      }
    } catch {
      // Clipboard permission denied — user can paste manually
    }
  }, []);

  const handleCreatePlaylist = (e: React.FormEvent) => {
    e.preventDefault();
    const created = yt.createPlaylist(newPlaylistName);
    if (created) {
      setNewPlaylistName('');
      setSelectedPlaylistId(created.id);
    }
  };

  const activePlaylist =
    yt.library.playlists.find((p) => p.id === selectedPlaylistId) ||
    yt.library.playlists[0] ||
    null;

  const currentIsFavorite = yt.currentVideo ? yt.isFavorite(yt.currentVideo.videoId) : false;
  const progressPct =
    yt.durationSec > 0 ? Math.min(100, Math.max(0, (yt.currentTimeSec / yt.durationSec) * 100)) : 0;

  return (
    <div
      dir={isUr ? 'rtl' : 'ltr'}
      className="h-full w-full overflow-y-auto bg-white dark:bg-[#0B141A] pb-28 md:pb-12"
    >
      {/* Top Header */}
      <header className="sticky top-0 z-20 bg-white/95 dark:bg-[#111B21]/95 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3">
        <div className="max-w-6xl mx-auto flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-red-600 text-white flex items-center justify-center shrink-0 shadow-sm">
                <PlaySquare className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h1 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white truncate">
                  YouTube Playback Video
                </h1>
                <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400 truncate">
                  WAQAS POS SOFTWARE · Official YouTube Player
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold shrink-0 ${
                  yt.backgroundRuntime === 'native-android'
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                    : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                }`}
              >
                <Headphones className="w-3 h-3" />
                {yt.backgroundRuntime === 'native-android'
                  ? isUr
                    ? 'Native Android APK'
                    : 'Native Android APK'
                  : isUr
                    ? 'Browser / PWA Mode'
                    : 'Browser / PWA Mode'}
              </span>

              {!yt.isOnline && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200 shrink-0">
                  <WifiOff className="w-3.5 h-3.5" />
                  {isUr ? 'آف لائن' : 'Offline'}
                </span>
              )}
            </div>
          </div>

          {/* Search Bar */}
          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute top-1/2 -translate-y-1/2 start-3.5 pointer-events-none" />
              <input
                type="search"
                enterKeyHint="search"
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder={
                  isUr
                    ? 'ویڈیو، چینل تلاش کریں یا YouTube لنک پیسٹ کریں...'
                    : 'Search videos, channels, or paste any YouTube URL / ID...'
                }
                className="w-full h-11 ps-10 pe-9 rounded-full border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500/30 focus:border-red-500"
              />
              {queryInput && (
                <button
                  type="button"
                  onClick={() => setQueryInput('')}
                  className="absolute top-1/2 -translate-y-1/2 end-2.5 p-1 rounded-full text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  aria-label="Clear search"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={handlePasteLink}
              className="hidden sm:inline-flex items-center justify-center h-11 px-4 rounded-full border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
            >
              {isUr ? 'لنک پیسٹ کریں' : 'Paste URL'}
            </button>
            <button
              type="submit"
              disabled={loading}
              className="h-11 px-5 rounded-full bg-red-600 hover:bg-red-700 text-white text-sm font-semibold inline-flex items-center gap-2 shrink-0 disabled:opacity-60 transition-colors"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
              <span className="hidden sm:inline">{isUr ? 'تلاش / چلائیں' : 'Search / Play'}</span>
            </button>
          </form>

          {/* Sub Navigation Tabs */}
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {(
              [
                {
                  id: 'search',
                  label: isUr ? 'نتائج' : 'Search Results',
                  icon: <Search className="w-3.5 h-3.5" />,
                  count: results.length,
                },
                {
                  id: 'history',
                  label: isUr ? 'حالیہ / ہسٹری' : 'Watch History',
                  icon: <History className="w-3.5 h-3.5" />,
                  count: yt.library.history.length,
                },
                {
                  id: 'favorites',
                  label: isUr ? 'پسندیدہ' : 'Favorites',
                  icon: <Heart className="w-3.5 h-3.5" />,
                  count: yt.library.favorites.length,
                },
                {
                  id: 'playlists',
                  label: isUr ? 'پلے لسٹس' : 'Playlists',
                  icon: <ListVideo className="w-3.5 h-3.5" />,
                  count: yt.library.playlists.length,
                },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-colors ${
                  subTab === tab.id
                    ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700'
                }`}
              >
                {tab.icon}
                <span>{tab.label}</span>
                {tab.count > 0 && (
                  <span className="opacity-70 tabular-nums">({tab.count})</span>
                )}
              </button>
            ))}
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 sm:px-6 pt-5 space-y-5">
        {/* Honest Server API Configuration Notice (only shown when YOUTUBE_API_KEY is missing) */}
        {apiStatus && !apiStatus.searchAvailable && (
          <div className="rounded-2xl border border-amber-200 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-950/30 p-3.5 flex items-start gap-3">
            <Info className="w-4 h-4 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
            <div className="text-xs leading-relaxed text-amber-900 dark:text-amber-100">
              {isUr ? (
                <>
                  <strong>لائیو YouTube سرچ نوٹس:</strong> سرور پر <code>YOUTUBE_API_KEY</code> ابھی کنفیگر نہیں ہے۔
                  کی ورڈ اور چینل سرچ کے لیے سرور ماحولیاتی متغیرات (Railway Variables / Secrets) میں{' '}
                  <code>YOUTUBE_API_KEY</code> شامل کریں۔{' '}
                  <strong>کوئی بھی YouTube ویڈیو لنک یا 11 حروف کی آئی ڈی اوپر پیسٹ کر کے ابھی چلائیں!</strong>
                </>
              ) : (
                <>
                  <strong>Live YouTube Search Notice:</strong> <code>YOUTUBE_API_KEY</code> is not configured on the
                  server yet. Add it in Railway Variables (or Settings &gt; Secrets) to enable keyword and channel
                  search. <strong>Direct YouTube video URLs and IDs work immediately via the official player.</strong>
                </>
              )}
            </div>
          </div>
        )}

        {/* Active Video Player Card */}
        {yt.currentVideo && (
          <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] overflow-hidden shadow-sm">
            {/* Persistent IFrame Dock Slot */}
            {!yt.isMinimized ? (
              <div
                ref={yt.setDockElement}
                className="relative w-full aspect-video bg-black flex items-center justify-center"
              >
                {!yt.isReady && (
                  <div className="flex flex-col items-center gap-2 text-white/80 text-xs">
                    <Loader2 className="w-6 h-6 animate-spin" />
                    <span>{isUr ? 'آفیشل YouTube پلیئر لوڈ ہو رہا ہے...' : 'Loading official YouTube player...'}</span>
                  </div>
                )}
              </div>
            ) : (
              <div className="p-4 bg-slate-50 dark:bg-slate-900/60 flex items-center justify-between gap-3">
                <span className="text-xs text-slate-600 dark:text-slate-300">
                  {isUr
                    ? 'ویڈیو منی پلیئر میں چل رہی ہے۔'
                    : 'Playing inside the floating mini-player.'}
                </span>
                <button
                  type="button"
                  onClick={yt.expand}
                  className="px-3 py-1.5 rounded-full bg-red-600 text-white text-xs font-semibold"
                >
                  {isUr ? 'یہاں بڑا کریں' : 'Restore here'}
                </button>
              </div>
            )}

            {/* Playback Error or Honest Background Restriction Notice */}
            {yt.playerError && (
              <div className="mx-4 mt-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800/60 p-3 flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 text-xs text-red-800 dark:text-red-200">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{yt.playerError}</span>
                </div>
                <button
                  type="button"
                  onClick={yt.clearError}
                  className="text-red-500 hover:text-red-700"
                  aria-label="Dismiss error"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {yt.backgroundPausedNotice && (
              <div className="mx-4 mt-3 rounded-xl bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-800/60 p-3 flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 text-xs text-sky-900 dark:text-sky-100 leading-relaxed">
                  <Info className="w-4 h-4 shrink-0 mt-0.5 text-sky-600 dark:text-sky-400" />
                  <span>
                    {isUr
                      ? 'آپ کی ڈیوائس، براؤزر یا YouTube نے بیک گراؤنڈ میں پلے بیک روک دیا ہے۔ آفیشل YouTube IFrame پلیئر YouTube کی پالیسی کے تابع ہوتا ہے — مکمل اسکرین بند YouTube بیک گراؤنڈ کے لیے YouTube Premium (آفیشل سپورٹڈ ایپس/ڈیوائسز پر) درکار ہوتا ہے، جبکہ مقامی Audio Player / مجاز ڈائریکٹ آڈیو Android Media3 ExoPlayer سروس سے بیک گراؤنڈ میں چل سکتی ہے۔ جاری رکھنے کے لیے Play دبائیں۔'
                      : 'Your browser, OS, or YouTube paused playback in the background. The official YouTube IFrame player obeys YouTube policies — guaranteed screen-off YouTube audio requires YouTube Premium on supported official clients, while legally permitted direct audio uses the native Android Media3 ExoPlayer service. Tap Play to resume.'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={yt.dismissBackgroundNotice}
                  className="text-sky-600 hover:text-sky-800"
                  aria-label="Dismiss notice"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Video Metadata + Controls */}
            <div className="p-4 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h2 className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-snug">
                    {yt.currentVideo.title}
                  </h2>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">
                      {yt.currentVideo.channelTitle}
                    </span>
                    {yt.currentVideo.viewCount !== undefined && (
                      <>
                        <span>·</span>
                        <span>
                          {formatViewCount(yt.currentVideo.viewCount)} {isUr ? 'ویوز' : 'views'}
                        </span>
                      </>
                    )}
                    {yt.durationSec > 0 && (
                      <>
                        <span>·</span>
                        <span className="tabular-nums">{formatVideoDuration(yt.durationSec)}</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => yt.toggleFavorite(yt.currentVideo!)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors ${
                      currentIsFavorite
                        ? 'bg-red-50 border-red-200 text-red-600 dark:bg-red-950/40 dark:border-red-800 dark:text-red-300'
                        : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Heart className={`w-3.5 h-3.5 ${currentIsFavorite ? 'fill-current' : ''}`} />
                    {currentIsFavorite
                      ? isUr
                        ? 'پسندیدہ'
                        : 'Saved'
                      : isUr
                        ? 'پسند کریں'
                        : 'Favorite'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPlaylistModalVideo(yt.currentVideo)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <ListVideo className="w-3.5 h-3.5" />
                    {isUr ? 'پلے لسٹ' : 'Playlist'}
                  </button>
                  <button
                    type="button"
                    onClick={yt.minimize}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Minimize2 className="w-3.5 h-3.5" />
                    {isUr ? 'منی پلیئر' : 'Minimize'}
                  </button>
                  <a
                    href={buildSafeYouTubeWatchUrl(yt.currentVideo.videoId)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-semibold border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    YouTube
                  </a>
                </div>
              </div>

              {/* Dedicated Background Play, Stop Background Play & Picture-in-Picture Bar */}
              <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-900/50 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wide ${
                      yt.backgroundPlaybackStatus === 'playing'
                        ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                        : yt.backgroundPlaybackStatus === 'paused'
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                          : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        yt.backgroundPlaybackStatus === 'playing'
                          ? 'bg-emerald-500 animate-pulse'
                          : yt.backgroundPlaybackStatus === 'paused'
                            ? 'bg-amber-500'
                            : 'bg-slate-500'
                      }`}
                    />
                    {yt.backgroundPlaybackStatus === 'playing'
                      ? isUr
                        ? 'چل رہی ہے (Playing)'
                        : 'Playing'
                      : yt.backgroundPlaybackStatus === 'paused'
                        ? isUr
                          ? 'رُکی ہوئی ہے (Paused)'
                          : 'Paused'
                        : isUr
                          ? 'بند ہے (Stopped)'
                          : 'Stopped'}
                  </span>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {yt.backgroundRuntime === 'native-android'
                      ? yt.nativeServiceActive
                        ? isUr
                          ? 'Native Android Companion سروس فعال ہے (YouTube قوانین لاگو)'
                          : 'Native Android Companion Service Active (YouTube rules apply)'
                        : isUr
                          ? 'Native Android Companion سروس بند ہے'
                          : 'Native Android Companion Service OFF'
                      : isUr
                        ? 'براؤزر / PWA موڈ — اسکرین بند YouTube پلے بیک محدود ہے (YouTube Premium / OS قوانین)'
                        : 'Browser / PWA Mode — screen-off YouTube playback is restricted (YouTube Premium / OS rules)'}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={yt.toggleBackgroundMode}
                    aria-pressed={yt.backgroundModeActive}
                    data-testid="background-playback-toggle"
                    className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-full text-xs font-bold shadow-sm transition-colors ${
                      yt.backgroundModeActive
                        ? 'bg-emerald-700 text-white ring-2 ring-emerald-400/50'
                        : 'bg-slate-600 hover:bg-slate-700 text-white'
                    }`}
                  >
                    <Headphones className="w-4 h-4" />
                    <span>
                      {isUr ? 'بیک گراؤنڈ پلے بیک: ' : 'Background Playback: '}
                      {yt.backgroundRuntime !== 'native-android'
                        ? isUr
                          ? 'OFF (APK درکار)'
                          : 'OFF (APK req.)'
                        : yt.backgroundModeActive
                          ? isUr
                            ? 'آن (ON)'
                            : 'ON'
                          : isUr
                            ? 'آف (OFF)'
                            : 'OFF'}
                    </span>
                  </button>

                  {yt.backgroundRuntime === 'native-android' && yt.notificationPermissionGranted === false && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-[11px] font-semibold">
                      <AlertCircle className="w-3 h-3" />
                      {isUr ? 'نوٹیفکیشن پرمیشن بند ہے' : 'Notifications Off'}
                    </span>
                  )}

                  {yt.backgroundRuntime === 'native-android' && yt.batteryOptimizationIgnored === false && (
                    <button
                      type="button"
                      onClick={() => yt.requestBatteryExemption()}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-full border border-amber-400 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 text-xs font-semibold hover:bg-amber-100"
                    >
                      <span>{isUr ? 'بیٹری استثنیٰ دیں' : 'Allow Battery Unrestricted'}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={yt.stopPlayback}
                    disabled={!yt.backgroundModeActive && !yt.isPlaying && yt.currentTimeSec <= 0}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-red-600 hover:bg-red-700 text-white text-xs font-bold shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" />
                    <span>{isUr ? 'روکیں (Stop)' : 'Stop Background Play'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void yt.togglePictureInPicture()}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full text-xs font-semibold border transition-colors ${
                      yt.isPipActive
                        ? 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-slate-900'
                        : 'border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111B21] text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                    title={
                      yt.isPipSupported
                        ? isUr
                          ? 'فلوٹنگ پکچر ان پکچر ونڈو کھولیں'
                          : 'Open floating Picture-in-Picture window'
                        : isUr
                          ? 'منی پلیئر میں چلائیں'
                          : 'Switch to floating mini-player'
                    }
                  >
                    <PictureInPicture2 className="w-3.5 h-3.5" />
                    <span>{yt.isPipActive ? (isUr ? 'PiP بند کریں' : 'Exit PiP') : 'Picture-in-Picture'}</span>
                  </button>
                </div>
              </div>

              {yt.backgroundNoticeMessage && (
                <div className="rounded-xl border border-amber-300 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 flex items-start justify-between gap-2 text-xs text-amber-900 dark:text-amber-200">
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{yt.backgroundNoticeMessage}</span>
                  </div>
                  <button
                    type="button"
                    onClick={yt.dismissBackgroundNotice}
                    className="p-0.5 rounded hover:bg-amber-200/60 dark:hover:bg-amber-900/60 shrink-0"
                    aria-label="Dismiss notice"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {/* Compact Playback Transport Bar + Seek */}
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 space-y-2" dir="ltr">
                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] font-medium text-slate-500 tabular-nums w-10 text-end">
                    {formatVideoDuration(yt.currentTimeSec)}
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(1, yt.durationSec)}
                    value={Math.min(yt.currentTimeSec, Math.max(1, yt.durationSec))}
                    onChange={(e) => yt.seekTo(Number(e.target.value))}
                    disabled={yt.durationSec <= 0}
                    className="flex-1 accent-red-600 h-1.5 cursor-pointer"
                    aria-label="Seek position"
                  />
                  <span className="text-[11px] font-medium text-slate-500 tabular-nums w-10">
                    {formatVideoDuration(yt.durationSec)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={yt.playPrevious}
                      className="p-2 rounded-full text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                      aria-label="Previous"
                    >
                      <SkipBack className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={yt.togglePlayPause}
                      className="w-9 h-9 rounded-full bg-red-600 hover:bg-red-700 text-white flex items-center justify-center transition-colors"
                      aria-label={yt.isPlaying ? 'Pause' : 'Play'}
                    >
                      {yt.isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ms-0.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={yt.playNext}
                      disabled={yt.queueIndex < 0 || yt.queueIndex + 1 >= yt.queue.length}
                      className="p-2 rounded-full text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-35"
                      aria-label="Next"
                    >
                      <SkipForward className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={yt.stopPlayback}
                      className="p-2 rounded-full text-slate-700 dark:text-slate-300 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40"
                      aria-label="Stop"
                      title={isUr ? 'مکمل روکیں' : 'Stop'}
                    >
                      <Square className="w-3.5 h-3.5 fill-current" />
                    </button>
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {Math.round(progressPct)}% ·{' '}
                    {yt.queue.length > 1
                      ? `${yt.queueIndex + 1}/${yt.queue.length}`
                      : yt.backgroundRuntime === 'native-android'
                        ? yt.nativeServiceActive
                          ? 'Native Service ON'
                          : 'Native Service OFF'
                        : 'Browser Mode'}
                  </div>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* Search Error Alert */}
        {searchError && subTab === 'search' && (
          <div className="rounded-2xl border border-red-200 dark:border-red-800/60 bg-red-50 dark:bg-red-950/30 p-3.5 flex items-start gap-2.5 text-xs text-red-800 dark:text-red-200 leading-relaxed">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{searchError}</span>
          </div>
        )}

        {/* SUB-TAB: SEARCH RESULTS */}
        {subTab === 'search' && (
          <section className="space-y-4">
            {results.length === 0 && !loading && (
              <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center space-y-2.5">
                <div className="w-12 h-12 rounded-2xl bg-red-50 dark:bg-red-950/40 text-red-600 mx-auto flex items-center justify-center">
                  <PlaySquare className="w-6 h-6" />
                </div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  {isUr ? 'کوئی YouTube ویڈیو تلاش کریں یا لنک پیسٹ کریں' : 'Search YouTube or paste a video link'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
                  {isUr
                    ? 'یہ صفحہ صرف آفیشل YouTube APIs اور IFrame Player استعمال کرتا ہے۔ چیٹ یا دیگر ٹیبز پر جاتے وقت بھی ویڈیو منی پلیئر میں چلتی رہتی ہے۔'
                    : 'Powered strictly by official YouTube APIs and the embedded IFrame Player. Videos continue playing in the floating mini-player when you switch to Chats or other tabs.'}
                </p>
              </div>
            )}

            {results.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {results.map((video) => {
                  const fav = yt.isFavorite(video.videoId);
                  const active = yt.currentVideo?.videoId === video.videoId;
                  return (
                    <article
                      key={video.videoId}
                      className={`group rounded-2xl border overflow-hidden bg-white dark:bg-[#111B21] transition-shadow hover:shadow-md ${
                        active
                          ? 'border-red-500 ring-1 ring-red-500/30'
                          : 'border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => yt.playVideo(video, results, 0)}
                        className="relative block w-full aspect-video bg-slate-200 dark:bg-slate-800 overflow-hidden"
                      >
                        <img
                          src={video.thumbnailUrl || buildYouTubeThumbnail(video.videoId)}
                          alt={video.title}
                          loading="lazy"
                          className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform"
                        />
                        {video.durationFormatted && (
                          <span className="absolute bottom-2 end-2 px-1.5 py-0.5 rounded bg-black/80 text-white text-[11px] font-semibold tabular-nums">
                            {video.durationFormatted}
                          </span>
                        )}
                      </button>
                      <div className="p-3 space-y-2">
                        <button
                          type="button"
                          onClick={() => yt.playVideo(video, results, 0)}
                          className="text-start block w-full"
                        >
                          <h3 className="text-sm font-semibold text-slate-900 dark:text-white line-clamp-2 leading-snug">
                            {video.title}
                          </h3>
                          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 truncate">
                            {video.channelTitle}
                            {video.viewCount !== undefined
                              ? ` · ${formatViewCount(video.viewCount)} ${isUr ? 'ویوز' : 'views'}`
                              : ''}
                          </p>
                        </button>
                        <div className="flex items-center justify-between pt-1">
                          <button
                            type="button"
                            onClick={() => yt.playVideo(video, results, 0)}
                            className="inline-flex items-center gap-1 text-xs font-semibold text-red-600 hover:text-red-700"
                          >
                            <Play className="w-3.5 h-3.5" />
                            {active ? (isUr ? 'چل رہی ہے' : 'Playing') : isUr ? 'چلائیں' : 'Play'}
                          </button>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => yt.toggleFavorite(video)}
                              className={`p-1.5 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 ${
                                fav ? 'text-red-600' : 'text-slate-400'
                              }`}
                              aria-label="Toggle favorite"
                            >
                              <Heart className={`w-4 h-4 ${fav ? 'fill-current' : ''}`} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setPlaylistModalVideo(video)}
                              className="p-1.5 rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                              aria-label="Add to playlist"
                            >
                              <Plus className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {nextPageToken && (
              <div className="flex justify-center pt-2">
                <button
                  type="button"
                  onClick={handleLoadMore}
                  disabled={loadingMore}
                  className="px-6 py-2.5 rounded-full border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-2 disabled:opacity-60"
                >
                  {loadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {isUr ? 'مزید ویڈیوز لوڈ کریں' : 'Load More Videos'}
                </button>
              </div>
            )}
          </section>
        )}

        {/* SUB-TAB: WATCH HISTORY / RECENTLY PLAYED */}
        {subTab === 'history' && (
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Clock className="w-4 h-4 text-red-600" />
                {isUr ? 'حالیہ دیکھی گئی ویڈیوز' : 'Watch History & Resume'}
              </h2>
              {yt.library.history.length > 0 && (
                <button
                  type="button"
                  onClick={yt.clearHistory}
                  className="text-xs font-semibold text-red-600 hover:underline inline-flex items-center gap-1"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {isUr ? 'ہسٹری صاف کریں' : 'Clear History'}
                </button>
              )}
            </div>

            {yt.library.history.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center text-xs text-slate-500">
                {isUr ? 'ابھی کوئی واچ ہسٹری نہیں ہے۔' : 'Your watch history is empty yet.'}
              </div>
            ) : (
              <div className="space-y-2.5">
                {yt.library.history.map((item) => {
                  const pct =
                    item.durationSeconds > 0
                      ? Math.min(100, Math.round((item.lastPositionSec / item.durationSeconds) * 100))
                      : 0;
                  return (
                    <div
                      key={item.videoId}
                      className="flex items-center gap-3 p-2.5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21]"
                    >
                      <button
                        type="button"
                        onClick={() => yt.playVideo(item, yt.library.history, item.lastPositionSec)}
                        className="relative w-28 sm:w-36 aspect-video rounded-xl overflow-hidden bg-slate-200 shrink-0"
                      >
                        <img
                          src={item.thumbnailUrl || buildYouTubeThumbnail(item.videoId)}
                          alt={item.title}
                          className="w-full h-full object-cover"
                        />
                        {pct > 0 && (
                          <div className="absolute bottom-0 left-0 right-0 h-1 bg-black/50">
                            <div className="h-full bg-red-600" style={{ width: `${pct}%` }} />
                          </div>
                        )}
                      </button>
                      <div className="min-w-0 flex-1 space-y-1">
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-white line-clamp-2">
                          {item.title}
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                          {item.channelTitle}
                        </p>
                        {item.lastPositionSec > 0 && (
                          <button
                            type="button"
                            onClick={() => yt.playVideo(item, yt.library.history, item.lastPositionSec)}
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-red-600 hover:underline"
                          >
                            <Play className="w-3 h-3" />
                            {isUr
                              ? `${formatVideoDuration(item.lastPositionSec)} سے جاری رکھیں`
                              : `Resume at ${formatVideoDuration(item.lastPositionSec)}`}
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => yt.removeHistoryItem(item.videoId)}
                        className="p-2 rounded-full text-slate-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                        aria-label="Remove from history"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* SUB-TAB: FAVORITES */}
        {subTab === 'favorites' && (
          <section className="space-y-3">
            <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <Heart className="w-4 h-4 text-red-600 fill-current" />
              {isUr ? 'پسندیدہ ویڈیوز' : 'Favorite Videos'}
            </h2>
            {yt.library.favorites.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center text-xs text-slate-500">
                {isUr
                  ? 'کسی بھی ویڈیو پر دل کا آئیکن دبا کر پسندیدہ میں شامل کریں۔'
                  : 'Tap the heart icon on any video to save it here.'}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {yt.library.favorites.map((video) => (
                  <div
                    key={video.videoId}
                    className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] overflow-hidden"
                  >
                    <button
                      type="button"
                      onClick={() => yt.playVideo(video, yt.library.favorites, 0)}
                      className="relative block w-full aspect-video bg-slate-200"
                    >
                      <img
                        src={video.thumbnailUrl || buildYouTubeThumbnail(video.videoId)}
                        alt={video.title}
                        className="w-full h-full object-cover"
                      />
                    </button>
                    <div className="p-3 flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => yt.playVideo(video, yt.library.favorites, 0)}
                        className="min-w-0 flex-1 text-start"
                      >
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-white line-clamp-2">
                          {video.title}
                        </h3>
                        <p className="text-xs text-slate-500 truncate mt-0.5">{video.channelTitle}</p>
                      </button>
                      <button
                        type="button"
                        onClick={() => yt.toggleFavorite(video)}
                        className="p-1.5 rounded-full text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
                        aria-label="Remove favorite"
                      >
                        <Heart className="w-4 h-4 fill-current" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* SUB-TAB: PLAYLISTS */}
        {subTab === 'playlists' && (
          <section className="space-y-4">
            <form onSubmit={handleCreatePlaylist} className="flex items-center gap-2">
              <input
                type="text"
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder={isUr ? 'نئی پلے لسٹ کا نام لکھیں...' : 'New playlist name...'}
                className="flex-1 h-10 px-4 rounded-full border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-red-500/30"
              />
              <button
                type="submit"
                disabled={!newPlaylistName.trim()}
                className="h-10 px-4 rounded-full bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-40"
              >
                <Plus className="w-4 h-4" />
                {isUr ? 'بنائیں' : 'Create'}
              </button>
            </form>

            {yt.library.playlists.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center text-xs text-slate-500">
                {isUr
                  ? 'ابھی کوئی پلے لسٹ نہیں ہے۔ اوپر سے نئی پلے لسٹ بنائیں۔'
                  : 'No playlists yet. Create your first playlist above.'}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {/* Playlist list */}
                <div className="space-y-2">
                  {yt.library.playlists.map((pl) => {
                    const isSelected = activePlaylist?.id === pl.id;
                    const isEditing = editingPlaylistId === pl.id;
                    return (
                      <div
                        key={pl.id}
                        className={`rounded-2xl border p-3 transition-colors ${
                          isSelected
                            ? 'border-red-500 bg-red-50/50 dark:bg-red-950/20'
                            : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21]'
                        }`}
                      >
                        {isEditing ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={editingPlaylistName}
                              onChange={(e) => setEditingPlaylistName(e.target.value)}
                              className="flex-1 h-8 px-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-xs"
                              autoFocus
                            />
                            <button
                              type="button"
                              onClick={() => {
                                yt.renamePlaylist(pl.id, editingPlaylistName);
                                setEditingPlaylistId(null);
                              }}
                              className="p-1.5 rounded-lg bg-emerald-600 text-white"
                              aria-label="Save name"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => setSelectedPlaylistId(pl.id)}
                              className="min-w-0 flex-1 text-start"
                            >
                              <p className="text-sm font-semibold text-slate-900 dark:text-white truncate">
                                {pl.name}
                              </p>
                              <p className="text-[11px] text-slate-500">
                                {pl.videos.length} {isUr ? 'ویڈیوز' : 'videos'}
                              </p>
                            </button>
                            <div className="flex items-center gap-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingPlaylistId(pl.id);
                                  setEditingPlaylistName(pl.name);
                                }}
                                className="p-1.5 rounded-full text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                                aria-label="Rename playlist"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => yt.deletePlaylist(pl.id)}
                                className="p-1.5 rounded-full text-slate-400 hover:text-red-600"
                                aria-label="Delete playlist"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Active playlist tracks */}
                <div className="md:col-span-2 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 space-y-3">
                  {activePlaylist && (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                          {activePlaylist.name}
                        </h3>
                        {activePlaylist.videos.length > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              yt.playVideo(activePlaylist.videos[0], activePlaylist.videos, 0)
                            }
                            className="px-3.5 py-1.5 rounded-full bg-red-600 hover:bg-red-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                          >
                            <Play className="w-3.5 h-3.5" />
                            {isUr ? 'سب چلائیں' : 'Play All'}
                          </button>
                        )}
                      </div>

                      {activePlaylist.videos.length === 0 ? (
                        <p className="text-xs text-slate-500 py-6 text-center">
                          {isUr
                            ? 'اس پلے لسٹ میں ابھی کوئی ویڈیو نہیں ہے۔'
                            : 'This playlist has no videos yet.'}
                        </p>
                      ) : (
                        <div className="space-y-2">
                          {activePlaylist.videos.map((v) => (
                            <div
                              key={v.videoId}
                              className="flex items-center gap-3 p-2 rounded-xl border border-slate-100 dark:border-slate-800"
                            >
                              <button
                                type="button"
                                onClick={() => yt.playVideo(v, activePlaylist.videos, 0)}
                                className="w-24 aspect-video rounded-lg overflow-hidden bg-slate-200 shrink-0"
                              >
                                <img
                                  src={v.thumbnailUrl || buildYouTubeThumbnail(v.videoId)}
                                  alt={v.title}
                                  className="w-full h-full object-cover"
                                />
                              </button>
                              <button
                                type="button"
                                onClick={() => yt.playVideo(v, activePlaylist.videos, 0)}
                                className="min-w-0 flex-1 text-start"
                              >
                                <p className="text-xs font-semibold text-slate-900 dark:text-white line-clamp-2">
                                  {v.title}
                                </p>
                                <p className="text-[11px] text-slate-500 truncate mt-0.5">
                                  {v.channelTitle}
                                </p>
                              </button>
                              <button
                                type="button"
                                onClick={() => yt.removeFromPlaylist(activePlaylist.id, v.videoId)}
                                className="p-1.5 rounded-full text-slate-400 hover:text-red-600"
                                aria-label="Remove video"
                              >
                                <X className="w-4 h-4" />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {/* Honest Policy & Background Playback Guide */}
        <footer className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#111B21]/60 p-4 text-[11px] leading-relaxed text-slate-600 dark:text-slate-400 space-y-1">
          <p className="font-semibold text-slate-800 dark:text-slate-200">
            {isUr
              ? 'بیک گراؤنڈ پلے بیک اور آفیشل YouTube پالیسی نوٹس'
              : 'Background Playback & Official YouTube Policy Notice'}
          </p>
          <p>
            {isUr
              ? 'WAQAS CHAT صرف آفیشل YouTube Data API v3 اور ایمبیڈڈ YouTube IFrame Player API استعمال کرتا ہے۔ اشتہارات، DRM یا پابندیوں کو نظرانداز نہیں کیا جاتا۔ موبائل ویب براؤزر/PWA میں اسکرین بند ہونے پر بیک گراؤنڈ آڈیو YouTube اور آپ کے آپریٹنگ سسٹم کی پالیسیوں کے تابع ہوتی ہے (مسلسل بیک گراؤنڈ پلے بیک کے لیے YouTube Premium یا نیٹو Android Foreground Service + MediaSession درکار ہوتا ہے اور force-stop کے بعد کوئی ایپ پلے بیک جاری نہیں رکھ سکتی)۔'
              : 'WAQAS CHAT uses only the official YouTube Data API v3 and embedded YouTube IFrame Player API. Ads, restrictions, and playback policies are never bypassed. In mobile browsers/PWAs, lock-screen or background playback follows official YouTube and OS rules (continuous background play may require YouTube Premium or a native Android Foreground Service + MediaSession, and no playback can survive Android force-stop).'}
          </p>
          <p className="pt-1 font-medium text-slate-500">
            YouTube Playback Video · Developed by WAQAS POS SOFTWARE
          </p>
        </footer>
      </main>

      {/* Add to Playlist Modal */}
      {playlistModalVideo && (
        <div
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setPlaylistModalVideo(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 p-4 space-y-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                {isUr ? 'پلے لسٹ میں شامل کریں' : 'Save to Playlist'}
              </h3>
              <button
                type="button"
                onClick={() => setPlaylistModalVideo(null)}
                className="p-1 rounded-full text-slate-400 hover:text-slate-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="max-h-52 overflow-y-auto space-y-1.5">
              {yt.library.playlists.length === 0 ? (
                <p className="text-xs text-slate-500 py-3 text-center">
                  {isUr ? 'پہلے نیچے نئی پلے لسٹ بنائیں۔' : 'Create a playlist below.'}
                </p>
              ) : (
                yt.library.playlists.map((pl) => {
                  const exists = pl.videos.some((v) => v.videoId === playlistModalVideo.videoId);
                  return (
                    <button
                      key={pl.id}
                      type="button"
                      onClick={() => {
                        if (exists) yt.removeFromPlaylist(pl.id, playlistModalVideo.videoId);
                        else yt.addToPlaylist(pl.id, playlistModalVideo);
                      }}
                      className="w-full flex items-center justify-between px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
                    >
                      <span className="truncate">{pl.name}</span>
                      {exists ? (
                        <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                      ) : (
                        <Plus className="w-4 h-4 text-slate-400 shrink-0" />
                      )}
                    </button>
                  );
                })
              )}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                const created = yt.createPlaylist(quickPlaylistName);
                if (created) {
                  yt.addToPlaylist(created.id, playlistModalVideo);
                  setQuickPlaylistName('');
                }
              }}
              className="flex items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800"
            >
              <input
                type="text"
                value={quickPlaylistName}
                onChange={(e) => setQuickPlaylistName(e.target.value)}
                placeholder={isUr ? 'نئی پلے لسٹ بنائیں...' : 'New playlist name...'}
                className="flex-1 h-9 px-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs"
              />
              <button
                type="submit"
                disabled={!quickPlaylistName.trim()}
                className="h-9 px-3 rounded-lg bg-red-600 text-white text-xs font-semibold disabled:opacity-40"
              >
                {isUr ? 'بنائیں' : 'Add'}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
