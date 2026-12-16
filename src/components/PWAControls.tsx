import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Download,
  RefreshCw,
  Smartphone,
  WifiOff,
  X,
} from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';
import {
  getSyncStatusSnapshot,
  subscribeSyncStatus,
  SyncStatusSnapshot,
} from '../lib/offlineStore';

interface PWAInstallButtonProps {
  compact?: boolean;
  className?: string;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({
  compact = false,
  className = '',
}) => {
  const { isInstallable, isInstalled, isIOS, isAndroid, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={install}
        className={`inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold shadow-sm transition ${
          compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3.5 py-2 text-xs'
        } ${className}`}
        title="Install WAQAS CHAT App"
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span>{compact ? 'Install App' : 'Install WAQAS CHAT'}</span>
      </button>
    );
  }

  if (isIOS || isAndroid) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowGuide(true)}
          className={`inline-flex items-center gap-1.5 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 font-medium transition ${
            compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3.5 py-2 text-xs'
          } ${className}`}
        >
          <Smartphone className="w-3.5 h-3.5 shrink-0" />
          <span>{compact ? 'Install' : 'Install App'}</span>
        </button>

        {showGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
            <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 shadow-2xl space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Install WAQAS CHAT
                </h3>
                <button
                  type="button"
                  onClick={() => setShowGuide(false)}
                  className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              {isIOS ? (
                <ol className="text-xs text-slate-600 dark:text-slate-300 space-y-1.5 list-decimal pl-4">
                  <li>Open WAQAS CHAT in Safari over HTTPS.</li>
                  <li>Tap the <strong>Share</strong> button in Safari&apos;s toolbar.</li>
                  <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
                </ol>
              ) : (
                <ol className="text-xs text-slate-600 dark:text-slate-300 space-y-1.5 list-decimal pl-4">
                  <li>Open WAQAS CHAT in Google Chrome (not an in-app browser).</li>
                  <li>Tap Chrome&apos;s <strong>⋮</strong> menu in the top-right corner.</li>
                  <li>Tap <strong>Add to home screen</strong> → <strong>Install</strong>.</li>
                </ol>
              )}
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-700 py-2 text-xs font-semibold text-white"
              >
                Got it
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};

export function useSyncStatus(): SyncStatusSnapshot {
  const [status, setStatus] = useState<SyncStatusSnapshot>(() => getSyncStatusSnapshot());

  useEffect(() => {
    setStatus(getSyncStatusSnapshot());
    return subscribeSyncStatus(() => {
      setStatus(getSyncStatusSnapshot());
    });
  }, []);

  return status;
}

interface OfflineIndicatorProps {
  onRetrySync?: () => void;
}

export const OfflineIndicator: React.FC<OfflineIndicatorProps> = ({ onRetrySync }) => {
  const sync = useSyncStatus();
  const [dismissedError, setDismissedError] = useState(false);

  useEffect(() => {
    setDismissedError(false);
  }, [sync.mode, sync.lastError]);

  if (!sync.isOnline || sync.mode === 'offline') {
    return (
      <div className="fixed bottom-20 md:bottom-4 left-4 z-40 max-w-xs flex items-center gap-2 rounded-xl bg-amber-600 px-3 py-1.5 text-xs font-medium text-white shadow-lg">
        <WifiOff className="w-3.5 h-3.5 shrink-0" />
        <span>
          Offline Mode
          {sync.pendingCount > 0 ? ` · ${sync.pendingCount} queued` : ' · Saved chats available'}
        </span>
      </div>
    );
  }

  if (sync.mode === 'syncing' && sync.pendingCount > 0) {
    return (
      <div className="fixed bottom-20 md:bottom-4 left-4 z-40 flex items-center gap-2 rounded-xl bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white shadow-lg">
        <RefreshCw className="w-3.5 h-3.5 shrink-0 animate-spin" />
        <span>Syncing {sync.pendingCount} queued item(s)...</span>
      </div>
    );
  }

  if (sync.mode === 'sync-error' && !dismissedError) {
    return (
      <div className="fixed bottom-20 md:bottom-4 left-4 z-40 max-w-sm flex items-center gap-2 rounded-xl bg-rose-700 px-3 py-1.5 text-xs font-medium text-white shadow-lg">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate flex-1">
          {sync.lastError || 'Online sync temporarily unavailable.'}
          {sync.pendingCount > 0 ? ` (${sync.pendingCount} queued)` : ''}
        </span>
        {onRetrySync && (
          <button
            type="button"
            onClick={onRetrySync}
            className="px-2 py-0.5 rounded-lg bg-white/20 hover:bg-white/30 text-[11px] font-semibold shrink-0"
          >
            Retry
          </button>
        )}
        <button
          type="button"
          onClick={() => setDismissedError(true)}
          className="p-0.5 hover:bg-white/20 rounded"
          aria-label="Dismiss sync notice"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  return null;
};
