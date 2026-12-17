import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import {
  AlertTriangle,
  Archive,
  ArrowDownLeft,
  ArrowUpDown,
  ArrowUpRight,
  Camera,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Cloud,
  Copy,
  Download,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderOpen,
  Gamepad2,
  HardDrive,
  Headphones,
  History,
  Image as ImageIcon,
  Inbox,
  KeyRound,
  Layers,
  Loader2,
  Package,
  Pause,
  Play,
  QrCode,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Square,
  Trash2,
  Wifi,
  X,
  XCircle,
} from 'lucide-react';
import { t } from '../i18n/translations';
import { Language, UserProfile } from '../types/chat';
import {
  IncomingShareOfferPreview,
  ShareDiscoveredItem,
  SharePlatformCapabilities,
  ShareRootRecord,
  ShareScanProgress,
  ShareSortField,
  ShareSortOrder,
  ShareStorageEstimate,
  ShareSubcategory,
  ShareTopTab,
  ShareTransferHistoryRecord,
  ShareTransferMode,
  ShareTransferSessionState,
} from '../types/waqasShare';
import {
  formatShareBytes,
  formatShareDuration,
  isDownloadShareItem,
  SHARE_PICKER_ACCEPTS,
} from '../lib/waqasShareClassifier';
import {
  clearShareHistory,
  deleteShareRoot,
  getShareAvailableStorage,
  listShareHistory,
  listShareItems,
  listShareRoots,
  resolveShareReadableBlob,
} from '../lib/waqasShareStore';
import {
  detectShareCapabilities,
  grantShareStorageAccess,
  importPickedFilesIntoShare,
  reauthorizeShareRoots,
  scanAllPhoneContentIncremental,
} from '../lib/waqasShareScanner';
import { formatPairingCode, isValidPairingCode } from '../lib/nearbyProtocol';
import { waqasShareEngine } from '../lib/waqasShareTransfer';

interface WaqasSharePanelProps {
  myProfile: UserProfile;
  language: Language;
  onOpenPhotoGallery?: () => void;
  onOpenVideoPlayer?: () => void;
  onOpenAudioPlayer?: () => void;
}

type MultiCategoryKey =
  | 'photos'
  | 'videos'
  | 'audio'
  | 'apps'
  | 'documents'
  | 'apk'
  | 'downloads'
  | 'received';

type PickerKind = 'photos' | 'videos' | 'audio' | 'documents' | 'apk' | 'all';

interface PickerWindow extends Window {
  showOpenFilePicker?: (options?: {
    multiple?: boolean;
    types?: Array<{ description?: string; accept: Record<string, string[]> }>;
    excludeAcceptAllOption?: boolean;
  }) => Promise<FileSystemFileHandle[]>;
}

const SUBCATEGORY_FILTERS: Partial<
  Record<ShareTopTab, Array<{ id: 'all' | ShareSubcategory; labelEn: string; labelUr: string }>>
> = {
  photos: [
    { id: 'all', labelEn: 'All Photos', labelUr: 'تمام تصاویر' },
    { id: 'camera-photos', labelEn: 'Camera', labelUr: 'کیمرہ' },
    { id: 'screenshots', labelEn: 'Screenshots', labelUr: 'اسکرین شاٹس' },
    { id: 'downloads-photos', labelEn: 'Downloads', labelUr: 'ڈاؤن لوڈز' },
    { id: 'whatsapp-images', labelEn: 'WhatsApp Images', labelUr: 'واٹس ایپ تصاویر' },
    { id: 'other-photos', labelEn: 'Other', labelUr: 'دیگر' },
  ],
  videos: [
    { id: 'all', labelEn: 'All Videos', labelUr: 'تمام ویڈیوز' },
    { id: 'camera-videos', labelEn: 'Camera', labelUr: 'کیمرہ' },
    { id: 'downloaded-videos', labelEn: 'Downloads', labelUr: 'ڈاؤن لوڈز' },
    { id: 'whatsapp-videos', labelEn: 'WhatsApp Videos', labelUr: 'واٹس ایپ ویڈیوز' },
    { id: 'screen-recordings', labelEn: 'Screen Recordings', labelUr: 'اسکرین ریکارڈنگز' },
    { id: 'other-videos', labelEn: 'Other', labelUr: 'دیگر' },
  ],
  audio: [
    { id: 'all', labelEn: 'All Audio', labelUr: 'تمام آڈیو' },
    { id: 'music', labelEn: 'Music', labelUr: 'موسیقی' },
    { id: 'voice-recordings', labelEn: 'Voice Recordings', labelUr: 'وائس ریکارڈنگز' },
    { id: 'voice-messages', labelEn: 'Voice Notes', labelUr: 'وائس نوٹس' },
    { id: 'downloads-audio', labelEn: 'Downloads', labelUr: 'ڈاؤن لوڈز' },
    { id: 'other-audio', labelEn: 'Other', labelUr: 'دیگر' },
  ],
  apps: [
    { id: 'all', labelEn: 'All Apps & APKs', labelUr: 'تمام ایپس اور اے پی کے' },
    { id: 'installed-apps', labelEn: 'Installed Apps', labelUr: 'انسٹال ایپس' },
    { id: 'installed-games', labelEn: 'Installed Games', labelUr: 'انسٹال گیمز' },
    { id: 'apk-installers', labelEn: 'APK Installers', labelUr: 'اے پی کے فائلیں' },
    { id: 'downloaded-apks', labelEn: 'Downloaded APKs', labelUr: 'ڈاؤن لوڈ اے پی کے' },
  ],
  documents: [
    { id: 'all', labelEn: 'All Documents & Archives', labelUr: 'تمام دستاویزات' },
    { id: 'pdf', labelEn: 'PDF', labelUr: 'پی ڈی ایف' },
    { id: 'word', labelEn: 'Word', labelUr: 'ورڈ' },
    { id: 'excel', labelEn: 'Excel / CSV', labelUr: 'ایکسل' },
    { id: 'powerpoint', labelEn: 'PowerPoint', labelUr: 'پاورپوائنٹ' },
    { id: 'archives', labelEn: 'ZIP & RAR', labelUr: 'زپ اور آر اے آر' },
    { id: 'text', labelEn: 'Text / Notes', labelUr: 'ٹیکسٹ' },
    { id: 'other-files', labelEn: 'Other Files', labelUr: 'دیگر فائلیں' },
  ],
  apk: [
    { id: 'all', labelEn: 'All APK Files', labelUr: 'تمام اے پی کے' },
    { id: 'apk-installers', labelEn: 'APK Installers', labelUr: 'اے پی کے انسٹالرز' },
    { id: 'downloaded-apks', labelEn: 'Downloaded APKs', labelUr: 'ڈاؤن لوڈ اے پی کے' },
  ],
};

function formatDateShort(ms: number): string {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return '—';
  }
}

function getDocumentTypeLabel(item: ShareDiscoveredItem): string {
  if (item.kind === 'apk') return `${(item.extension || 'APK').toUpperCase()} Installer`;
  if (item.kind === 'archive') return `${(item.extension || 'ZIP').toUpperCase()} Archive`;
  if (item.subcategory === 'pdf') return 'PDF Document';
  if (item.subcategory === 'word') return 'Word Document';
  if (item.subcategory === 'excel') return 'Spreadsheet';
  if (item.subcategory === 'powerpoint') return 'Presentation';
  if (item.subcategory === 'text') return 'Text File';
  return item.extension ? `${item.extension.toUpperCase()} File` : 'File';
}

function itemMatchesCategory(item: ShareDiscoveredItem, cat: MultiCategoryKey): boolean {
  switch (cat) {
    case 'photos':
      return item.kind === 'photo';
    case 'videos':
      return item.kind === 'video';
    case 'audio':
      return item.kind === 'audio';
    case 'apps':
      return item.kind === 'app' || item.kind === 'game' || item.kind === 'apk';
    case 'documents':
      return item.kind === 'document' || item.kind === 'archive' || item.kind === 'other';
    case 'apk':
      return item.kind === 'apk';
    case 'downloads':
      return isDownloadShareItem(item);
    case 'received':
      return item.sourceOrigin === 'waqas-share-received';
  }
}

