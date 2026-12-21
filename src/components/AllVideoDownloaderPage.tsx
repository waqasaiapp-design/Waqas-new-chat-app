import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ClipboardPaste,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  History,
  Loader2,
  Play,
  Share2,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import { auth } from '../lib/firebase';
import {
  getAndroidMediaBridge,
  saveVideoBlobToNativeAndroidGallery,
} from '../lib/nativeAndroidMediaBridge';
import {
  addDownloadHistoryEntry,
  buildDownloaderFilename,
  clearDownloadHistoryEntries,
  detectDownloaderLink,
  DownloaderInspectResponse,
  DownloaderPlatform,
  DownloadHistoryItem,
  formatDownloaderBytes,
  formatDownloaderDuration,
  isLikelyAndroidDevice,
  isLikelyIosDevice,
  loadDownloadHistory,
  removeDownloadHistoryEntry,
  VideoQualityOption,
} from '../lib/videoDownloaderUtils';
import {
  extractYouTubeVideoId,
  getYouTubeEmbedUrl,
} from '../lib/socialVideoLink';
import { Language } from '../types/chat';

interface AllVideoDownloaderPageProps {
  language: Language;
}

type DownloadPhase = 'idle' | 'inspecting' | 'downloading' | 'saving' | 'saved' | 'error';

const PLATFORM_META: Array<{
  id: DownloaderPlatform;
  label: string;
  noteEn: string;
  noteUr: string;
}> = [
  {
    id: 'youtube',
    label: 'YouTube',
    noteEn: 'Public direct MP4 only · login/DRM blocked',
    noteUr: 'صرف عوامی براہِ راست MP4 · لاگ اِن/DRM محدود',
  },
  {
    id: 'tiktok',
    label: 'TikTok',
    noteEn: 'Public videos & short links',
    noteUr: 'عوامی ویڈیوز اور شارٹ لنکس',
  },
  {
    id: 'facebook',
    label: 'Facebook',
    noteEn: 'Public videos & Reels (HD / SD)',
    noteUr: 'عوامی ویڈیوز اور Reels (HD / SD)',
  },
  {
    id: 'instagram',
    label: 'Instagram',
    noteEn: 'Public posts only · login wall respected',
    noteUr: 'صرف عوامی پوسٹس · لاگ اِن پابندی کا احترام',
  },
];

function triggerBrowserBlobDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function getPlatformAccentClasses(platform: DownloaderPlatform): string {
  switch (platform) {
    case 'youtube':
      return 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300 border-red-200 dark:border-red-900/60';
    case 'tiktok':
      return 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100 border-slate-200 dark:border-slate-700';
    case 'facebook':
      return 'bg-blue-50 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300 border-blue-200 dark:border-blue-900/60';
    case 'instagram':
      return 'bg-pink-50 text-pink-700 dark:bg-pink-950/40 dark:text-pink-300 border-pink-200 dark:border-pink-900/60';
    default:
      return 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 border-emerald-200 dark:border-emerald-900/60';
  }
}

