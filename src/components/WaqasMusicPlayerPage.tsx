import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Disc3,
  ExternalLink,
  Link2,
  Loader2,
  Music,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  Repeat1,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { auth } from '../lib/firebase';
import { formatMusicDuration } from '../lib/musicPlayerUtils';
import type { Language } from '../types/chat';
import type { MusicTrack } from '../types/music';
import { useMusicPlayer } from './MusicPlayerContext';
import { UniversalVideoEmbedCard } from './UniversalVideoEmbedCard';

interface WaqasMusicPlayerPageProps {
  language: Language;
}

export const WaqasMusicPlayerPage: React.FC<WaqasMusicPlayerPageProps> = ({ language }) => {
  const isUr = language === 'ur';
  const {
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
  } = useMusicPlayer();

  const [searchQuery, setSearchQuery] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [tracks, setTracks] = useState<MusicTrack[]>([]);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  const [directUrl, setDirectUrl] = useState('');
  const [directTitle, setDirectTitle] = useState('');
  const [directError, setDirectError] = useState<string | null>(null);

  const getAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const token = await auth.currentUser?.getIdToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }, []);

  const loadTrending = useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    setActiveQuery('');
    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/music/trending?limit=20', { headers });
      const data = (await res.json()) as {
        ok?: boolean;
        tracks?: MusicTrack[];
        message?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.message || 'Unable to load trending free music.');
      }
      setTracks(Array.isArray(data.tracks) ? data.tracks : []);
    } catch (err: unknown) {
      setTracks([]);
      setFetchError(
        err instanceof Error
          ? err.message
          : isUr
            ? 'مفت میوزک سروس سے رابطہ نہیں ہو سکا۔'
            : 'Failed to reach the free music service.'
      );
    } finally {
      setLoading(false);
    }
  }, [getAuthHeaders, isUr]);

  useEffect(() => {
    loadTrending();
  }, [loadTrending]);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = searchQuery.trim();
    if (!cleaned) {
      loadTrending();
      return;
    }
    setLoading(true);
    setFetchError(null);
    setActiveQuery(cleaned);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/music/search?q=${encodeURIComponent(cleaned)}&limit=20`, {
        headers,
      });
      const data = (await res.json()) as {
        ok?: boolean;
        tracks?: MusicTrack[];
        message?: string;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.message || 'Search failed.');
      }
      setTracks(Array.isArray(data.tracks) ? data.tracks : []);
    } catch (err: unknown) {
      setTracks([]);
      setFetchError(
        err instanceof Error
          ? err.message
          : isUr
            ? 'گانے تلاش کرنے میں مسئلہ پیش آیا۔'
            : 'Unable to complete music search.'
      );
    } finally {
      setLoading(false);
    }
  };

  const handlePlayDirectUrl = (e: React.FormEvent) => {
    e.preventDefault();
    setDirectError(null);
    const result = addAndPlayDirectUrl(directUrl, directTitle);
    if (!result.ok) {
      setDirectError(result.error || 'Invalid direct audio URL.');
      return;
    }
    setDirectUrl('');
    setDirectTitle('');
  };

  const maxSeek = Math.max(durationSec, currentTimeSec, 1);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-slate-50 dark:bg-[#0B141A] pb-24 md:pb-10">
      <div className="max-w-5xl mx-auto px-4 py-5 space-y-5">
        {/* Header */}
        <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
              <Music className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-xl font-display font-bold text-slate-900 dark:text-white tracking-tight">
                {isUr ? 'WAQAS Music Player' : 'WAQAS Music Player'}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {isUr
                  ? 'YouTube، TikTok اور Facebook آفیشل ویڈیو ایمبیڈز، Audius مفت میوزک اور براہِ راست HTTPS آڈیو'
                  : 'Official YouTube, TikTok & Facebook embeds, Audius free music & direct HTTPS audio URLs'}
              </p>
            </div>
          </div>

          <div className="text-[11px] font-medium px-3 py-1.5 rounded-full border border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 self-start sm:self-auto">
            {runtimeMode === 'native-android'
              ? isUr
                ? 'اینڈرائیڈ Media3 ExoPlayer (اسکرین لاک بیک گراؤنڈ)'
                : 'Android Media3 ExoPlayer · Background Ready'
              : isUr
                ? 'ویب / PWA آڈیو + Media Session'
                : 'Web / PWA Audio · Media Session'}
          </div>
        </header>

        {/* Universal Video & Music Link Player (YouTube / Shorts, TikTok, Facebook / Reels) */}
        <UniversalVideoEmbedCard
          language={language}
          onBeforePlayEmbed={() => {
            if (isPlaying) togglePlayPause();
          }}
        />

        {/* Now Playing Card */}
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 sm:p-5 shadow-sm">
          <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4">
            {/* Artwork */}
            {currentTrack?.artworkUrl ? (
              <img
                src={currentTrack.artworkUrl}
                alt={currentTrack.title}
                className="w-28 h-28 sm:w-32 sm:h-32 rounded-2xl object-cover shrink-0 border border-slate-200 dark:border-slate-700 shadow-md"
              />
            ) : (
              <div className="w-28 h-28 sm:w-32 sm:h-32 rounded-2xl bg-emerald-600/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0 border border-emerald-500/20">
                <Disc3 className={`w-12 h-12 ${isPlaying ? 'animate-spin' : ''}`} />
              </div>
            )}

            {/* Metadata + Controls */}
            <div className="flex-1 min-w-0 w-full space-y-3 text-center sm:text-start">
              <div className="min-w-0">
                <h2 className="text-lg font-bold text-slate-900 dark:text-white truncate">
                  {currentTrack
                    ? currentTrack.title
                    : isUr
                      ? 'کوئی گانا منتخب نہیں'
                      : 'No track selected'}
                </h2>
                <p className="text-sm text-slate-600 dark:text-slate-300 truncate">
                  {currentTrack
                    ? currentTrack.artist
                    : isUr
                      ? 'نیچے گانا تلاش کریں یا ڈائریکٹ آڈیو URL چسپاں کریں'
                      : 'Search for a free track below or paste a direct HTTPS audio URL'}
                </p>
                {currentTrack && (
                  <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2 mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                    <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800">
                      {currentTrack.source === 'audius' ? 'Audius Free Stream' : 'Direct HTTPS URL'}
                    </span>
                    {currentTrack.genre && (
                      <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800">
                        {currentTrack.genre}
                      </span>
                    )}
                    {currentTrack.permalink && (
                      <a
                        href={currentTrack.permalink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 hover:underline"
                      >
                        Audius <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                )}
              </div>

              {/* Status / Reconnect / Error */}
              {statusMessage && (
                <div className="flex items-center gap-2 text-xs px-3 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300">
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span className="truncate">{statusMessage}</span>
                </div>
              )}

              {error && (
                <div className="flex items-center justify-between gap-2 text-xs px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300">
                  <div className="flex items-center gap-2 min-w-0">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span className="truncate">{error}</span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={retryCurrentTrack}
                      className="px-2 py-1 rounded-lg bg-rose-600 text-white hover:bg-rose-700 inline-flex items-center gap-1"
                    >
                      <RefreshCw className="w-3 h-3" />
                      {isUr ? 'دوبارہ کوشش' : 'Retry'}
                    </button>
                    <button
                      type="button"
                      onClick={clearError}
                      className="p-1 rounded-lg hover:bg-rose-100 dark:hover:bg-rose-900/50"
                      aria-label="Dismiss error"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {/* Seek Bar */}
              <div className="space-y-1">
                <input
                  type="range"
                  min={0}
                  max={maxSeek}
                  step={0.5}
                  value={Math.min(currentTimeSec, maxSeek)}
                  onChange={(e) => seekTo(Number(e.target.value))}
                  disabled={!currentTrack}
                  className="w-full accent-emerald-600 cursor-pointer disabled:opacity-40"
                  aria-label="Seek playback position"
                />
                <div className="flex items-center justify-between text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  <span>{formatMusicDuration(currentTimeSec)}</span>
                  <span>{durationSec > 0 ? formatMusicDuration(durationSec) : '--:--'}</span>
                </div>
              </div>

              {/* Transport Controls */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-1.5 mx-auto sm:mx-0">
                  <button
                    type="button"
                    onClick={toggleShuffle}
                    className={`p-2 rounded-xl transition-colors ${
                      shuffle
                        ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                        : 'text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                    title={isUr ? 'شفل' : 'Shuffle'}
                    aria-label="Toggle shuffle"
                  >
                    <Shuffle className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    onClick={playPrevious}
                    disabled={!currentTrack}
                    className="p-2 rounded-xl text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                    aria-label="Previous track"
                  >
                    <SkipBack className="w-5 h-5" />
                  </button>

                  <button
                    type="button"
                    onClick={togglePlayPause}
                    disabled={!currentTrack}
                    className="w-12 h-12 rounded-full bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white flex items-center justify-center shadow-md transition-colors"
                    aria-label={isPlaying ? 'Pause' : 'Play'}
                  >
                    {isBuffering ? (
                      <Loader2 className="w-5 h-5 animate-spin" />
                    ) : isPlaying ? (
                      <Pause className="w-5 h-5" />
                    ) : (
                      <Play className="w-5 h-5 ms-0.5" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={playNext}
                    disabled={!currentTrack}
                    className="p-2 rounded-xl text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                    aria-label="Next track"
                  >
                    <SkipForward className="w-5 h-5" />
                  </button>

                  <button
                    type="button"
                    onClick={cycleRepeatMode}
                    className={`p-2 rounded-xl transition-colors ${
                      repeatMode !== 'off'
                        ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                        : 'text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                    title={`Repeat: ${repeatMode}`}
                    aria-label={`Repeat mode ${repeatMode}`}
                  >
                    {repeatMode === 'one' ? (
                      <Repeat1 className="w-4 h-4" />
                    ) : (
                      <Repeat className="w-4 h-4" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={stop}
                    disabled={!currentTrack}
                    className="p-2 rounded-xl text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                    title={isUr ? 'بند کریں' : 'Stop'}
                    aria-label="Stop playback"
                  >
                    <Square className="w-4 h-4" />
                  </button>
                </div>

                {runtimeMode === 'web-pwa' && (
                  <div className="hidden sm:flex items-center gap-2 min-w-[120px]">
                    <Volume2 className="w-4 h-4 text-slate-500 dark:text-slate-400 shrink-0" />
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={volume}
                      onChange={(e) => setVolume(Number(e.target.value))}
                      className="w-24 accent-emerald-600 cursor-pointer"
                      aria-label="Volume"
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* Search & Direct Audio URL */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Music Search */}
          <form
            onSubmit={handleSearch}
            className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 space-y-3"
          >
            <label className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-2">
              <Search className="w-4 h-4 text-emerald-600" />
              {isUr ? 'مفت گانے اور فنکار تلاش کریں' : 'Search Free Music (Title or Artist)'}
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={isUr ? 'مثال: lofi, ambient, acoustic...' : 'e.g. lofi, acoustic, electronic...'}
                className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
              />
              <button
                type="submit"
                disabled={loading}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-sm font-medium inline-flex items-center gap-1.5 shrink-0"
              >
                {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                {isUr ? 'تلاش' : 'Search'}
              </button>
            </div>
          </form>

          {/* Direct Audio URL */}
          <form
            onSubmit={handlePlayDirectUrl}
            className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-4 space-y-3"
          >
            <label className="text-xs font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-2">
              <Link2 className="w-4 h-4 text-emerald-600" />
              {isUr ? 'براہِ راست HTTPS آڈیو URL چسپاں کریں' : 'Paste Direct HTTPS Audio URL'}
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="url"
                value={directUrl}
                onChange={(e) => {
                  setDirectUrl(e.target.value);
                  setDirectError(null);
                }}
                placeholder="https://example.com/audio.mp3"
                className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
              />
              <input
                type="text"
                value={directTitle}
                onChange={(e) => setDirectTitle(e.target.value)}
                placeholder={isUr ? 'نام (اختیاری)' : 'Title (optional)'}
                className="sm:w-36 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-500"
              />
              <button
                type="submit"
                className="px-4 py-2 rounded-xl bg-slate-900 dark:bg-emerald-600 hover:bg-slate-800 dark:hover:bg-emerald-700 text-white text-sm font-medium shrink-0"
              >
                {isUr ? 'چلائیں' : 'Play'}
              </button>
            </div>
            {directError && (
              <p className="text-xs text-rose-600 dark:text-rose-400 flex items-start gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{directError}</span>
              </p>
            )}
          </form>
        </div>

        {/* Direct URL tracks added in this session */}
        {customTracks.length > 0 && (
          <section className="space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-1">
              {isUr ? 'شامل کردہ براہِ راست آڈیو لنکس' : 'Added Direct Audio Links'}
            </h3>
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] divide-y divide-slate-100 dark:divide-slate-800/80 overflow-hidden">
              {customTracks.map((track) => {
                const isCurrent = currentTrack?.id === track.id;
                return (
                  <div
                    key={track.id}
                    className={`flex items-center gap-3 px-3.5 py-2.5 transition-colors ${
                      isCurrent ? 'bg-emerald-50/70 dark:bg-emerald-950/30' : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => (isCurrent ? togglePlayPause() : playTrack(track, [...customTracks, ...tracks]))}
                      className="flex items-center gap-3 min-w-0 flex-1 text-start"
                    >
                      <div className="w-10 h-10 rounded-lg bg-slate-100 dark:bg-slate-800 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                        {isCurrent && isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ms-0.5" />}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {track.title}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                          {track.artist}
                        </p>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => removeCustomTrack(track.id)}
                      className="p-2 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                      aria-label="Remove direct audio link"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Track Results (Audius Open Music API) */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between px-1">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {activeQuery
                ? isUr
                  ? `تلاش کے نتائج: "${activeQuery}"`
                  : `Search Results: "${activeQuery}"`
                : isUr
                  ? 'ٹرینڈنگ مفت میوزک (Audius)'
                  : 'Trending Free Music (Audius)'}
            </h3>
            <button
              type="button"
              onClick={loadTrending}
              disabled={loading}
              className="text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:underline inline-flex items-center gap-1 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              {isUr ? 'ریفریش' : 'Refresh'}
            </button>
          </div>

          {fetchError && (
            <div className="rounded-2xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/30 p-4 text-sm text-rose-700 dark:text-rose-300 flex items-start gap-2.5">
              <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">{isUr ? 'میوزک لوڈ نہیں ہو سکا' : 'Could not load music'}</p>
                <p className="text-xs mt-0.5 opacity-90">{fetchError}</p>
              </div>
            </div>
          )}

          {loading ? (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-10 flex flex-col items-center gap-2 text-slate-500 dark:text-slate-400">
              <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
              <p className="text-xs">{isUr ? 'Audius سے مفت گانے لوڈ ہو رہے ہیں...' : 'Loading free tracks from Audius...'}</p>
            </div>
          ) : tracks.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-10 text-center space-y-1.5 text-slate-500 dark:text-slate-400">
              <Music className="w-8 h-8 mx-auto opacity-40" />
              <p className="text-sm font-medium">
                {isUr ? 'کوئی گانا نہیں ملا' : 'No matching tracks found'}
              </p>
              <p className="text-xs">
                {isUr
                  ? 'کسی اور نام یا فنکار کے ساتھ تلاش کریں، یا ڈائریکٹ HTTPS آڈیو لنک چسپاں کریں۔'
                  : 'Try a different song or artist query, or paste a direct HTTPS audio URL above.'}
              </p>
            </div>
          ) : (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] divide-y divide-slate-100 dark:divide-slate-800/80 overflow-hidden">
              {tracks.map((track) => {
                const isCurrent = currentTrack?.id === track.id;
                return (
                  <button
                    key={track.id}
                    type="button"
                    onClick={() => (isCurrent ? togglePlayPause() : playTrack(track, tracks))}
                    className={`w-full flex items-center gap-3 px-3.5 py-2.5 text-start transition-colors ${
                      isCurrent
                        ? 'bg-emerald-50/80 dark:bg-emerald-950/35'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <div className="relative w-12 h-12 rounded-xl overflow-hidden shrink-0 bg-emerald-600/10 flex items-center justify-center border border-slate-200 dark:border-slate-700">
                      {track.artworkUrl ? (
                        <img
                          src={track.artworkUrl}
                          alt={track.title}
                          loading="lazy"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <Music className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                      )}
                      <div
                        className={`absolute inset-0 bg-black/40 flex items-center justify-center text-white transition-opacity ${
                          isCurrent ? 'opacity-100' : 'opacity-0 hover:opacity-100'
                        }`}
                      >
                        {isCurrent && isPlaying ? (
                          <Pause className="w-5 h-5" />
                        ) : (
                          <Play className="w-5 h-5 ms-0.5" />
                        )}
                      </div>
                    </div>

                    <div className="min-w-0 flex-1">
                      <p
                        className={`text-sm font-semibold truncate ${
                          isCurrent
                            ? 'text-emerald-700 dark:text-emerald-300'
                            : 'text-slate-900 dark:text-slate-100'
                        }`}
                      >
                        {track.title}
                      </p>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {track.artist}
                        {track.genre ? ` · ${track.genre}` : ''}
                      </p>
                    </div>

                    <span className="text-xs font-mono text-slate-500 dark:text-slate-400 shrink-0 tabular-nums">
                      {formatMusicDuration(track.durationSec)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Source Attribution & Policy Notice */}
        <footer className="text-[11px] text-slate-500 dark:text-slate-400 rounded-xl border border-slate-200/70 dark:border-slate-800 bg-white/70 dark:bg-[#111B21]/60 p-3 leading-relaxed">
          {isUr
            ? 'آفیشل پلیئر پالیسی: YouTube، TikTok اور Facebook ویڈیوز صرف آفیشل ایمبیڈ پلیئر کے ذریعے چلائی جاتی ہیں (آڈیو نکالنے یا ڈاؤن لوڈ کی اجازت نہیں، اور ان کے بیک گراؤنڈ پلے بیک کی ضمانت نہیں)۔ اسکرین لاک بیک گراؤنڈ آڈیو صرف Audius Open Music API کے مفت ٹریکس اور براہِ راست HTTPS آڈیو لنکس کے لیے دستیاب ہے۔'
            : 'Official Player Policy: YouTube, TikTok, and Facebook links use official embed players only (no audio extraction, no downloads, no bypasses, and no guaranteed background playback). Screen-lock background playback is strictly for Audius free music and permitted direct HTTPS audio URLs.'}
        </footer>
      </div>
    </div>
  );
};