export const WaqasSharePanel: React.FC<WaqasSharePanelProps> = ({
  myProfile,
  language,
  onOpenPhotoGallery,
  onOpenVideoPlayer,
  onOpenAudioPlayer,
}) => {
  const filePickerRef = useRef<HTMLInputElement | null>(null);
  const folderPickerRef = useRef<HTMLInputElement | null>(null);
  const browserSectionRef = useRef<HTMLDivElement | null>(null);

  const [capabilities, setCapabilities] = useState<SharePlatformCapabilities>(() =>
    detectShareCapabilities()
  );
  const [storageEstimate, setStorageEstimate] = useState<ShareStorageEstimate>({
    availableBytes: null,
    totalBytes: null,
    source: 'unavailable',
  });
  const [items, setItems] = useState<ShareDiscoveredItem[]>([]);
  const [roots, setRoots] = useState<ShareRootRecord[]>([]);
  const [history, setHistory] = useState<ShareTransferHistoryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanProgress, setScanProgress] = useState<ShareScanProgress | null>(null);

  // Navigation & Filters
  const [activeTab, setActiveTab] = useState<ShareTopTab>('all');
  const [subcategory, setSubcategory] = useState<'all' | ShareSubcategory>('all');
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortField, setSortField] = useState<ShareSortField>('date');
  const [sortOrder, setSortOrder] = useState<ShareSortOrder>('desc');

  // Add Files Picker Drawer + Multi-category Bulk Tools
  const [addFilesOpen, setAddFilesOpen] = useState(false);
  const [pickerAccept, setPickerAccept] = useState<string>(SHARE_PICKER_ACCEPTS.all);
  const [pickerDefaultFolder, setPickerDefaultFolder] = useState('Selected Files');
  const [bulkToolsOpen, setBulkToolsOpen] = useState(false);
  const [multiCategoryChecks, setMultiCategoryChecks] = useState<Set<MultiCategoryKey>>(
    () => new Set(['photos', 'videos'])
  );

  // Bulk Selection
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [confirmSendEverythingOpen, setConfirmSendEverythingOpen] = useState(false);

  // Transfer Mode & Active Session
  const [transferMode, setTransferMode] = useState<ShareTransferMode>('offline');
  const [sessionState, setSessionState] = useState<ShareTransferSessionState | null>(null);
  const [sendModalOpen, setSendModalOpen] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);
  const [bannerMsg, setBannerMsg] = useState<{ type: 'info' | 'warn' | 'error'; text: string } | null>(null);

  // Receive Flow Modal
  const [receiveModalOpen, setReceiveModalOpen] = useState(false);
  const [receiveInput, setReceiveInput] = useState('');
  const [receiveBusy, setReceiveBusy] = useState(false);
  const [receiveError, setReceiveError] = useState<string | null>(null);
  const [incomingPreview, setIncomingPreview] = useState<IncomingShareOfferPreview | null>(null);
  const [cameraActive, setCameraActive] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);

  const notify = useCallback((type: 'info' | 'warn' | 'error', text: string) => {
    setBannerMsg({ type, text });
    window.setTimeout(() => setBannerMsg(null), 5000);
  }, []);

  const refreshLibrary = useCallback(async (runIncrementalScan = false) => {
    try {
      setCapabilities(detectShareCapabilities());
      if (runIncrementalScan) {
        await scanAllPhoneContentIncremental({
          myUid: myProfile.uid,
          onProgress: (p) => setScanProgress(p),
        });
        window.setTimeout(() => setScanProgress(null), 1200);
      }
      const [allItems, allRoots, allHistory, freeEst] = await Promise.all([
        listShareItems(),
        listShareRoots(),
        listShareHistory(),
        getShareAvailableStorage(),
      ]);
      setItems(allItems);
      setStorageEstimate(freeEst);
      setRoots(
        allRoots.map((r) => ({
          id: r.id,
          name: r.name,
          grantedAtMs: r.grantedAtMs,
          lastScannedAtMs: r.lastScannedAtMs,
          totalItems: r.totalItems,
          totalBytes: r.totalBytes,
        }))
      );
      setHistory(allHistory);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshLibrary(true);
    const onFocusOrShare = () => {
      refreshLibrary(true).catch(() => {});
    };
    window.addEventListener('focus', onFocusOrShare);
    window.addEventListener('waqas-share-received', onFocusOrShare);
    return () => {
      window.removeEventListener('focus', onFocusOrShare);
      window.removeEventListener('waqas-share-received', onFocusOrShare);
    };
  }, [refreshLibrary]);

  useEffect(() => {
    return waqasShareEngine.subscribe((s) => {
      setSessionState(s);
      if (s && (s.status === 'completed' || s.status === 'cancelled' || s.status === 'failed')) {
        listShareHistory().then(setHistory).catch(() => {});
        listShareItems().then(setItems).catch(() => {});
        getShareAvailableStorage().then(setStorageEstimate).catch(() => {});
      }
    });
  }, []);

  // Render QR whenever active sending session changes qrPayload
  useEffect(() => {
    if (!sessionState?.qrPayload) {
      setQrDataUrl('');
      return;
    }
    QRCode.toDataURL(sessionState.qrPayload, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f172a', light: '#ffffff' },
    })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(''));
  }, [sessionState?.qrPayload]);

  // Camera QR cleanup
  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((tr) => tr.stop());
      streamRef.current = null;
    }
    setCameraActive(false);
  }, []);

  useEffect(() => () => stopCamera(), [stopCamera]);

  const folderGroups = useMemo(() => {
    const map = new Map<
      string,
      { folderName: string; folderPath: string; items: ShareDiscoveredItem[]; totalBytes: number }
    >();
    for (const it of items) {
      const key = it.folderPath || it.folderName || 'Device Storage';
      const cur = map.get(key) || {
        folderName: it.folderName || 'Device Storage',
        folderPath: key,
        items: [],
        totalBytes: 0,
      };
      cur.items.push(it);
      cur.totalBytes += it.sizeBytes || 0;
      map.set(key, cur);
    }
    return Array.from(map.values()).sort((a, b) => b.items.length - a.items.length);
  }, [items]);

  // Real category counts & byte totals for the 10 cards
  const stats = useMemo(() => {
    const buckets = {
      all: { count: 0, bytes: 0 },
      photos: { count: 0, bytes: 0 },
      videos: { count: 0, bytes: 0 },
      audio: { count: 0, bytes: 0 },
      apps: { count: 0, bytes: 0 },
      documents: { count: 0, bytes: 0 },
      apk: { count: 0, bytes: 0 },
      downloads: { count: 0, bytes: 0 },
      received: { count: 0, bytes: 0 },
    };

    for (const it of items) {
      const sz = it.sizeBytes || 0;
      buckets.all.count += 1;
      buckets.all.bytes += sz;

      if (it.kind === 'photo') {
        buckets.photos.count += 1;
        buckets.photos.bytes += sz;
      } else if (it.kind === 'video') {
        buckets.videos.count += 1;
        buckets.videos.bytes += sz;
      } else if (it.kind === 'audio') {
        buckets.audio.count += 1;
        buckets.audio.bytes += sz;
      } else if (it.kind === 'app' || it.kind === 'game' || it.kind === 'apk') {
        buckets.apps.count += 1;
        buckets.apps.bytes += sz;
      } else {
        buckets.documents.count += 1;
        buckets.documents.bytes += sz;
      }

      if (it.kind === 'apk') {
        buckets.apk.count += 1;
        buckets.apk.bytes += sz;
      }
      if (isDownloadShareItem(it)) {
        buckets.downloads.count += 1;
        buckets.downloads.bytes += sz;
      }
      if (it.sourceOrigin === 'waqas-share-received') {
        buckets.received.count += 1;
        buckets.received.bytes += sz;
      }
    }

    return buckets;
  }, [items]);

  const categoryCards: Array<{
    id: ShareTopTab;
    label: string;
    count: number;
    bytes: number;
    icon: React.ReactNode;
    accentClass: string;
  }> = useMemo(
    () => [
      {
        id: 'all',
        label: t(language, 'shareAllFiles'),
        count: stats.all.count,
        bytes: stats.all.bytes,
        icon: <Layers className="w-5 h-5" />,
        accentClass: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600',
      },
      {
        id: 'photos',
        label: t(language, 'sharePhotos'),
        count: stats.photos.count,
        bytes: stats.photos.bytes,
        icon: <ImageIcon className="w-5 h-5" />,
        accentClass: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600',
      },
      {
        id: 'videos',
        label: t(language, 'shareVideos'),
        count: stats.videos.count,
        bytes: stats.videos.bytes,
        icon: <Film className="w-5 h-5" />,
        accentClass: 'bg-teal-50 dark:bg-teal-950/60 text-teal-600',
      },
      {
        id: 'audio',
        label: t(language, 'shareMusic'),
        count: stats.audio.count,
        bytes: stats.audio.bytes,
        icon: <Headphones className="w-5 h-5" />,
        accentClass: 'bg-cyan-50 dark:bg-cyan-950/60 text-cyan-600',
      },
      {
        id: 'apps',
        label: t(language, 'shareAppsGames'),
        count: stats.apps.count,
        bytes: stats.apps.bytes,
        icon: <Gamepad2 className="w-5 h-5" />,
        accentClass: 'bg-amber-50 dark:bg-amber-950/50 text-amber-600',
      },
      {
        id: 'documents',
        label: t(language, 'shareDocuments'),
        count: stats.documents.count,
        bytes: stats.documents.bytes,
        icon: <FileText className="w-5 h-5" />,
        accentClass: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200',
      },
      {
        id: 'apk',
        label: t(language, 'shareApkFiles'),
        count: stats.apk.count,
        bytes: stats.apk.bytes,
        icon: <Package className="w-5 h-5" />,
        accentClass: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700',
      },
      {
        id: 'downloads',
        label: t(language, 'shareDownloads'),
        count: stats.downloads.count,
        bytes: stats.downloads.bytes,
        icon: <Download className="w-5 h-5" />,
        accentClass: 'bg-teal-50 dark:bg-teal-950/60 text-teal-700',
      },
      {
        id: 'folders',
        label: t(language, 'shareFolders'),
        count: folderGroups.length,
        bytes: stats.all.bytes,
        icon: <Folder className="w-5 h-5" />,
        accentClass: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600',
      },
      {
        id: 'received',
        label: t(language, 'shareReceived'),
        count: stats.received.count,
        bytes: stats.received.bytes,
        icon: <Inbox className="w-5 h-5" />,
        accentClass: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600',
      },
    ],
    [language, stats, folderGroups.length]
  );

  const visibleItems = useMemo(() => {
    let list = items;

    if (activeTab === 'photos') list = list.filter((it) => it.kind === 'photo');
    else if (activeTab === 'videos') list = list.filter((it) => it.kind === 'video');
    else if (activeTab === 'audio') list = list.filter((it) => it.kind === 'audio');
    else if (activeTab === 'apps') {
      list = list.filter((it) => it.kind === 'app' || it.kind === 'game' || it.kind === 'apk');
    } else if (activeTab === 'documents') {
      list = list.filter((it) => it.kind === 'document' || it.kind === 'archive' || it.kind === 'other');
    } else if (activeTab === 'apk') {
      list = list.filter((it) => it.kind === 'apk');
    } else if (activeTab === 'downloads') {
      list = list.filter((it) => isDownloadShareItem(it));
    } else if (activeTab === 'received') {
      list = list.filter((it) => it.sourceOrigin === 'waqas-share-received');
    } else if (activeTab === 'folders' && selectedFolder) {
      list = list.filter((it) => (it.folderPath || it.folderName) === selectedFolder);
    }

    if (subcategory !== 'all' && SUBCATEGORY_FILTERS[activeTab]) {
      list = list.filter((it) => it.subcategory === subcategory);
    }

    const q = searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (it) =>
          it.name.toLowerCase().includes(q) ||
          it.fileName.toLowerCase().includes(q) ||
          it.folderName.toLowerCase().includes(q) ||
          (it.artist || '').toLowerCase().includes(q) ||
          (it.packageName || '').toLowerCase().includes(q)
      );
    }

    const dir = sortOrder === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      if (sortField === 'name') return a.name.localeCompare(b.name) * dir;
      if (sortField === 'size') return ((a.sizeBytes || 0) - (b.sizeBytes || 0)) * dir;
      if (sortField === 'type') return a.kind.localeCompare(b.kind) * dir;
      return ((a.modifiedAtMs || a.addedAtMs) - (b.modifiedAtMs || b.addedAtMs)) * dir;
    });
  }, [items, activeTab, selectedFolder, subcategory, searchQuery, sortField, sortOrder]);

  const selectedItemsList = useMemo(() => {
    if (selectedIds.size === 0) return [];
    return items.filter((it) => selectedIds.has(it.id));
  }, [items, selectedIds]);

  const selectedSummary = useMemo(() => {
    let bytes = 0;
    let shareableCount = 0;
    let restrictedCount = 0;
    for (const it of selectedItemsList) {
      if (it.canShareBinary) {
        bytes += it.sizeBytes || 0;
        shareableCount += 1;
      } else {
        restrictedCount += 1;
      }
    }
    return {
      totalSelected: selectedItemsList.length,
      shareableCount,
      restrictedCount,
      bytes,
    };
  }, [selectedItemsList]);

  const everythingSummary = useMemo(() => {
    const shareable = items.filter((it) => it.canShareBinary);
    const bytes = shareable.reduce((acc, it) => acc + (it.sizeBytes || 0), 0);
    return {
      totalCount: items.length,
      shareableCount: shareable.length,
      restrictedCount: items.length - shareable.length,
      bytes,
      shareable,
    };
  }, [items]);

  const toggleItemSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const it of visibleItems) {
        next.add(it.id);
      }
      return next;
    });
    notify('info', `Selected ${visibleItems.length} visible items.`);
  };

  const handleSelectCategoryBulk = (cat: MultiCategoryKey) => {
    const matched = items.filter((it) => itemMatchesCategory(it, cat));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const it of matched) {
        next.add(it.id);
      }
      return next;
    });
    notify('info', `Added ${matched.length} items from ${cat.toUpperCase()} to selection.`);
  };

  const handleSelectMultipleCategories = () => {
    const cats = Array.from(multiCategoryChecks);
    if (cats.length === 0) {
      notify('warn', 'Pick at least one category checkbox first.');
      return;
    }
    const matched = items.filter((it) => cats.some((c) => itemMatchesCategory(it, c)));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const it of matched) {
        next.add(it.id);
      }
      return next;
    });
    notify('info', `Selected ${matched.length} files across ${cats.length} categories.`);
  };

  const handleSelectAllAccessible = () => {
    const shareable = items.filter((it) => it.canShareBinary);
    setSelectedIds(new Set(shareable.map((it) => it.id)));
    notify(
      'info',
      `Selected ${shareable.length} accessible files (${formatShareBytes(
        everythingSummary.bytes
      )}).`
    );
  };

  const handleSelectEntireFolder = (folderItems: ShareDiscoveredItem[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const it of folderItems) {
        next.add(it.id);
      }
      return next;
    });
    notify('info', `Selected ${folderItems.length} items from folder.`);
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
  };

  const handleSelectCategoryCard = (tabId: ShareTopTab) => {
    setActiveTab(tabId);
    setSubcategory('all');
    setSelectedFolder(null);
    window.setTimeout(() => {
      browserSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
  };

  const handleGrantStorage = async () => {
    const res = await grantShareStorageAccess({
      onProgress: (p) => setScanProgress(p),
    });
    window.setTimeout(() => setScanProgress(null), 1200);
    if (res.outcome === 'granted') {
      await refreshLibrary(false);
      notify(
        'info',
        res.summary
          ? `Scanned "${res.folderName}" — ${res.summary.totalItems} total items indexed.`
          : `Opened "${res.folderName}". Files will refresh once folder access completes.`
      );
    } else if (res.outcome === 'unsupported') {
      folderPickerRef.current?.click();
    }
  };

  const triggerSpecificFilePicker = async (kind: PickerKind) => {
    const acceptStr = SHARE_PICKER_ACCEPTS[kind];
    const folderLabelMap: Record<PickerKind, string> = {
      photos: 'Added Photos',
      videos: 'Added Videos',
      audio: 'Added Audio',
      documents: 'Added Documents',
      apk: 'Added APK Files',
      all: 'Added Files',
    };
    const defaultFolder = folderLabelMap[kind];

    const w = window as PickerWindow;
    if (typeof w.showOpenFilePicker === 'function') {
      try {
        const mimeMap: Record<PickerKind, Array<{ description: string; accept: Record<string, string[]> }> | undefined> = {
          photos: [
            {
              description: 'Images',
              accept: { 'image/*': ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.bmp', '.avif'] },
            },
          ],
          videos: [
            {
              description: 'Videos',
              accept: { 'video/*': ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.3gp', '.m4v'] },
            },
          ],
          audio: [
            {
              description: 'Audio & Music',
              accept: { 'audio/*': ['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.flac'] },
            },
          ],
          documents: [
            {
              description: 'Documents & Archives',
              accept: {
                'application/*': ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip', '.rar', '.7z', '.epub'],
                'text/plain': ['.txt', '.csv', '.md', '.json', '.xml'],
              },
            },
          ],
          apk: [
            {
              description: 'Android APK Installers',
              accept: { 'application/vnd.android.package-archive': ['.apk', '.xapk', '.apks', '.apkm'] },
            },
          ],
          all: undefined,
        };

        const handles = await w.showOpenFilePicker({
          multiple: true,
          types: mimeMap[kind],
          excludeAcceptAllOption: false,
        });
        const files = await Promise.all(handles.map((h) => h.getFile()));
        const res = await importPickedFilesIntoShare({
          files,
          handles,
          defaultFolderName: defaultFolder,
          onProgress: (p) => setScanProgress(p),
        });
        window.setTimeout(() => setScanProgress(null), 1200);
        await refreshLibrary(false);
        notify('info', `Added ${res.addedCount} files (${formatShareBytes(res.totalBytes)}).`);
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        // Fallback to hidden <input type="file">
      }
    }

    setPickerAccept(acceptStr);
    setPickerDefaultFolder(defaultFolder);
    window.setTimeout(() => {
      filePickerRef.current?.click();
    }, 20);
  };

  const handlePickedFilesOrFolder = async (
    fileList: FileList | null,
    defaultFolder = 'Selected Files'
  ) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    const res = await importPickedFilesIntoShare({
      files,
      defaultFolderName: defaultFolder,
      onProgress: (p) => setScanProgress(p),
    });
    window.setTimeout(() => setScanProgress(null), 1200);
    await refreshLibrary(false);
    notify(
      'info',
      `Added ${res.addedCount} new files (${formatShareBytes(res.totalBytes)})${
        res.skippedDuplicates > 0 ? ` · ${res.skippedDuplicates} duplicates skipped` : ''
      }.`
    );
  };

  const launchSendWithItems = async (itemsToSend: ShareDiscoveredItem[]) => {
    const shareable = itemsToSend.filter((it) => it.canShareBinary);
    if (shareable.length === 0) {
      notify(
        'warn',
        'No readable files selected. OS-restricted Split APKs or permission-missing entries cannot be sent.'
      );
      return;
    }
    try {
      setSendModalOpen(true);
      await waqasShareEngine.startSendSession({
        items: shareable,
        mode: transferMode,
        senderName: myProfile.fullName || myProfile.username || 'WAQAS User',
      });
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Failed to start WAQAS SHARE send session.');
      setSendModalOpen(false);
    }
  };

  const handleResolveReceiveInput = async (rawValue: string) => {
    setReceiveBusy(true);
    setReceiveError(null);
    setIncomingPreview(null);
    try {
      const modeHint: ShareTransferMode = rawValue.trim().startsWith('WSO1:')
        ? 'online'
        : rawValue.trim().startsWith('WN2:')
          ? 'offline'
          : transferMode;
      const preview = await waqasShareEngine.resolveIncomingOffer(
        rawValue,
        modeHint,
        myProfile.fullName || myProfile.username || 'WAQAS Receiver'
      );
      setIncomingPreview(preview);
    } catch (err) {
      setReceiveError(err instanceof Error ? err.message : 'Could not find active share session.');
    } finally {
      setReceiveBusy(false);
    }
  };

  const startQrCameraScan = async () => {
    setReceiveError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setReceiveError('Camera API unavailable in this browser. Enter the 8-digit pairing code manually.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);
      window.setTimeout(() => {
        const videoEl = videoRef.current;
        if (!videoEl) return;
        videoEl.srcObject = stream;
        videoEl.play().catch(() => {});

        const scanTick = () => {
          const v = videoRef.current;
          const c = canvasRef.current;
          if (!v || !c || !streamRef.current) return;
          if (v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0) {
            c.width = v.videoWidth;
            c.height = v.videoHeight;
            const ctx = c.getContext('2d');
            if (ctx) {
              ctx.drawImage(v, 0, 0, c.width, c.height);
              const imgData = ctx.getImageData(0, 0, c.width, c.height);
              const decoded = jsQR(imgData.data, c.width, c.height);
              if (decoded?.data) {
                stopCamera();
                setReceiveInput(decoded.data);
                handleResolveReceiveInput(decoded.data);
                return;
              }
            }
          }
          rafRef.current = requestAnimationFrame(scanTick);
        };
        rafRef.current = requestAnimationFrame(scanTick);
      }, 80);
    } catch {
      setReceiveError('Camera permission denied or unavailable. Enter the 8-digit pairing code.');
    }
  };

  const handleAcceptReceive = async () => {
    if (!incomingPreview) return;
    setReceiveBusy(true);
    setReceiveError(null);
    try {
      await waqasShareEngine.acceptIncomingOffer(
        incomingPreview,
        myProfile.fullName || myProfile.username || 'WAQAS Receiver'
      );
      setIncomingPreview(null);
    } catch (err) {
      setReceiveError(err instanceof Error ? err.message : 'Could not accept incoming transfer.');
    } finally {
      setReceiveBusy(false);
    }
  };

  const handleRejectReceive = async () => {
    if (!incomingPreview) return;
    await waqasShareEngine.rejectIncomingOffer(
      incomingPreview,
      myProfile.fullName || myProfile.username || 'WAQAS Receiver'
    );
    setIncomingPreview(null);
    setReceiveModalOpen(false);
  };

  const handleDownloadReceivedItem = async (item: ShareDiscoveredItem) => {
    const blob = await resolveShareReadableBlob(item);
    if (!blob) {
      notify('warn', 'File binary unavailable in browser storage.');
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = item.fileName;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const renderItemIconOrThumb = (item: ShareDiscoveredItem) => {
    const durationText = formatShareDuration(item.durationSec);
    if (item.thumbnailDataUrl || item.iconDataUrl) {
      return (
        <div className="relative w-12 h-12 rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 shrink-0">
          <img
            src={item.thumbnailDataUrl || item.iconDataUrl}
            alt={item.name}
            className="w-full h-full object-cover"
            loading="lazy"
          />
          {item.kind === 'video' && durationText && (
            <span className="absolute bottom-0.5 right-0.5 px-1 rounded bg-black/75 text-white text-[9px] font-bold tabular-nums">
              {durationText}
            </span>
          )}
        </div>
      );
    }
    if (item.kind === 'photo') {
      return (
        <div className="w-12 h-12 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 flex items-center justify-center shrink-0">
          <ImageIcon className="w-6 h-6" />
        </div>
      );
    }
    if (item.kind === 'video') {
      return (
        <div className="relative w-12 h-12 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 flex items-center justify-center shrink-0">
          <Film className="w-6 h-6" />
          {durationText && (
            <span className="absolute bottom-0.5 right-0.5 px-1 rounded bg-black/75 text-white text-[9px] font-bold tabular-nums">
              {durationText}
            </span>
          )}
        </div>
      );
    }
    if (item.kind === 'audio') {
      return (
        <div className="w-12 h-12 rounded-xl bg-teal-50 dark:bg-teal-950/60 text-teal-600 flex items-center justify-center shrink-0">
          <Headphones className="w-6 h-6" />
        </div>
      );
    }
    if (item.kind === 'game') {
      return (
        <div className="w-12 h-12 rounded-xl bg-amber-50 dark:bg-amber-950/50 text-amber-600 flex items-center justify-center shrink-0">
          <Gamepad2 className="w-6 h-6" />
        </div>
      );
    }
    if (item.kind === 'app' || item.kind === 'apk') {
      return (
        <div className="w-12 h-12 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 flex items-center justify-center shrink-0">
          <Package className="w-6 h-6" />
        </div>
      );
    }
    if (item.kind === 'archive') {
      return (
        <div className="w-12 h-12 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
          <Archive className="w-6 h-6" />
        </div>
      );
    }
    if (item.subcategory === 'excel') {
      return (
        <div className="w-12 h-12 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 flex items-center justify-center shrink-0">
          <FileSpreadsheet className="w-6 h-6" />
        </div>
      );
    }
    return (
      <div className="w-12 h-12 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
        <FileText className="w-6 h-6" />
      </div>
    );
  };

  const renderItemSubtitle = (item: ShareDiscoveredItem) => {
    const parts: string[] = [];
    if (item.kind === 'app' || item.kind === 'game') {
      parts.push(item.isGame ? 'Game' : 'App');
      if (item.versionName) parts.push(`v${item.versionName}`);
      if (item.packageName) parts.push(item.packageName);
    } else if (item.kind === 'audio') {
      if (item.artist) parts.push(item.artist);
      const dur = formatShareDuration(item.durationSec);
      if (dur) parts.push(dur);
      parts.push(item.folderName);
    } else if (item.kind === 'video') {
      const dur = formatShareDuration(item.durationSec);
      if (dur) parts.push(dur);
      if (item.width && item.height) parts.push(`${item.width}×${item.height}`);
      parts.push(item.folderName);
    } else if (item.kind === 'photo') {
      if (item.width && item.height) parts.push(`${item.width}×${item.height}`);
      parts.push(item.folderName);
      parts.push(formatDateShort(item.modifiedAtMs));
    } else {
      parts.push(getDocumentTypeLabel(item));
      parts.push(item.folderName);
      parts.push(formatDateShort(item.modifiedAtMs));
    }
    return parts.filter(Boolean).join(' · ');
  };

  const overallPercent =
    sessionState && sessionState.totalBytes > 0
      ? Math.min(100, Math.round((sessionState.transferredBytes / sessionState.totalBytes) * 100))
      : sessionState && sessionState.totalFiles > 0
        ? Math.min(100, Math.round((sessionState.completedFiles / sessionState.totalFiles) * 100))
        : 0;

  return (
    <div className="flex-1 h-full flex flex-col bg-slate-50 dark:bg-[#0B141A] text-slate-900 dark:text-slate-100 overflow-hidden">
      {/* Hidden multi-select & folder inputs */}
      <input
        ref={filePickerRef}
        type="file"
        multiple
        accept={pickerAccept}
        className="hidden"
        onChange={(e) => {
          handlePickedFilesOrFolder(e.target.files, pickerDefaultFolder);
          e.target.value = '';
        }}
      />
      <input
        ref={folderPickerRef}
        type="file"
        multiple
        webkitdirectory=""
        className="hidden"
        onChange={(e) => {
          handlePickedFilesOrFolder(e.target.files, 'Device Folder');
          e.target.value = '';
        }}
      />

      {/* Compact Sticky Top Header (<= 60px) */}
      <header className="shrink-0 bg-white dark:bg-[#111B21] border-b border-slate-200 dark:border-slate-800 px-3 sm:px-6 py-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
            <Layers className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base sm:text-lg font-bold tracking-tight text-slate-900 dark:text-white truncate">
              {t(language, 'shareTitle')}
            </h1>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
              {stats.all.count.toLocaleString()} items · {formatShareBytes(stats.all.bytes)}
              {storageEstimate.availableBytes !== null &&
                ` · ${formatShareBytes(storageEstimate.availableBytes)} free`}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-800 p-0.5 border border-slate-200 dark:border-slate-700">
            <button
              type="button"
              onClick={() => setTransferMode('offline')}
              className={`min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 transition ${
                transferMode === 'offline'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-300'
              }`}
            >
              <Wifi className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{t(language, 'shareOfflineMode')}</span>
              <span className="sm:hidden">Wi-Fi</span>
            </button>
            <button
              type="button"
              onClick={() => setTransferMode('online')}
              className={`min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 transition ${
                transferMode === 'online'
                  ? 'bg-emerald-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-300'
              }`}
            >
              <Cloud className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">{t(language, 'shareOnlineMode')}</span>
              <span className="sm:hidden">Cloud</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => handleSelectCategoryCard('history')}
            title={t(language, 'shareHistory')}
            className={`min-h-[36px] px-2.5 rounded-xl border text-xs font-semibold flex items-center gap-1 transition ${
              activeTab === 'history'
                ? 'bg-emerald-600 border-emerald-600 text-white'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span className="hidden md:inline">{t(language, 'shareHistory')}</span>
          </button>

          <button
            type="button"
            onClick={() => refreshLibrary(true)}
            title={t(language, 'refreshLibrary')}
            className="min-h-[36px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 text-xs font-semibold flex items-center gap-1"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanProgress ? 'animate-spin text-emerald-600' : ''}`} />
            <span className="hidden sm:inline">{t(language, 'refreshLibrary')}</span>
          </button>
        </div>
      </header>

      {/* Main Scrollable Workspace */}
      <div className="flex-1 overflow-y-auto px-3 sm:px-6 py-4 space-y-4">
        {/* Scan Progress / Notification Banners */}
        {scanProgress && scanProgress.phase !== 'idle' && (
          <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-3 py-2 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 className="w-4 h-4 text-emerald-600 animate-spin shrink-0" />
              <span className="text-xs font-medium text-emerald-900 dark:text-emerald-200 truncate">
                {scanProgress.message}
              </span>
            </div>
            <span className="text-xs font-bold text-emerald-700 dark:text-emerald-300 tabular-nums shrink-0">
              {scanProgress.scannedCount} files
            </span>
          </div>
        )}

        {bannerMsg && (
          <div
            className={`rounded-xl px-3 py-2 text-xs font-medium flex items-center justify-between gap-2 ${
              bannerMsg.type === 'error'
                ? 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800'
                : bannerMsg.type === 'warn'
                  ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                  : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800'
            }`}
          >
            <span>{bannerMsg.text}</span>
            <button type="button" onClick={() => setBannerMsg(null)}>
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Primary Hero Action Bar + Add Files Toggle */}
        <section className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
          <button
            type="button"
            onClick={() => {
              if (selectedSummary.totalSelected > 0) {
                launchSendWithItems(selectedItemsList);
              } else {
                notify('info', 'Select files/categories below or tap "Send Everything".');
              }
            }}
            className="min-h-[48px] px-3 py-2.5 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm flex items-center justify-center gap-2 shadow-sm transition"
          >
            <ArrowUpRight className="w-4 h-4 shrink-0" />
            <span className="truncate">{t(language, 'shareSendBtn')}</span>
            {selectedSummary.totalSelected > 0 && (
              <span className="px-1.5 py-0.5 text-[11px] rounded-md bg-white/20 tabular-nums">
                {selectedSummary.shareableCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              setReceiveError(null);
              setIncomingPreview(null);
              setReceiveModalOpen(true);
            }}
            className="min-h-[48px] px-3 py-2.5 rounded-2xl bg-white dark:bg-slate-800 hover:bg-emerald-50 dark:hover:bg-slate-700 text-emerald-700 dark:text-emerald-400 border-2 border-emerald-600 font-bold text-sm flex items-center justify-center gap-2 shadow-sm transition"
          >
            <ArrowDownLeft className="w-4 h-4 shrink-0" />
            <span className="truncate">{t(language, 'shareReceiveBtn')}</span>
          </button>

          <button
            type="button"
            onClick={handleGrantStorage}
            className="min-h-[48px] px-3 py-2 rounded-2xl bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 font-semibold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition"
          >
            <FolderOpen className="w-4 h-4 shrink-0" />
            <span className="truncate">
              {capabilities.supportsAutoMediaStore
                ? t(language, 'shareScanAndroidBtn')
                : capabilities.supportsDirectoryPicker
                  ? t(language, 'shareGrantFolderBtn')
                  : t(language, 'sharePickFolderBtn')}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setAddFilesOpen((o) => !o)}
            className={`min-h-[48px] px-3 py-2 rounded-2xl border font-semibold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition ${
              addFilesOpen
                ? 'bg-emerald-600 text-white border-emerald-600'
                : 'bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 border-slate-200 dark:border-slate-700 hover:border-emerald-400'
            }`}
          >
            <FilePlus2 className="w-4 h-4 shrink-0" />
            <span className="truncate">{t(language, 'shareAddFiles')}</span>
            {addFilesOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>

          <button
            type="button"
            disabled={everythingSummary.shareableCount === 0}
            onClick={() => setConfirmSendEverythingOpen(true)}
            className="col-span-2 sm:col-span-1 min-h-[48px] px-3 py-2 rounded-2xl bg-slate-900 dark:bg-slate-700 hover:bg-slate-800 disabled:opacity-40 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-1.5 transition"
          >
            <Send className="w-4 h-4 shrink-0" />
            <span className="truncate">{t(language, 'shareSendEverything')}</span>
          </button>
        </section>

        {/* Dedicated 7-Option Multi-Select File & Folder Add Drawer */}
        {addFilesOpen && (
          <section className="rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-200 dark:border-emerald-800 p-3.5 space-y-2.5 shadow-sm">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-emerald-800 dark:text-emerald-300">
                Add Phone Files or Folders (Multi-Select Supported)
              </span>
              <button
                type="button"
                onClick={() => setAddFilesOpen(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
              <button
                type="button"
                onClick={() => triggerSpecificFilePicker('photos')}
                className="min-h-[44px] px-2.5 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800 text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <ImageIcon className="w-4 h-4 shrink-0" />
                Add Photos
              </button>
              <button
                type="button"
                onClick={() => triggerSpecificFilePicker('videos')}
                className="min-h-[44px] px-2.5 py-2 rounded-xl bg-teal-50 dark:bg-teal-950/50 hover:bg-teal-100 text-teal-800 dark:text-teal-200 border border-teal-200 dark:border-teal-800 text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <Film className="w-4 h-4 shrink-0" />
                Add Videos
              </button>
              <button
                type="button"
                onClick={() => triggerSpecificFilePicker('audio')}
                className="min-h-[44px] px-2.5 py-2 rounded-xl bg-cyan-50 dark:bg-cyan-950/50 hover:bg-cyan-100 text-cyan-800 dark:text-cyan-200 border border-cyan-200 dark:border-cyan-800 text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <Headphones className="w-4 h-4 shrink-0" />
                Add Audio
              </button>
              <button
                type="button"
                onClick={() => triggerSpecificFilePicker('documents')}
                className="min-h-[44px] px-2.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 text-slate-800 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <FileText className="w-4 h-4 shrink-0" />
                Add Documents
              </button>
              <button
                type="button"
                onClick={() => triggerSpecificFilePicker('apk')}
                className="min-h-[44px] px-2.5 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800 text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <Package className="w-4 h-4 shrink-0" />
                Add APK Files
              </button>
              <button
                type="button"
                onClick={() => triggerSpecificFilePicker('all')}
                className="min-h-[44px] px-2.5 py-2 rounded-xl bg-slate-900 dark:bg-slate-700 hover:bg-slate-800 text-white text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <HardDrive className="w-4 h-4 shrink-0" />
                Browse All Files
              </button>
              <button
                type="button"
                onClick={handleGrantStorage}
                className="col-span-2 sm:col-span-1 min-h-[44px] px-2.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <FolderOpen className="w-4 h-4 shrink-0" />
                Select Folder
              </button>
            </div>
          </section>
        )}

        {/* Prominent 10 Category Cards Grid (Zapya-Style Full File Categories) */}
        <section>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2.5">
            {categoryCards.map((card) => {
              const active = activeTab === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => handleSelectCategoryCard(card.id)}
                  className={`text-left rounded-2xl p-3 border transition flex items-center gap-2.5 min-h-[64px] ${
                    active
                      ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-600 ring-1 ring-emerald-500 shadow-sm'
                      : 'bg-white dark:bg-[#111B21] border-slate-200 dark:border-slate-800 hover:border-emerald-300'
                  }`}
                >
                  <div
                    className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${card.accentClass}`}
                  >
                    {card.icon}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-bold text-slate-900 dark:text-white truncate">
                      {card.label}
                    </div>
                    <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums truncate">
                      {card.count.toLocaleString()} · {formatShareBytes(card.bytes)}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Active Transfer Progress Card */}
        {sessionState && (
          <section className="rounded-2xl bg-white dark:bg-[#111B21] border-2 border-emerald-500 p-4 shadow-sm space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                {sessionState.direction === 'send' ? (
                  <ArrowUpRight className="w-5 h-5 text-emerald-600 shrink-0" />
                ) : (
                  <ArrowDownLeft className="w-5 h-5 text-emerald-600 shrink-0" />
                )}
                <div className="min-w-0">
                  <div className="text-sm font-bold truncate">
                    {sessionState.direction === 'send' ? 'Sending to' : 'Receiving from'}{' '}
                    {sessionState.peerName} ·{' '}
                    <span className="text-emerald-600 uppercase text-xs">
                      {sessionState.mode === 'offline' ? 'Offline Wi-Fi' : 'Online Cloud'}
                    </span>
                  </div>
                  <div className="text-xs text-slate-500 tabular-nums">
                    {sessionState.completedFiles}/{sessionState.totalFiles} files ·{' '}
                    {formatShareBytes(sessionState.transferredBytes)} /{' '}
                    {formatShareBytes(sessionState.totalBytes)} ({overallPercent}%)
                    {sessionState.speedBytesPerSec > 0 &&
                      ` · ${formatShareBytes(sessionState.speedBytesPerSec)}/s`}
                    {sessionState.etaSec > 0 && ` · ~${sessionState.etaSec}s left`}
                  </div>
                  {sessionState.errorMessage && (
                    <div className="text-xs text-red-600 font-semibold mt-0.5">
                      {sessionState.errorMessage}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {sessionState.direction === 'send' && sessionState.status === 'waiting-peer' && (
                  <button
                    type="button"
                    onClick={() => setSendModalOpen(true)}
                    className="min-h-[36px] px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold flex items-center gap-1"
                  >
                    <QrCode className="w-3.5 h-3.5" />
                    Show QR & Code
                  </button>
                )}
                {sessionState.status === 'transferring' && (
                  <button
                    type="button"
                    onClick={() => waqasShareEngine.pauseTransfer()}
                    className="min-h-[36px] px-3 py-1.5 rounded-lg bg-amber-100 text-amber-800 text-xs font-bold flex items-center gap-1"
                  >
                    <Pause className="w-3.5 h-3.5" />
                    Pause
                  </button>
                )}
                {sessionState.status === 'paused' && (
                  <button
                    type="button"
                    onClick={() => waqasShareEngine.resumeTransfer()}
                    className="min-h-[36px] px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold flex items-center gap-1"
                  >
                    <Play className="w-3.5 h-3.5" />
                    Resume
                  </button>
                )}
                {(sessionState.status === 'transferring' ||
                  sessionState.status === 'paused' ||
                  sessionState.status === 'waiting-peer' ||
                  sessionState.status === 'awaiting-approval') && (
                  <button
                    type="button"
                    onClick={() => waqasShareEngine.cancelTransfer()}
                    className="min-h-[36px] px-3 py-1.5 rounded-lg bg-red-100 text-red-700 text-xs font-bold flex items-center gap-1"
                  >
                    <X className="w-3.5 h-3.5" />
                    Cancel
                  </button>
                )}
                {sessionState.direction === 'send' && sessionState.failedFiles > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      waqasShareEngine.retryFailedFiles().catch((e) =>
                        notify('error', e instanceof Error ? e.message : 'Retry failed.')
                      )
                    }
                    className="min-h-[36px] px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold flex items-center gap-1"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Retry Failed
                  </button>
                )}
                {(sessionState.status === 'completed' ||
                  sessionState.status === 'cancelled' ||
                  sessionState.status === 'rejected' ||
                  sessionState.status === 'failed') && (
                  <button
                    type="button"
                    onClick={() => waqasShareEngine.clearSession()}
                    className="min-h-[36px] px-2.5 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-semibold"
                  >
                    Dismiss
                  </button>
                )}
              </div>
            </div>

            <div className="w-full h-2.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
              <div
                className="h-full bg-emerald-600 transition-all duration-200"
                style={{ width: `${overallPercent}%` }}
              />
            </div>

            {sessionState.files.length > 0 && (
              <div className="max-h-36 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {sessionState.files.map((f) => {
                  const pct =
                    f.sizeBytes > 0
                      ? Math.min(100, Math.round((f.bytesTransferred / f.sizeBytes) * 100))
                      : f.status === 'completed'
                        ? 100
                        : 0;
                  return (
                    <div key={f.fileIndex} className="py-1.5 flex items-center justify-between gap-2">
                      <span className="truncate font-medium flex-1">{f.fileName}</span>
                      <span className="text-slate-400 tabular-nums">{formatShareBytes(f.sizeBytes)}</span>
                      <span
                        className={`font-bold tabular-nums ${
                          f.status === 'completed' || f.status === 'skipped-duplicate'
                            ? 'text-emerald-600'
                            : f.status === 'failed'
                              ? 'text-red-600'
                              : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {f.status === 'skipped-duplicate'
                          ? 'Duplicate skipped'
                          : f.status === 'completed'
                            ? 'Verified ✓'
                            : f.status === 'failed'
                              ? f.errorReason || 'Failed'
                              : `${pct}%`}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Platform Capabilities & Granted Roots Strip */}
        <section className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0 flex-1">
              <ShieldCheck className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
              <div className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                <span className="font-bold text-slate-900 dark:text-white">
                  {capabilities.platformLabel}:
                </span>{' '}
                {capabilities.limitationNotice}
              </div>
            </div>
            {roots.length > 0 && (
              <button
                type="button"
                onClick={async () => {
                  await reauthorizeShareRoots({ onProgress: setScanProgress });
                  window.setTimeout(() => setScanProgress(null), 1000);
                  await refreshLibrary(false);
                }}
                className="min-h-[34px] px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-xs font-semibold border border-emerald-200 dark:border-emerald-800 shrink-0"
              >
                Re-check Folders ({roots.length})
              </button>
            )}
          </div>

          {roots.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {roots.map((r) => (
                <div
                  key={r.id}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-xs"
                >
                  <Folder className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="font-semibold">{r.name}</span>
                  <span className="text-slate-400 tabular-nums">({r.totalItems})</span>
                  <button
                    type="button"
                    title="Remove indexed folder"
                    onClick={async () => {
                      await deleteShareRoot(r.id);
                      await refreshLibrary(false);
                    }}
                    className="text-slate-400 hover:text-red-600"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Subcategory Filters + Bulk Selection & Search Controls */}
        <div ref={browserSectionRef} className="space-y-2.5">
          {SUBCATEGORY_FILTERS[activeTab] && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {SUBCATEGORY_FILTERS[activeTab]!.map((sub) => (
                <button
                  key={sub.id}
                  type="button"
                  onClick={() => setSubcategory(sub.id)}
                  className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap border transition ${
                    subcategory === sub.id
                      ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-500 text-emerald-700 dark:text-emerald-300'
                      : 'bg-white dark:bg-[#111B21] border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 hover:border-slate-300'
                  }`}
                >
                  {language === 'ur' ? sub.labelUr : sub.labelEn}
                </button>
              ))}
            </div>
          )}

          {activeTab !== 'history' && !(activeTab === 'folders' && !selectedFolder) && (
            <div className="bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 rounded-2xl p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-1 min-w-[180px]">
                  <Search className="w-4 h-4 text-slate-400 shrink-0" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t(language, 'shareSearchPlaceholder')}
                    className="w-full bg-transparent text-sm outline-none placeholder:text-slate-400"
                  />
                  {searchQuery && (
                    <button type="button" onClick={() => setSearchQuery('')} className="text-slate-400">
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <div className="min-h-[36px] flex items-center gap-1 border border-slate-200 dark:border-slate-700 rounded-xl px-2 py-1 text-xs">
                    <ArrowUpDown className="w-3.5 h-3.5 text-slate-400" />
                    <select
                      value={sortField}
                      onChange={(e) => setSortField(e.target.value as ShareSortField)}
                      className="bg-transparent outline-none font-semibold"
                    >
                      <option value="date">Date</option>
                      <option value="name">Name</option>
                      <option value="size">Size</option>
                      <option value="type">Type</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => setSortOrder((o) => (o === 'desc' ? 'asc' : 'desc'))}
                      className="px-1 text-emerald-600 font-bold"
                    >
                      {sortOrder === 'desc' ? '↓' : '↑'}
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleSelectAllVisible}
                    disabled={visibleItems.length === 0}
                    className="min-h-[36px] px-3 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-xs font-bold flex items-center gap-1.5 disabled:opacity-40"
                  >
                    <CheckSquare className="w-3.5 h-3.5" />
                    {t(language, 'shareSelectAllVisible')} ({visibleItems.length})
                  </button>

                  <button
                    type="button"
                    onClick={() => setBulkToolsOpen((o) => !o)}
                    className={`min-h-[36px] px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 transition ${
                      bulkToolsOpen
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    Bulk Select
                  </button>

                  {selectedSummary.totalSelected > 0 && (
                    <button
                      type="button"
                      onClick={handleClearSelection}
                      className="min-h-[36px] px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 text-xs font-semibold text-slate-700 dark:text-slate-300"
                    >
                      {t(language, 'shareClearSelection')} ({selectedSummary.totalSelected})
                    </button>
                  )}
                </div>
              </div>

              {/* Expanded Bulk Category & Multi-Category Selection Controls */}
              {bulkToolsOpen && (
                <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleSelectCategoryBulk('photos')}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:border-emerald-400"
                    >
                      Select All Photos ({stats.photos.count})
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSelectCategoryBulk('videos')}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:border-emerald-400"
                    >
                      Select All Videos ({stats.videos.count})
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSelectCategoryBulk('audio')}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:border-emerald-400"
                    >
                      Select All Audio ({stats.audio.count})
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSelectCategoryBulk('documents')}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:border-emerald-400"
                    >
                      Select All Documents ({stats.documents.count})
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSelectCategoryBulk('apk')}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:border-emerald-400"
                    >
                      Select All APK Files ({stats.apk.count})
                    </button>
                    <button
                      type="button"
                      onClick={handleSelectAllAccessible}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 text-xs font-bold"
                    >
                      Select All Accessible ({everythingSummary.shareableCount})
                    </button>
                  </div>

                  {/* Select Multiple Categories at Once */}
                  <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-bold text-slate-600 dark:text-slate-300">
                        {t(language, 'shareMultiCategorySelect')}:
                      </span>
                      {(
                        [
                          { id: 'photos', label: 'Photos' },
                          { id: 'videos', label: 'Videos' },
                          { id: 'audio', label: 'Audio' },
                          { id: 'documents', label: 'Documents' },
                          { id: 'apk', label: 'APK' },
                          { id: 'downloads', label: 'Downloads' },
                          { id: 'apps', label: 'Apps/Games' },
                          { id: 'received', label: 'Received' },
                        ] as Array<{ id: MultiCategoryKey; label: string }>
                      ).map((cat) => {
                        const checked = multiCategoryChecks.has(cat.id);
                        return (
                          <label
                            key={cat.id}
                            className="inline-flex items-center gap-1.5 text-xs font-semibold cursor-pointer select-none px-2 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                setMultiCategoryChecks((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(cat.id)) next.delete(cat.id);
                                  else next.add(cat.id);
                                  return next;
                                });
                              }}
                              className="accent-emerald-600"
                            />
                            <span>{cat.label}</span>
                          </label>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      onClick={handleSelectMultipleCategories}
                      className="min-h-[36px] px-3 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
                    >
                      Apply Selection
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Received Gallery Shortcuts */}
        {activeTab === 'received' && (
          <div className="rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 p-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-emerald-900 dark:text-emerald-200">
              Received Photos, Videos, and Audio appear directly inside their WAQAS CHAT galleries.
            </span>
            <div className="flex flex-wrap gap-2">
              {onOpenPhotoGallery && (
                <button
                  type="button"
                  onClick={onOpenPhotoGallery}
                  className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-300 text-xs font-bold border border-emerald-200 dark:border-emerald-700"
                >
                  Open Photo Gallery
                </button>
              )}
              {onOpenVideoPlayer && (
                <button
                  type="button"
                  onClick={onOpenVideoPlayer}
                  className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-300 text-xs font-bold border border-emerald-200 dark:border-emerald-700"
                >
                  Open Video Gallery
                </button>
              )}
              {onOpenAudioPlayer && (
                <button
                  type="button"
                  onClick={onOpenAudioPlayer}
                  className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 text-emerald-700 dark:text-emerald-300 text-xs font-bold border border-emerald-200 dark:border-emerald-700"
                >
                  Open Audio Player
                </button>
              )}
            </div>
          </div>
        )}

        {/* CONTENT AREA */}
        {loading ? (
          <div className="py-12 flex flex-col items-center justify-center gap-3 text-slate-500">
            <Loader2 className="w-8 h-8 animate-spin text-emerald-600" />
            <p className="text-sm font-medium">{t(language, 'discoveringMedia')}</p>
          </div>
        ) : activeTab === 'history' ? (
          <div className="space-y-3 pb-20">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-700 dark:text-slate-200 flex items-center gap-2">
                <History className="w-4 h-4 text-emerald-600" />
                {t(language, 'shareHistory')}
              </h2>
              {history.length > 0 && (
                <button
                  type="button"
                  onClick={async () => {
                    await clearShareHistory();
                    setHistory([]);
                  }}
                  className="text-xs font-semibold text-red-600 hover:underline flex items-center gap-1"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear History
                </button>
              )}
            </div>
            {history.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-10 text-center text-sm text-slate-500">
                No WAQAS SHARE transfer history yet.
              </div>
            ) : (
              <div className="space-y-2">
                {history.map((h) => (
                  <div
                    key={h.id}
                    className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-3.5 flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                          h.direction === 'send'
                            ? 'bg-emerald-50 text-emerald-600'
                            : 'bg-teal-50 text-teal-600'
                        }`}
                      >
                        {h.direction === 'send' ? (
                          <ArrowUpRight className="w-5 h-5" />
                        ) : (
                          <ArrowDownLeft className="w-5 h-5" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <div className="text-sm font-bold truncate">
                          {h.direction === 'send' ? 'Sent to' : 'Received from'} {h.peerName}
                        </div>
                        <div className="text-xs text-slate-500 truncate tabular-nums">
                          {h.completedFiles}/{h.totalFiles} files · {formatShareBytes(h.transferredBytes)} ·{' '}
                          {h.mode === 'offline' ? 'Offline Wi-Fi' : 'Online Cloud'} ·{' '}
                          {formatDateShort(h.completedAtMs)}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold capitalize ${
                        h.status === 'completed'
                          ? 'bg-emerald-50 text-emerald-700'
                          : h.status === 'partial'
                            ? 'bg-amber-50 text-amber-700'
                            : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {h.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : activeTab === 'folders' && !selectedFolder ? (
          folderGroups.length === 0 ? (
            <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-10 text-center space-y-3">
              <HardDrive className="w-10 h-10 text-emerald-600 mx-auto" />
              <div className="text-sm font-bold">{t(language, 'shareEmptyTitle')}</div>
              <p className="text-xs text-slate-500 max-w-md mx-auto">{t(language, 'shareEmptyHint')}</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 pb-20">
              {folderGroups.map((fg) => (
                <div
                  key={fg.folderPath}
                  className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-3.5 flex items-center justify-between gap-3 hover:border-emerald-400 transition"
                >
                  <button
                    type="button"
                    onClick={() => setSelectedFolder(fg.folderPath)}
                    className="flex items-center gap-3 min-w-0 flex-1 text-left"
                  >
                    <div className="w-11 h-11 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 flex items-center justify-center shrink-0">
                      <Folder className="w-6 h-6" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-bold truncate">{fg.folderName}</div>
                      <div className="text-xs text-slate-500 truncate">{fg.folderPath}</div>
                      <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums mt-0.5">
                        {fg.items.length} items · {formatShareBytes(fg.totalBytes)}
                      </div>
                    </div>
                  </button>

                  <div className="flex flex-col gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleSelectEntireFolder(fg.items)}
                      className="min-h-[34px] px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 text-xs font-bold border border-emerald-200 dark:border-emerald-800"
                    >
                      Select Folder
                    </button>
                    <button
                      type="button"
                      onClick={() => launchSendWithItems(fg.items)}
                      className="min-h-[34px] px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-xs font-bold"
                    >
                      Send Folder
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : (
          <div className="space-y-3 pb-24">
            {activeTab === 'folders' && selectedFolder && (
              <div className="flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 rounded-xl px-3 py-2">
                <button
                  type="button"
                  onClick={() => setSelectedFolder(null)}
                  className="text-xs font-bold text-emerald-600 hover:underline"
                >
                  ← Back to All Folders
                </button>
                <span className="text-xs font-semibold truncate">{selectedFolder}</span>
                <button
                  type="button"
                  onClick={() => handleSelectEntireFolder(visibleItems)}
                  className="min-h-[34px] px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-xs font-bold"
                >
                  Select Entire Folder ({visibleItems.length})
                </button>
              </div>
            )}

            {visibleItems.length === 0 ? (
              <div className="rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-8 text-center space-y-3">
                <Inbox className="w-10 h-10 text-emerald-600 mx-auto" />
                <div className="text-sm font-bold">{t(language, 'shareEmptyTitle')}</div>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  {activeTab === 'apps' && !capabilities.supportsPackageManager
                    ? 'Installed Android apps and games require the WAQAS CHAT Android APK PackageManager bridge. Standard web browsers cannot read installed apps, though you can add standalone .apk files with "Add APK Files".'
                    : t(language, 'shareEmptyHint')}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={handleGrantStorage}
                    className="min-h-[42px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5"
                  >
                    <FolderOpen className="w-4 h-4" />
                    {capabilities.supportsAutoMediaStore
                      ? t(language, 'shareScanAndroidBtn')
                      : t(language, 'shareGrantFolderBtn')}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      triggerSpecificFilePicker(
                        activeTab === 'photos'
                          ? 'photos'
                          : activeTab === 'videos'
                            ? 'videos'
                            : activeTab === 'audio'
                              ? 'audio'
                              : activeTab === 'apk'
                                ? 'apk'
                                : activeTab === 'documents'
                                  ? 'documents'
                                  : 'all'
                      )
                    }
                    className="min-h-[42px] px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 text-slate-800 dark:text-slate-100 text-xs font-bold inline-flex items-center gap-1.5"
                  >
                    <FilePlus2 className="w-4 h-4" />
                    Add Files
                  </button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2.5">
                {visibleItems.map((item) => {
                  const isSelected = selectedIds.has(item.id);
                  return (
                    <div
                      key={item.id}
                      onClick={() => toggleItemSelect(item.id)}
                      className={`cursor-pointer rounded-2xl p-3 border transition flex items-center gap-3 select-none ${
                        isSelected
                          ? 'bg-emerald-50/80 dark:bg-emerald-950/40 border-emerald-500 shadow-sm'
                          : 'bg-white dark:bg-[#111B21] border-slate-200 dark:border-slate-800 hover:border-emerald-300'
                      }`}
                    >
                      <div className="shrink-0">
                        {isSelected ? (
                          <CheckSquare className="w-5 h-5 text-emerald-600" />
                        ) : (
                          <Square className="w-5 h-5 text-slate-300 dark:text-slate-600" />
                        )}
                      </div>

                      {renderItemIconOrThumb(item)}

                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-bold text-slate-900 dark:text-white truncate">
                          {item.name}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {renderItemSubtitle(item)}
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 text-[11px] font-semibold">
                          <span className="text-emerald-700 dark:text-emerald-400 tabular-nums">
                            {formatShareBytes(item.sizeBytes)}
                          </span>
                          {!item.canShareBinary && (
                            <span
                              title={item.shareRestrictionReason || 'Restricted by OS/Browser'}
                              className="text-amber-600 flex items-center gap-0.5"
                            >
                              <ShieldAlert className="w-3 h-3" />
                              {item.isSplitApk ? 'Split APK' : 'Read Restricted'}
                            </span>
                          )}
                        </div>
                      </div>

                      {item.sourceOrigin === 'waqas-share-received' && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDownloadReceivedItem(item);
                          }}
                          title="Save / Export file"
                          className="p-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-emerald-100 text-emerald-700 shrink-0"
                        >
                          <Download className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Floating Bottom Bulk Action Bar */}
      {selectedSummary.totalSelected > 0 && (
        <div className="shrink-0 bg-emerald-700 text-white px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3 shadow-lg">
          <div className="text-xs sm:text-sm font-semibold tabular-nums">
            <span className="font-extrabold">{selectedSummary.shareableCount} ready</span>
            {' · '}
            {formatShareBytes(selectedSummary.bytes)}
            {selectedSummary.restrictedCount > 0 && (
              <span className="ml-2 text-amber-200 text-xs">
                ({selectedSummary.restrictedCount} OS-restricted/split APKs excluded)
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleClearSelection}
              className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-bold"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => launchSendWithItems(selectedItemsList)}
              className="min-h-[38px] px-4 py-1.5 rounded-xl bg-white text-emerald-800 hover:bg-emerald-50 text-xs sm:text-sm font-extrabold flex items-center gap-1.5 shadow"
            >
              <Send className="w-4 h-4" />
              Send Selected ({selectedSummary.shareableCount})
            </button>
          </div>
        </div>
      )}

      {/* Confirm "Send Everything" Safety Modal */}
      {confirmSendEverythingOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 p-5 space-y-4 shadow-2xl">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-base font-bold">{t(language, 'shareConfirmAllTitle')}</h3>
                <p className="text-xs text-slate-500 mt-1">
                  You are about to queue all readable discovered files without duplicates for transfer via{' '}
                  <span className="font-bold text-emerald-600">
                    {transferMode === 'offline' ? 'Offline Wi-Fi / Hotspot' : 'Authenticated Online Server'}
                  </span>
                  .
                </p>
              </div>
            </div>

            <div className="rounded-xl bg-slate-50 dark:bg-slate-800/70 p-3 text-xs space-y-1.5 tabular-nums">
              <div className="flex justify-between">
                <span className="text-slate-500">Shareable Files Ready:</span>
                <span className="font-bold">{everythingSummary.shareableCount}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500">Total Payload Size:</span>
                <span className="font-bold text-emerald-600">{formatShareBytes(everythingSummary.bytes)}</span>
              </div>
              {everythingSummary.restrictedCount > 0 && (
                <div className="flex justify-between text-amber-600">
                  <span>OS-Restricted / Split APKs Excluded:</span>
                  <span className="font-bold">{everythingSummary.restrictedCount}</span>
                </div>
              )}
              {storageEstimate.availableBytes !== null && (
                <div className="flex justify-between text-slate-500">
                  <span>Device Free Storage:</span>
                  <span className="font-semibold">{formatShareBytes(storageEstimate.availableBytes)}</span>
                </div>
              )}
            </div>

            {!capabilities.supportsAutoMediaStore && (
              <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 p-2.5 text-[11px] text-emerald-900 dark:text-emerald-200 flex items-center justify-between gap-2">
                <span>Need more phone folders included?</span>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmSendEverythingOpen(false);
                    handleGrantStorage();
                  }}
                  className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white font-bold shrink-0"
                >
                  Grant Folder
                </button>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmSendEverythingOpen(false)}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-bold"
              >
                {t(language, 'cancel')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmSendEverythingOpen(false);
                  launchSendWithItems(everythingSummary.shareable);
                }}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
              >
                Confirm & Generate Code
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SEND QR & PAIRING MODAL */}
      {sendModalOpen && sessionState && sessionState.direction === 'send' && (
        <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 p-5 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold">WAQAS SHARE — Send Files</h3>
                <p className="text-xs text-slate-500">
                  {sessionState.mode === 'offline'
                    ? 'Offline Direct Local Wi-Fi / Hotspot'
                    : 'Authenticated Online Server Relay'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSendModalOpen(false)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {qrDataUrl && (
              <div className="flex flex-col items-center gap-2 bg-slate-50 dark:bg-slate-800/60 rounded-2xl p-4">
                <img src={qrDataUrl} alt="WAQAS SHARE QR Code" className="w-48 h-48 rounded-xl bg-white p-2" />
                <div className="text-xs text-slate-500">Receiver scans this QR or enters the code below:</div>
                <div className="flex items-center gap-2">
                  <span className="text-2xl font-extrabold tracking-widest text-emerald-700 dark:text-emerald-400 tabular-nums">
                    {formatPairingCode(sessionState.pairingCode)}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(formatPairingCode(sessionState.pairingCode)).catch(() => {});
                      setCopiedCode(true);
                      window.setTimeout(() => setCopiedCode(false), 1800);
                    }}
                    className="p-2 rounded-lg bg-white dark:bg-slate-700 border border-slate-200 dark:border-slate-600"
                  >
                    {copiedCode ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
                  </button>
                </div>
              </div>
            )}

            <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 p-3 text-xs flex items-center justify-between gap-2">
              <span className="font-semibold text-emerald-900 dark:text-emerald-200">
                Status:{' '}
                {sessionState.status === 'waiting-peer'
                  ? 'Waiting for receiver to scan or enter code...'
                  : sessionState.status === 'awaiting-approval'
                    ? 'Connected — awaiting receiver acceptance...'
                    : sessionState.status === 'transferring'
                      ? `Transferring (${overallPercent}%)...`
                      : sessionState.status}
              </span>
              <span className="font-bold tabular-nums shrink-0">
                {sessionState.totalFiles} files · {formatShareBytes(sessionState.totalBytes)}
              </span>
            </div>

            <div className="flex justify-end gap-2">
              {sessionState.status === 'waiting-peer' && (
                <button
                  type="button"
                  onClick={async () => {
                    await waqasShareEngine.cancelTransfer();
                    setSendModalOpen(false);
                  }}
                  className="min-h-[40px] px-4 py-2 rounded-xl bg-red-100 text-red-700 text-xs font-bold"
                >
                  Cancel Invite
                </button>
              )}
              <button
                type="button"
                onClick={() => setSendModalOpen(false)}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-bold"
              >
                {sessionState.status === 'transferring' ? 'Keep Running in Background' : 'Close'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* RECEIVE QR / CODE / ACCEPT MODAL */}
      {receiveModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 p-5 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold">WAQAS SHARE — Receive Files</h3>
                <p className="text-xs text-slate-500">
                  Scan sender QR or enter their 8-digit code ({transferMode === 'offline' ? 'Offline' : 'Online'})
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  stopCamera();
                  setReceiveModalOpen(false);
                }}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {!incomingPreview ? (
              <div className="space-y-3">
                {cameraActive ? (
                  <div className="relative rounded-2xl overflow-hidden bg-black aspect-video">
                    <video ref={videoRef} className="w-full h-full object-cover" playsInline muted />
                    <canvas ref={canvasRef} className="hidden" />
                    <button
                      type="button"
                      onClick={stopCamera}
                      className="absolute bottom-2 right-2 px-3 py-1 rounded-lg bg-black/70 text-white text-xs font-bold"
                    >
                      Stop Camera
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={startQrCameraScan}
                    className="w-full min-h-[44px] py-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-bold text-sm flex items-center justify-center gap-2"
                  >
                    <Camera className="w-4 h-4" />
                    Scan Sender QR with Camera
                  </button>
                )}

                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-slate-500 flex items-center gap-1.5">
                    <KeyRound className="w-3.5 h-3.5" />
                    Or Enter 6–8 Digit Pairing Code / Token
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={receiveInput}
                      onChange={(e) => setReceiveInput(e.target.value)}
                      placeholder="e.g. 4829 1034"
                      className="flex-1 px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-sm font-mono outline-none focus:border-emerald-500"
                    />
                    <button
                      type="button"
                      disabled={
                        receiveBusy ||
                        (!isValidPairingCode(receiveInput) &&
                          !receiveInput.trim().startsWith('WN2:') &&
                          !receiveInput.trim().startsWith('WSO1:'))
                      }
                      onClick={() => handleResolveReceiveInput(receiveInput)}
                      className="min-h-[42px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-xs font-bold flex items-center gap-1.5"
                    >
                      {receiveBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Connect'}
                    </button>
                  </div>
                </div>

                {receiveError && (
                  <div className="rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 p-3 text-xs text-red-700 dark:text-red-300">
                    {receiveError}
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 p-3.5 space-y-1">
                  <div className="flex items-center gap-2">
                    <Smartphone className="w-4 h-4 text-emerald-600" />
                    <span className="text-sm font-bold">{incomingPreview.senderName}</span>
                    <span className="text-xs text-slate-500">({incomingPreview.senderDevice})</span>
                  </div>
                  <div className="text-xs font-semibold text-emerald-700 dark:text-emerald-300 tabular-nums">
                    Wants to send {incomingPreview.totalFiles} files ({formatShareBytes(incomingPreview.totalBytes)})
                  </div>
                </div>

                <div className="max-h-52 overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-700 divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  {incomingPreview.files.map((f) => (
                    <div key={f.fileIndex} className="px-3 py-2 flex items-center justify-between gap-2">
                      <span className="truncate font-medium">{f.fileName}</span>
                      <span className="text-slate-400 tabular-nums shrink-0">
                        {formatShareBytes(f.sizeBytes)}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={handleRejectReceive}
                    className="min-h-[40px] px-4 py-2 rounded-xl bg-red-100 text-red-700 text-xs font-bold flex items-center gap-1"
                  >
                    <XCircle className="w-4 h-4" />
                    Reject
                  </button>
                  <button
                    type="button"
                    disabled={receiveBusy}
                    onClick={async () => {
                      await handleAcceptReceive();
                      setReceiveModalOpen(false);
                    }}
                    className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    Accept & Save Files
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