export const AllVideoDownloaderPage: React.FC<AllVideoDownloaderPageProps> = ({ language }) => {
  const isUr = language === 'ur';
  const [urlInput, setUrlInput] = useState('');
  const [phase, setPhase] = useState<DownloadPhase>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const [statusNote, setStatusNote] = useState('');
  const [inspectResult, setInspectResult] = useState<DownloaderInspectResponse | null>(null);
  const [selectedFormatId, setSelectedFormatId] = useState('');
  const [thumbFailed, setThumbFailed] = useState(false);

  // Real streaming progress state
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState<number>(0);
  const [progressPct, setProgressPct] = useState<number | null>(null);
  const [speedBps, setSpeedBps] = useState<number>(0);

  // Local-only download history (never synced to Firebase or chats)
  const [history, setHistory] = useState<DownloadHistoryItem[]>(() => loadDownloadHistory());
  const sessionBlobUrlsRef = useRef<Map<string, { url: string; file: File }>>(new Map());
  const [lastSavedFile, setLastSavedFile] = useState<{
    historyId: string;
    fileName: string;
    locationLabel: string;
    file: File;
    blobUrl: string;
  } | null>(null);
  const [previewItem, setPreviewItem] = useState<{
    title: string;
    fileName: string;
    url: string;
    kind?: 'video' | 'youtube';
  } | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const isIos = useMemo(() => isLikelyIosDevice(), []);
  const isAndroid = useMemo(() => isLikelyAndroidDevice(), []);
  const hasNativeAndroidBridge = useMemo(() => Boolean(getAndroidMediaBridge()), []);

  const detected = useMemo(() => detectDownloaderLink(urlInput), [urlInput]);

  const inspectedYouTubeId = useMemo(() => {
    if (inspectResult?.platform !== 'youtube' || !inspectResult.url) return null;
    return extractYouTubeVideoId(inspectResult.url);
  }, [inspectResult]);

  const localizedRestrictionMsg = useMemo(() => {
    if (!errorMsg) return '';
    if (!isUr) return errorMsg;
    if (inspectResult?.platform === 'youtube') {
      return 'YouTube نے اس ویڈیو پر لاگ اِن / بوٹ تصدیق ("Sign in to confirm you’re not a bot") لگائی ہوئی ہے اور براہِ راست سرور ڈاؤن لوڈ بند ہے۔ WAQAS CHAT سیکیورٹی یا DRM بائی پاس نہیں کرتا۔ آپ نیچے سے یہ ویڈیو آفیشل YouTube پلیئر میں دیکھ سکتے ہیں یا YouTube پر کھول سکتے ہیں۔';
    }
    if (inspectResult?.platform === 'instagram') {
      return 'Instagram زیادہ تر Reels اور پوسٹس کے لیے لاگ اِن مانگتا ہے اور براہِ راست عوامی ویڈیو فائل فراہم نہیں کرتا۔ WAQAS CHAT لاگ اِن پابندیوں کا احترام کرتا ہے۔';
    }
    return errorMsg;
  }, [errorMsg, inspectResult?.platform, isUr]);

  const selectedFormat: VideoQualityOption | null = useMemo(() => {
    if (!inspectResult?.formats?.length) return null;
    return (
      inspectResult.formats.find((f) => f.formatId === selectedFormatId) ||
      inspectResult.formats[0]
    );
  }, [inspectResult, selectedFormatId]);

  useEffect(() => {
    const cache = sessionBlobUrlsRef.current;
    return () => {
      abortRef.current?.abort();
      for (const entry of cache.values()) {
        URL.revokeObjectURL(entry.url);
      }
      cache.clear();
    };
  }, []);

  const getAuthToken = useCallback(async (): Promise<string | null> => {
    const user = auth.currentUser;
    if (!user) return null;
    try {
      return await user.getIdToken();
    } catch {
      return null;
    }
  }, []);

  const handlePaste = useCallback(async () => {
    setErrorMsg('');
    try {
      if (!navigator.clipboard?.readText) {
        setErrorMsg(
          isUr
            ? 'آپ کا براؤزر آٹو پیسٹ سپورٹ نہیں کرتا۔ براہِ کرم لنک خود باکس میں پیسٹ کریں۔'
            : 'Clipboard access is unavailable here. Please paste the link manually into the box.'
        );
        return;
      }
      const clip = await navigator.clipboard.readText();
      if (!clip || !clip.trim()) {
        setErrorMsg(
          isUr
            ? 'کلپ بورڈ خالی ہے۔ پہلے ویڈیو کا لنک کاپی کریں۔'
            : 'Your clipboard is empty. Copy a video link first.'
        );
        return;
      }
      setUrlInput(clip.trim());
      setInspectResult(null);
      setStatusNote('');
      setPhase('idle');
    } catch {
      setErrorMsg(
        isUr
          ? 'کلپ بورڈ کی اجازت نہیں ملی۔ باکس پر دبا کر خود پیسٹ کریں۔'
          : 'Clipboard permission was denied. Long-press or press Ctrl+V to paste.'
      );
    }
  }, [isUr]);

  const handleInspect = useCallback(
    async (overrideUrl?: string): Promise<DownloaderInspectResponse | null> => {
      const targetUrl = (overrideUrl ?? urlInput).trim();
      if (!targetUrl) {
        setErrorMsg(
          isUr
            ? 'پہلے YouTube، TikTok، Facebook، Instagram یا براہِ راست MP4 لنک درج کریں۔'
            : 'Please paste a YouTube, TikTok, Facebook, Instagram, or direct MP4 link.'
        );
        return null;
      }

      const preCheck = detectDownloaderLink(targetUrl);
      if (!preCheck) {
        setErrorMsg(
          isUr
            ? 'یہ لنک پہچانا نہیں جا سکا۔ صرف عوامی YouTube، TikTok، Facebook، Instagram یا MP4/WebM لنک استعمال کریں۔'
            : 'Unsupported link. Paste a public YouTube, TikTok, Facebook, Instagram, or direct MP4/WebM/MOV link.'
        );
        setPhase('error');
        return null;
      }

      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;

      setPhase('inspecting');
      setErrorMsg('');
      setStatusNote('');
      setThumbFailed(false);
      setLastSavedFile(null);

      const token = await getAuthToken();
      if (!token) {
        setPhase('error');
        setErrorMsg(
          isUr
            ? 'ویڈیو چیک کرنے کے لیے پہلے سائن ان کریں۔'
            : 'Please sign in to inspect and download videos.'
        );
        return null;
      }

      try {
        const res = await fetch('/api/downloader/inspect', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ url: preCheck.url }),
          signal: ac.signal,
        });

        const data = (await res.json()) as DownloaderInspectResponse;
        setInspectResult(data);

        if (!res.ok || !data.ok) {
          setPhase('error');
          setErrorMsg(
            data.message ||
              (isUr ? 'ویڈیو کی معلومات حاصل نہیں ہو سکیں۔' : 'Could not fetch video information.')
          );
          return null;
        }

        if (data.formats && data.formats.length > 0) {
          setSelectedFormatId(data.formats[0].formatId);
          setPhase('idle');
          return data;
        }

        setPhase('error');
        setErrorMsg(
          data.limitationReason ||
            data.message ||
            (isUr
              ? 'یہ پلیٹ فارم اس ویڈیو کی براہِ راست ڈاؤن لوڈ فائل فراہم نہیں کرتا۔'
              : 'This platform did not provide a direct downloadable video file for this link.')
        );
        return data;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return null;
        setPhase('error');
        setErrorMsg(
          isUr
            ? 'سرور سے رابطہ نہیں ہو سکا۔ انٹرنیٹ چیک کر کے دوبارہ کوشش کریں۔'
            : 'Network error while checking this link. Please try again.'
        );
        return null;
      }
    },
    [getAuthToken, isUr, urlInput]
  );

  const handleDownloadSelected = useCallback(
    async (explicitInspect?: DownloaderInspectResponse, explicitFormat?: VideoQualityOption) => {
      const info = explicitInspect ?? inspectResult;
      const fmt =
        explicitFormat ??
        (info?.formats?.find((f) => f.formatId === selectedFormatId) || info?.formats?.[0]);

      if (!info || !fmt || !info.url || !info.platform) {
        // One-tap UX: if user pressed Download right after pasting, inspect first!
        const inspected = await handleInspect();
        if (inspected?.ok && inspected.downloadable && inspected.formats.length > 0) {
          setSelectedFormatId(inspected.formats[0].formatId);
        }
        return;
      }

      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;

      setPhase('downloading');
      setErrorMsg('');
      setStatusNote('');
      setDownloadedBytes(0);
      setTotalBytes(fmt.sizeBytes || 0);
      setProgressPct(fmt.sizeBytes ? 0 : null);
      setSpeedBps(0);

      const token = await getAuthToken();
      if (!token) {
        setPhase('error');
        setErrorMsg(
          isUr ? 'ڈاؤن لوڈ کرنے کے لیے پہلے سائن ان کریں۔' : 'Please sign in to download videos.'
        );
        return;
      }

      try {
        const res = await fetch('/api/downloader/download', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ formatId: fmt.formatId }),
          signal: ac.signal,
        });

        if (!res.ok) {
          let serverMsg = isUr
            ? 'ویڈیو ڈاؤن لوڈ نہیں ہو سکی۔'
            : 'Failed to download the video file.';
          try {
            const errJson = (await res.json()) as { message?: string };
            if (errJson?.message) serverMsg = errJson.message;
          } catch {
            // Keep default message
          }
          setPhase('error');
          setErrorMsg(serverMsg);
          return;
        }

        const headerLen = Number(res.headers.get('content-length') || res.headers.get('x-downloader-size') || 0);
        const expectedTotal = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : fmt.sizeBytes || 0;
        if (expectedTotal > 0) setTotalBytes(expectedTotal);

        const mimeType =
          res.headers.get('x-downloader-mime') ||
          res.headers.get('content-type')?.split(';')[0] ||
          fmt.mimeType ||
          'video/mp4';

        const encodedName = res.headers.get('x-downloader-filename');
        const fileName = encodedName
          ? decodeURIComponent(encodedName)
          : buildDownloaderFilename(
              info.platform,
              info.title || 'video',
              fmt.qualityTag,
              mimeType
            );

        if (!res.body) {
          throw new Error('Streaming is not supported in this browser.');
        }

        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;
        const startedAt = Date.now();
        let lastUiUpdate = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          chunks.push(value);
          received += value.byteLength;

          const now = Date.now();
          if (now - lastUiUpdate > 80) {
            lastUiUpdate = now;
            setDownloadedBytes(received);
            const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
            setSpeedBps(received / elapsedSec);
            if (expectedTotal > 0) {
              setProgressPct(Math.min(99, Math.round((received / expectedTotal) * 100)));
            }
          }
        }

        if (received <= 0) {
          throw new Error(
            isUr ? 'خالی فائل موصول ہوئی۔ ویڈیو محفوظ نہیں کی گئی۔' : 'Received an empty file. Nothing was saved.'
          );
        }

        setDownloadedBytes(received);
        setTotalBytes(expectedTotal > received ? expectedTotal : received);
        setProgressPct(100);
        setPhase('saving');

        const blob = new Blob(chunks as BlobPart[], { type: mimeType });
        const file = new File([blob], fileName, { type: mimeType });
        const blobUrl = URL.createObjectURL(blob);

        let savedLocationLabel = '';
        let nativeUri: string | undefined;
        let readyForIosShare = false;

        if (hasNativeAndroidBridge) {
          const nativeRes = await saveVideoBlobToNativeAndroidGallery({
            fileName,
            mimeType,
            blob,
          });
          if (nativeRes) {
            nativeUri = nativeRes.savedUri;
            savedLocationLabel = nativeRes.locationLabel;
          } else {
            triggerBrowserBlobDownload(blob, fileName);
            savedLocationLabel = isUr ? 'ڈیوائس Downloads فولڈر' : 'Device Downloads folder';
          }
        } else if (isIos) {
          const canShareFiles =
            typeof navigator.canShare === 'function' &&
            navigator.canShare({ files: [file] });
          if (canShareFiles) {
            readyForIosShare = true;
            savedLocationLabel = isUr
              ? 'iPhone: Save Video کے لیے Share دبائیں'
              : 'Ready to Save to Photos (or Files)';
          } else {
            triggerBrowserBlobDownload(blob, fileName);
            savedLocationLabel = isUr ? 'iPhone Files (Downloads)' : 'iPhone Files (Downloads)';
          }
        } else {
          triggerBrowserBlobDownload(blob, fileName);
          savedLocationLabel = isAndroid
            ? isUr
              ? 'فون Downloads فولڈر (گیلری میں نظر آئے گی)'
              : 'Phone Downloads folder (indexed by Gallery)'
            : isUr
              ? 'کمپیوٹر Downloads فولڈر'
              : 'Downloads folder';
        }

        const historyId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        sessionBlobUrlsRef.current.set(historyId, { url: blobUrl, file });

        const nextHistory = addDownloadHistoryEntry(history, {
          id: historyId,
          sourceUrl: info.url,
          platform: info.platform,
          platformLabel: info.platformLabel || info.platform,
          title: info.title || fileName,
          thumbnailUrl: info.thumbnailUrl || '',
          fileName,
          qualityLabel: fmt.label,
          mimeType,
          sizeBytes: received,
          savedLocationLabel,
          savedAtMs: Date.now(),
          nativeUri,
        });
        setHistory(nextHistory);
        setLastSavedFile({
          historyId,
          fileName,
          locationLabel: savedLocationLabel,
          file,
          blobUrl,
        });
        setPhase('saved');
        setStatusNote(
          nativeUri
            ? isUr
              ? `ویڈیو محفوظ ہو گئی: ${savedLocationLabel}`
              : `Saved directly to ${savedLocationLabel}.`
            : isIos && readyForIosShare
              ? isUr
                ? 'نیچے "Save to Photos" دبائیں تاکہ ویڈیو iPhone Photos میں محفوظ ہو جائے۔'
                : 'Tap "Save to Photos" below to save this video directly into your iPhone Photos app.'
              : isUr
                ? `ڈاؤن لوڈ شروع ہو گیا: ${fileName} (${savedLocationLabel})`
                : `Download saved: ${fileName} (${savedLocationLabel}).`
        );
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') {
          setPhase('idle');
          setStatusNote(isUr ? 'ڈاؤن لوڈ منسوخ کر دیا گیا۔' : 'Download cancelled.');
          return;
        }
        setPhase('error');
        setErrorMsg(
          err instanceof Error && err.message
            ? err.message
            : isUr
              ? 'ڈاؤن لوڈ کے دوران مسئلہ پیش آیا۔'
              : 'Something went wrong while downloading this video.'
        );
      }
    },
    [
      getAuthToken,
      handleInspect,
      hasNativeAndroidBridge,
      history,
      inspectResult,
      isAndroid,
      isIos,
      isUr,
      selectedFormatId,
    ]
  );

  const handleSaveToIosPhotos = useCallback(async (file: File, fileName: string) => {
    try {
      if (typeof navigator.share === 'function' && navigator.canShare?.({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: fileName,
        });
        setStatusNote(
          isUr
            ? 'شیئر شیٹ کھل گئی — "Save Video" منتخب کریں۔'
            : 'Share sheet opened — choose "Save Video" to store it in Photos.'
        );
        return;
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
    }
    triggerBrowserBlobDownload(file, fileName);
    setStatusNote(
      isUr
        ? `فائل Downloads میں محفوظ کی گئی: ${fileName}`
        : `Saved to Files / Downloads: ${fileName}`
    );
  }, [isUr]);

  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const handleOpenHistoryItem = useCallback(
    (item: DownloadHistoryItem) => {
      const cached = sessionBlobUrlsRef.current.get(item.id);
      if (cached) {
        setPreviewItem({
          title: item.title,
          fileName: item.fileName,
          url: cached.url,
        });
        return;
      }
      setStatusNote(
        isUr
          ? `یہ ویڈیو پہلے ہی "${item.savedLocationLabel}" میں محفوظ ہے۔ گیلری یا Downloads فولڈر سے کھولیں، یا "دوبارہ ڈاؤن لوڈ" کریں۔`
          : `Saved on your device (${item.savedLocationLabel}). Open it from your Gallery/Downloads app, or tap Re-download.`
      );
    },
    [isUr]
  );

  const handleDeleteHistoryItem = useCallback((id: string) => {
    const cached = sessionBlobUrlsRef.current.get(id);
    if (cached) {
      URL.revokeObjectURL(cached.url);
      sessionBlobUrlsRef.current.delete(id);
    }
    setHistory((prev) => removeDownloadHistoryEntry(prev, id));
  }, []);

  const handleClearHistory = useCallback(() => {
    for (const entry of sessionBlobUrlsRef.current.values()) {
      URL.revokeObjectURL(entry.url);
    }
    sessionBlobUrlsRef.current.clear();
    setHistory(clearDownloadHistoryEntries());
  }, []);

  const isBusy = phase === 'inspecting' || phase === 'downloading' || phase === 'saving';

  return (
    <div className="flex-1 h-full overflow-y-auto bg-slate-50/70 dark:bg-[#0B141A] pb-28 md:pb-10">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-5 sm:py-8 space-y-6">
        {/* Header */}
        <header className="space-y-1.5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
              <Download className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="font-display font-bold text-xl sm:text-2xl tracking-tight text-slate-900 dark:text-white truncate">
                {isUr ? 'ALL VIDEO DOWNLOADER' : 'ALL VIDEO DOWNLOADER'}
              </h1>
              <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400">
                {isUr
                  ? 'عوامی ویڈیوز براہِ راست اپنے فون کی گیلری یا Downloads فولڈر میں محفوظ کریں۔'
                  : 'Save public videos directly to your phone Gallery or Downloads folder.'}
              </p>
            </div>
          </div>
        </header>

        {/* Main 2-column responsive layout */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Primary Downloader Column */}
          <div className="lg:col-span-7 space-y-5">
            {/* URL Input Section */}
            <section className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="waqas-downloader-url"
                  className="text-sm font-semibold text-slate-900 dark:text-white"
                >
                  {isUr ? 'ویڈیو لنک درج کریں' : 'Video Link'}
                </label>
                {detected && (
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-medium whitespace-nowrap ${getPlatformAccentClasses(
                      detected.platform
                    )}`}
                  >
                    {detected.platformLabel} · {detected.kindLabel}
                  </span>
                )}
              </div>

              <div className="relative flex items-center">
                <input
                  id="waqas-downloader-url"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={urlInput}
                  onChange={(e) => {
                    setUrlInput(e.target.value);
                    setErrorMsg('');
                    setStatusNote('');
                    if (inspectResult && e.target.value.trim() !== inspectResult.url) {
                      setInspectResult(null);
                      setLastSavedFile(null);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !isBusy) {
                      e.preventDefault();
                      void handleInspect();
                    }
                  }}
                  placeholder={
                    isUr
                      ? 'https://youtube.com/... یا TikTok / Facebook / Instagram لنک پیسٹ کریں'
                      : 'Paste YouTube, TikTok, Facebook, Instagram, or MP4 link...'
                  }
                  className="w-full min-h-[48px] pl-3.5 pr-10 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500/40 focus:border-emerald-500"
                />
                {urlInput && (
                  <button
                    type="button"
                    onClick={() => {
                      setUrlInput('');
                      setInspectResult(null);
                      setErrorMsg('');
                      setStatusNote('');
                      setLastSavedFile(null);
                      setPhase('idle');
                    }}
                    aria-label="Clear link"
                    className="absolute right-2 min-h-[36px] min-w-[36px] rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-200/60 dark:hover:bg-slate-800"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              <div className="flex flex-wrap sm:flex-nowrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handlePaste()}
                  disabled={isBusy}
                  className="min-h-[44px] flex-1 sm:flex-initial px-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#1B2730] text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 text-sm font-medium inline-flex items-center justify-center gap-2 whitespace-nowrap disabled:opacity-50"
                >
                  <ClipboardPaste className="w-4 h-4" />
                  <span>{isUr ? 'پیسٹ لنک' : 'Paste Link'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    if (inspectResult?.downloadable && selectedFormat) {
                      void handleDownloadSelected(inspectResult, selectedFormat);
                    } else {
                      void handleInspect();
                    }
                  }}
                  disabled={isBusy || !urlInput.trim()}
                  className="min-h-[44px] flex-1 px-5 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] text-white text-sm font-semibold inline-flex items-center justify-center gap-2 whitespace-nowrap transition-transform disabled:opacity-50"
                >
                  {phase === 'inspecting' ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>{isUr ? 'چیک ہو رہا ہے...' : 'Checking...'}</span>
                    </>
                  ) : phase === 'downloading' ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>{isUr ? 'ڈاؤن لوڈ جاری ہے...' : 'Downloading...'}</span>
                    </>
                  ) : inspectResult?.downloadable ? (
                    <>
                      <Download className="w-4 h-4" />
                      <span>{isUr ? 'ڈاؤن لوڈ کریں' : 'Download'}</span>
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" />
                      <span>{isUr ? 'چیک اور ڈاؤن لوڈ' : 'Download'}</span>
                    </>
                  )}
                </button>
              </div>

              {/* Save Destination Info */}
              <div className="flex items-start gap-2 text-xs text-slate-500 dark:text-slate-400 pt-1">
                <Smartphone className="w-3.5 h-3.5 mt-0.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span>
                  {hasNativeAndroidBridge
                    ? isUr
                      ? 'Android APK: ویڈیو براہِ راست گیلری (Movies/WAQAS CHAT) میں محفوظ ہو گی۔'
                      : 'Android APK detected: videos save directly into Gallery (Movies/WAQAS CHAT).'
                    : isIos
                      ? isUr
                        ? 'iPhone: ڈاؤن لوڈ کے بعد "Save to Photos" سے Photos ایپ میں محفوظ کریں۔'
                        : 'iPhone: after download, tap "Save to Photos" to store the video in Apple Photos.'
                      : isAndroid
                        ? isUr
                          ? 'Android براؤزر: ویڈیو فون کے Downloads فولڈر میں محفوظ ہو گی اور گیلری میں نظر آئے گی۔'
                          : 'Android browser: videos save to your Downloads folder and appear in your Gallery.'
                        : isUr
                          ? 'ڈیسک ٹاپ: ویڈیو براہِ راست آپ کے Downloads فولڈر میں محفوظ ہو گی۔'
                          : 'Desktop: videos save directly to your browser Downloads folder.'}
                </span>
              </div>
            </section>

            {/* Video Metadata & Quality Picker (Always shown above restriction details) */}
            {inspectResult && inspectResult.ok && (
              <section className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-4">
                <div className="flex items-start gap-3.5">
                  <div className="w-28 sm:w-36 aspect-video rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 shrink-0 flex items-center justify-center">
                    {inspectResult.thumbnailUrl && !thumbFailed ? (
                      <img
                        src={inspectResult.thumbnailUrl}
                        alt={inspectResult.title || 'Video thumbnail'}
                        referrerPolicy="no-referrer"
                        onError={() => setThumbFailed(true)}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <Film className="w-7 h-7 text-slate-400" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                      <span className="font-medium text-slate-700 dark:text-slate-200">
                        {inspectResult.platformLabel}
                      </span>
                      {inspectResult.kindLabel && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{inspectResult.kindLabel}</span>
                        </>
                      )}
                      {inspectResult.durationSec ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">
                            {formatDownloaderDuration(inspectResult.durationSec)}
                          </span>
                        </>
                      ) : null}
                    </div>
                    <h2 className="text-sm sm:text-base font-semibold text-slate-900 dark:text-white line-clamp-2">
                      {inspectResult.title ||
                        (isUr ? 'پبلک ویڈیو پہچانی گئی' : 'Public video detected')}
                    </h2>
                    {inspectResult.author && (
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {inspectResult.author}
                      </p>
                    )}
                  </div>
                </div>

                {inspectResult.formats.length > 0 ? (
                  <div className="space-y-3 pt-2 border-t border-slate-100 dark:border-slate-800">
                    <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                      {isUr ? 'دستیاب ویڈیو کوالٹی منتخب کریں' : 'Available quality'}
                    </p>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {inspectResult.formats.map((fmt) => {
                        const active = selectedFormat?.formatId === fmt.formatId;
                        return (
                          <button
                            key={fmt.formatId}
                            type="button"
                            onClick={() => setSelectedFormatId(fmt.formatId)}
                            disabled={isBusy}
                            className={`min-h-[48px] px-3 py-2 rounded-xl border text-left transition-colors ${
                              active
                                ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
                                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                            }`}
                          >
                            <div className="text-xs font-semibold truncate">{fmt.label}</div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                              {fmt.sizeBytes
                                ? formatDownloaderBytes(fmt.sizeBytes)
                                : fmt.container}
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        void handleDownloadSelected(inspectResult, selectedFormat || undefined)
                      }
                      disabled={isBusy || !selectedFormat}
                      className="w-full min-h-[48px] px-5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-50"
                    >
                      <Download className="w-4 h-4" />
                      <span>
                        {isUr
                          ? `ویڈیو ڈاؤن لوڈ کریں (${selectedFormat?.label || 'MP4'})`
                          : `Download Video (${selectedFormat?.label || 'MP4'})`}
                      </span>
                    </button>
                  </div>
                ) : errorMsg ? (
                  <div
                    role="alert"
                    className="rounded-xl border border-amber-200 dark:border-amber-900/70 bg-amber-50/90 dark:bg-amber-950/30 p-3.5 space-y-3"
                  >
                    <div className="flex items-start gap-2.5">
                      <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                      <div className="min-w-0 space-y-1 text-amber-900 dark:text-amber-100">
                        <p className="text-xs sm:text-sm font-semibold">
                          {inspectResult.platformLabel
                            ? isUr
                              ? `${inspectResult.platformLabel} ڈاؤن لوڈ پابندی`
                              : `${inspectResult.platformLabel} download restriction`
                            : isUr
                              ? 'ڈاؤن لوڈ ممکن نہیں'
                              : 'Unable to download'}
                        </p>
                        <p className="text-xs text-amber-800 dark:text-amber-200/90 leading-relaxed">
                          {localizedRestrictionMsg}
                        </p>
                      </div>
                    </div>
                    {inspectedYouTubeId && (
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            setPreviewItem({
                              title: inspectResult.title || 'YouTube Video',
                              fileName: 'youtube-preview',
                              url: getYouTubeEmbedUrl(inspectedYouTubeId),
                              kind: 'youtube',
                            })
                          }
                          className="min-h-[40px] px-3.5 rounded-xl bg-white dark:bg-[#111B21] border border-amber-300 dark:border-amber-800 text-slate-900 dark:text-white text-xs font-semibold inline-flex items-center gap-1.5"
                        >
                          <Play className="w-3.5 h-3.5 text-red-600" />
                          <span>{isUr ? 'یہیں چلائیں (YouTube)' : 'Preview on YouTube Player'}</span>
                        </button>
                        <a
                          href={`https://www.youtube.com/watch?v=${inspectedYouTubeId}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="min-h-[40px] px-3.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>{isUr ? 'YouTube پر کھولیں' : 'Open on YouTube'}</span>
                        </a>
                      </div>
                    )}
                  </div>
                ) : null}
              </section>
            )}

            {/* Standalone Error Notice (when no video card metadata exists) */}
            {errorMsg && !(inspectResult && inspectResult.ok) && (
              <div
                role="alert"
                className="rounded-2xl border border-amber-200 dark:border-amber-900/70 bg-amber-50/90 dark:bg-amber-950/30 p-4 flex items-start gap-3"
              >
                <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="min-w-0 space-y-1 text-sm text-amber-900 dark:text-amber-100">
                  <p className="font-semibold">
                    {isUr ? 'ڈاؤن لوڈ ممکن نہیں' : 'Unable to download'}
                  </p>
                  <p className="text-xs sm:text-sm text-amber-800 dark:text-amber-200/90 leading-relaxed">
                    {localizedRestrictionMsg}
                  </p>
                </div>
              </div>
            )}

            {/* Live Progress Bar */}
            {(phase === 'downloading' || phase === 'saving') && (
              <section className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-3">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />
                    {phase === 'saving'
                      ? isUr
                        ? 'فون میں محفوظ کی جا رہی ہے...'
                        : 'Saving file to device...'
                      : isUr
                        ? 'ویڈیو ڈاؤن لوڈ ہو رہی ہے...'
                        : 'Downloading video file...'}
                  </span>
                  <span className="text-xs font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">
                    {progressPct !== null ? `${progressPct}%` : '...'}
                  </span>
                </div>

                <div className="w-full h-2.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className={`h-full rounded-full bg-emerald-600 transition-all duration-150 ${
                      progressPct === null ? 'w-1/3 animate-pulse' : ''
                    }`}
                    style={progressPct !== null ? { width: `${progressPct}%` } : undefined}
                  />
                </div>

                <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                  <span>
                    {formatDownloaderBytes(downloadedBytes)}
                    {totalBytes > 0 ? ` / ${formatDownloaderBytes(totalBytes)}` : ''}
                    {speedBps > 0 ? ` · ${formatDownloaderBytes(speedBps)}/s` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={handleCancel}
                    className="text-red-600 dark:text-red-400 font-medium hover:underline min-h-[32px] px-2"
                  >
                    {isUr ? 'منسوخ کریں' : 'Cancel'}
                  </button>
                </div>
              </section>
            )}

            {/* Real Saved Confirmation */}
            {phase === 'saved' && lastSavedFile && (
              <section className="rounded-2xl border border-emerald-200 dark:border-emerald-900/70 bg-emerald-50/80 dark:bg-emerald-950/30 p-4 space-y-3">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-sm font-semibold text-emerald-900 dark:text-emerald-100">
                      {lastSavedFile.fileName}
                    </p>
                    <p className="text-xs text-emerald-800 dark:text-emerald-200/90">
                      {statusNote || lastSavedFile.locationLabel}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      setPreviewItem({
                        title: lastSavedFile.fileName,
                        fileName: lastSavedFile.fileName,
                        url: lastSavedFile.blobUrl,
                      })
                    }
                    className="min-h-[40px] px-3.5 rounded-xl bg-white dark:bg-[#111B21] border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>{isUr ? 'ویڈیو دیکھیں' : 'Play Video'}</span>
                  </button>
                  {isIos && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleSaveToIosPhotos(lastSavedFile.file, lastSavedFile.fileName)
                      }
                      className="min-h-[40px] px-3.5 rounded-xl bg-emerald-600 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      <Share2 className="w-3.5 h-3.5" />
                      <span>{isUr ? 'Photos میں محفوظ کریں' : 'Save to Photos'}</span>
                    </button>
                  )}
                </div>
              </section>
            )}

            {/* Quiet status note for non-error messages */}
            {statusNote && phase !== 'saved' && phase !== 'error' && (
              <p className="text-xs text-slate-600 dark:text-slate-300 px-1">{statusNote}</p>
            )}
          </div>

          {/* Right Column: Supported Platforms & Download History */}
          <div className="lg:col-span-5 space-y-5">
            {/* Supported Platforms */}
            <section className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-3">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                {isUr ? 'سپورٹ شدہ پلیٹ فارمز' : 'Supported Platforms'}
              </h2>
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {PLATFORM_META.map((p) => (
                  <div key={p.id} className="py-2.5 first:pt-0 last:pb-0 flex flex-col gap-0.5">
                    <span className="text-sm font-medium text-slate-900 dark:text-white">
                      {p.label}
                    </span>
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      {isUr ? p.noteUr : p.noteEn}
                    </span>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 pt-2 border-t border-slate-100 dark:border-slate-800 leading-relaxed">
                {isUr
                  ? 'ڈاؤن لوڈ کی گئی ویڈیوز WAQAS CHAT چیٹ اسٹوریج یا Firebase میں کبھی محفوظ نہیں ہوتیں۔ یہ صرف آپ کی ڈیوائس پر محفوظ رہتی ہیں۔'
                  : 'Downloaded videos are never stored inside WAQAS CHAT chats or uploaded to Firebase. Files remain strictly on your device.'}
              </p>
            </section>

            {/* Download History (Local Only) */}
            <section className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-4 sm:p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                  <History className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>{isUr ? 'ڈاؤن لوڈ ہسٹری' : 'Download History'}</span>
                  <span className="text-xs font-normal text-slate-400 tabular-nums">
                    ({history.length})
                  </span>
                </h2>
                {history.length > 0 && (
                  <button
                    type="button"
                    onClick={handleClearHistory}
                    className="text-xs text-slate-500 hover:text-red-600 dark:hover:text-red-400 font-medium min-h-[32px] px-2"
                  >
                    {isUr ? 'صاف کریں' : 'Clear all'}
                  </button>
                )}
              </div>

              {history.length === 0 ? (
                <div className="py-8 text-center space-y-1.5">
                  <FolderOpen className="w-7 h-7 mx-auto text-slate-300 dark:text-slate-600" />
                  <p className="text-xs font-medium text-slate-600 dark:text-slate-400">
                    {isUr ? 'ابھی کوئی ڈاؤن لوڈ ہسٹری نہیں ہے۔' : 'No downloads yet.'}
                  </p>
                  <p className="text-[11px] text-slate-400 dark:text-slate-500">
                    {isUr
                      ? 'آپ کی کامیاب ڈاؤن لوڈز یہاں محفوظ ہوں گی۔'
                      : 'Saved videos will appear here on this device.'}
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-[420px] overflow-y-auto">
                  {history.map((item) => (
                    <div key={item.id} className="py-3 first:pt-0 last:pb-0 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <p className="text-xs sm:text-sm font-medium text-slate-900 dark:text-white truncate">
                            {item.title}
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                            {item.platformLabel} · {item.qualityLabel} ·{' '}
                            {formatDownloaderBytes(item.sizeBytes)}
                          </p>
                          <p className="text-[11px] text-slate-400 dark:text-slate-500 truncate">
                            {item.savedLocationLabel} ·{' '}
                            {new Date(item.savedAtMs).toLocaleDateString()}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleOpenHistoryItem(item)}
                          className="min-h-[36px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5"
                        >
                          <Play className="w-3.5 h-3.5" />
                          <span>{isUr ? 'کھولیں' : 'Open'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setUrlInput(item.sourceUrl);
                            void handleInspect(item.sourceUrl);
                          }}
                          className="min-h-[36px] px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center gap-1.5"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>{isUr ? 'دوبارہ' : 'Re-download'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteHistoryItem(item.id)}
                          aria-label="Delete history record"
                          className="min-h-[36px] min-w-[36px] rounded-lg text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 flex items-center justify-center ml-auto"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>

      {/* Session Video Preview Modal */}
      {previewItem && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setPreviewItem(null)}
        >
          <div
            className="w-full max-w-2xl rounded-2xl bg-[#111B21] overflow-hidden border border-slate-700"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800">
              <p className="text-sm font-semibold text-white truncate pr-4">
                {previewItem.title}
              </p>
              <button
                type="button"
                onClick={() => setPreviewItem(null)}
                aria-label="Close preview"
                className="min-h-[36px] min-w-[36px] rounded-lg text-slate-300 hover:bg-slate-800 flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {previewItem.kind === 'youtube' ? (
              <div className="w-full aspect-video bg-black">
                <iframe
                  src={previewItem.url}
                  title={previewItem.title}
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  allowFullScreen
                  referrerPolicy="strict-origin-when-cross-origin"
                  className="w-full h-full border-0"
                />
              </div>
            ) : (
              <video
                src={previewItem.url}
                controls
                autoPlay
                playsInline
                className="w-full max-h-[70vh] bg-black"
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
};
