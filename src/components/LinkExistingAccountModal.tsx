import React, { useCallback, useEffect, useRef, useState } from 'react';
import { signInWithCustomToken } from 'firebase/auth';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Copy,
  Loader2,
  QrCode,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  buildDevicePairingQrPayload,
  DEVICE_PAIRING_TTL_SECONDS,
  formatPairingCountdown,
} from '../lib/devicePairingUtils';
import {
  cancelDevicePairingRequest,
  createDevicePairingRequest,
  exchangePairingToken,
  pollPairingStatus,
  QrPairingStatusResponse,
  setLocalDeviceId,
} from '../lib/deviceService';
import { formatAuthErrorMessage, getAuthErrorCode } from '../lib/authResilience';
import { auth, runAuthOperation } from '../lib/firebase';
import { setLastSignedInUidHint } from '../lib/offlineStore';
import { Language } from '../types/chat';
import { QrMatrixSvg } from './QrMatrixSvg';

interface LinkExistingAccountModalProps {
  onClose: () => void;
  onApprovedReauthHint: (emailHint: string) => void;
  language?: Language;
}

type ModalStatus = 'loading' | 'pending' | 'approved' | 'rejected' | 'expired' | 'error';

const ACTIVE_PAIRING_STORAGE_KEY = 'waqas_active_pairing_session_v2';

interface SavedPairingSession {
  pairId: string;
  nonce: string;
  pairingCode: string;
  expiresAtMs: number;
  serverClockOffsetMs: number;
}

function loadSavedPairingSession(): SavedPairingSession | null {
  try {
    const raw = window.localStorage.getItem(ACTIVE_PAIRING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedPairingSession>;
    if (
      typeof parsed?.pairId !== 'string' ||
      typeof parsed?.nonce !== 'string' ||
      typeof parsed?.expiresAtMs !== 'number' ||
      !parsed.pairId ||
      !parsed.nonce
    ) {
      return null;
    }
    return {
      pairId: parsed.pairId,
      nonce: parsed.nonce,
      pairingCode: typeof parsed.pairingCode === 'string' ? parsed.pairingCode : '',
      expiresAtMs: parsed.expiresAtMs,
      serverClockOffsetMs:
        typeof parsed.serverClockOffsetMs === 'number' && Number.isFinite(parsed.serverClockOffsetMs)
          ? parsed.serverClockOffsetMs
          : 0,
    };
  } catch {
    return null;
  }
}

function savePairingSession(session: SavedPairingSession): void {
  try {
    window.localStorage.setItem(ACTIVE_PAIRING_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // ignore storage restriction
  }
}

function clearSavedPairingSession(): void {
  try {
    window.localStorage.removeItem(ACTIVE_PAIRING_STORAGE_KEY);
  } catch {
    // ignore storage restriction
  }
}

export const LinkExistingAccountModal: React.FC<LinkExistingAccountModalProps> = ({
  onClose,
  onApprovedReauthHint,
  language = 'en',
}) => {
  const isUr = language === 'ur';

  const [pairId, setPairId] = useState('');
  const [nonce, setNonce] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [qrPayloadText, setQrPayloadText] = useState('');
  const [expiresAtMs, setExpiresAtMs] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(DEVICE_PAIRING_TTL_SECONDS);
  const [status, setStatus] = useState<ModalStatus>('loading');
  const [approvalInfo, setApprovalInfo] = useState<QrPairingStatusResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedPayload, setCopiedPayload] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [customTokenSignInFailed, setCustomTokenSignInFailed] = useState(false);

  const serverClockOffsetRef = useRef(0);
  const activeSessionRef = useRef<{ pairId: string; nonce: string } | null>(null);
  const mountedRef = useRef(true);
  const regenTimerRef = useRef<number | null>(null);
  const generationCounterRef = useRef(0);
  const pollFailuresRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const expiryCheckInFlightRef = useRef(false);
  const handleApprovedRef = useRef<
    (pId: string, n: string, res: QrPairingStatusResponse) => Promise<void>
  >(async () => {});

  const clearRegenTimer = () => {
    if (regenTimerRef.current !== null) {
      window.clearTimeout(regenTimerRef.current);
      regenTimerRef.current = null;
    }
  };

  const applyPendingSession = useCallback((sess: SavedPairingSession) => {
    const payload = buildDevicePairingQrPayload(sess.pairId, sess.nonce);
    serverClockOffsetRef.current = sess.serverClockOffsetMs;
    const serverNow = Date.now() + sess.serverClockOffsetMs;
    const remaining = Math.max(
      0,
      Math.min(DEVICE_PAIRING_TTL_SECONDS, Math.ceil((sess.expiresAtMs - serverNow) / 1000))
    );
    activeSessionRef.current = { pairId: sess.pairId, nonce: sess.nonce };
    setPairId(sess.pairId);
    setNonce(sess.nonce);
    setPairingCode(sess.pairingCode);
    setQrPayloadText(payload);
    setExpiresAtMs(sess.expiresAtMs);
    setSecondsLeft(remaining);
    setStatus(remaining > 0 ? 'pending' : 'expired');
  }, []);

  const handleApprovedResponse = useCallback(
    async (approvedPairId: string, approvedNonce: string, res: QrPairingStatusResponse) => {
      activeSessionRef.current = null;
      clearSavedPairingSession();
      clearRegenTimer();
      // CRITICAL: Adopt the exact approved deviceId so no duplicate device record is created
      if (res.deviceId) {
        setLocalDeviceId(res.deviceId);
      }
      setApprovalInfo(res);
      if (res.exchangeCode && res.customTokenMode === 'custom_token') {
        try {
          const exchanged = await exchangePairingToken(
            approvedPairId,
            approvedNonce,
            res.exchangeCode
          );
          if (exchanged.deviceId) {
            setLocalDeviceId(exchanged.deviceId);
          }
          const cred = await runAuthOperation(
            () => signInWithCustomToken(auth, exchanged.customToken),
            {
              timeoutMs: 18_000,
              maxRetries: 2,
              retryOnNetworkFailure: true,
              timeoutMessage: isUr
                ? 'خودکار سائن ان میں وقت زیادہ لگ گیا۔ اپنا انٹرنیٹ چیک کریں اور دوبارہ کوشش کریں۔'
                : 'Automatic sign-in timed out. Check your connection and try again.',
            }
          );
          await cred.user.getIdToken(true).catch(() => {});
          setLastSignedInUidHint(cred.user.uid, true);
          if (mountedRef.current) onClose();
          return;
        } catch (err) {
          if (!mountedRef.current) return;
          setCustomTokenSignInFailed(true);
          const errCode = getAuthErrorCode(err);
          const friendly = formatAuthErrorMessage(err, {
            language: isUr ? 'ur' : 'en',
            host: typeof window !== 'undefined' ? window.location.hostname : 'this domain',
            context: 'link',
          });
          const detail =
            errCode && !friendly.includes(errCode) ? `${friendly} [${errCode}]` : friendly;
          setErrorMsg(
            detail
              ? isUr
                ? `خودکار سائن ان ناکام ہوا: ${detail}`
                : `Automatic sign-in failed: ${detail}`
              : isUr
                ? 'خودکار سائن ان ناکام ہوا۔'
                : 'Automatic sign-in failed.'
          );
        }
      } else {
        setCustomTokenSignInFailed(false);
      }
      if (mountedRef.current) {
        setStatus('approved');
      }
    },
    [isUr, onClose]
  );

  handleApprovedRef.current = handleApprovedResponse;

  const generateNewQr = useCallback(
    async (isAutoRegen = false, cancelPrev = true) => {
      clearRegenTimer();
      const myGen = ++generationCounterRef.current;
      const prev = cancelPrev ? activeSessionRef.current : null;

      if (!isAutoRegen) {
        setErrorMsg('');
      }
      setRefreshing(true);
      setStatus('loading');
      setApprovalInfo(null);
      setQrPayloadText('');
      setPairingCode('');
      setCustomTokenSignInFailed(false);
      pollFailuresRef.current = 0;
      expiryCheckInFlightRef.current = false;

      try {
        const req = await createDevicePairingRequest(
          prev ? { pairId: prev.pairId, nonce: prev.nonce } : undefined
        );
        if (!mountedRef.current || myGen !== generationCounterRef.current) {
          // Superseded by a newer refresh — do not leave stale orphaned session
          if (myGen !== generationCounterRef.current) {
            void cancelDevicePairingRequest(req.pairId, req.nonce);
          }
          return;
        }

        const offset = typeof req.serverNowMs === 'number' ? req.serverNowMs - Date.now() : 0;
        const saved: SavedPairingSession = {
          pairId: req.pairId,
          nonce: req.nonce,
          pairingCode: req.pairingCode || '',
          expiresAtMs: req.expiresAtMs,
          serverClockOffsetMs: offset,
        };
        savePairingSession(saved);
        setErrorMsg('');
        applyPendingSession(saved);
      } catch (err) {
        if (!mountedRef.current || myGen !== generationCounterRef.current) return;
        activeSessionRef.current = null;
        clearSavedPairingSession();
        setPairId('');
        setNonce('');
        setExpiresAtMs(0);
        setSecondsLeft(0);
        setStatus('error');
        setErrorMsg(
          err instanceof Error && err.message
            ? err.message
            : isUr
              ? 'نیا QR کوڈ نہیں بن سکا۔ انٹرنیٹ چیک کریں اور دوبارہ کوشش کریں۔'
              : 'Could not generate a new linking QR code. Check your connection and retry.'
        );
      } finally {
        if (mountedRef.current && myGen === generationCounterRef.current) {
          setRefreshing(false);
        }
      }
    },
    [applyPendingSession, isUr]
  );

  const handleExplicitClose = useCallback(() => {
    clearRegenTimer();
    const prev = activeSessionRef.current;
    activeSessionRef.current = null;
    clearSavedPairingSession();
    if (prev) {
      void cancelDevicePairingRequest(prev.pairId, prev.nonce);
    }
    onClose();
  }, [onClose]);

  // On mount: restore unexpired saved pairing session across refreshes/backgrounding instead of invalidating it.
  // On unmount: DO NOT cancel active server session so temporary page reloads or app switches keep the code valid.
  useEffect(() => {
    mountedRef.current = true;
    const saved = loadSavedPairingSession();
    if (saved) {
      const approxServerNow = Date.now() + saved.serverClockOffsetMs;
      if (saved.expiresAtMs - approxServerNow > 5000) {
        applyPendingSession(saved);
        void (async () => {
          pollInFlightRef.current = true;
          try {
            const res = await pollPairingStatus(saved.pairId, saved.nonce);
            if (!mountedRef.current) return;
            if (typeof res.serverNowMs === 'number') {
              const nextOffset = res.serverNowMs - Date.now();
              serverClockOffsetRef.current = nextOffset;
              savePairingSession({ ...saved, serverClockOffsetMs: nextOffset });
            }
            if (res.status === 'approved') {
              await handleApprovedRef.current(saved.pairId, saved.nonce, res);
            } else if (res.status === 'rejected') {
              activeSessionRef.current = null;
              clearSavedPairingSession();
              setQrPayloadText('');
              setStatus('rejected');
            } else if (
              res.status === 'expired' ||
              res.status === 'cancelled' ||
              res.code === 'NOT_FOUND'
            ) {
              activeSessionRef.current = null;
              clearSavedPairingSession();
              void generateNewQr(true, false);
            }
          } catch {
            // Keep the saved QR code displayed; the active poller will retry cleanly when network returns.
          } finally {
            pollInFlightRef.current = false;
          }
        })();
      } else {
        clearSavedPairingSession();
        void generateNewQr(false, false);
      }
    } else {
      void generateNewQr(false, false);
    }

    return () => {
      mountedRef.current = false;
      clearRegenTimer();
      generationCounterRef.current += 1;
    };
  }, [applyPendingSession, generateNewQr]);

  // Server-synced countdown timer: confirms expiry with server before rotating (handles minor clock skew)
  useEffect(() => {
    if (status !== 'pending' || !expiresAtMs || !pairId || !nonce) return;

    const triggerConfirmedExpiry = async () => {
      if (expiryCheckInFlightRef.current) return;
      expiryCheckInFlightRef.current = true;
      try {
        const res = await pollPairingStatus(pairId, nonce);
        if (!mountedRef.current) return;
        if (res.status === 'approved') {
          await handleApprovedRef.current(pairId, nonce, res);
          return;
        }
        if (res.status === 'pending' && typeof res.serverNowMs === 'number') {
          const offset = res.serverNowMs - Date.now();
          serverClockOffsetRef.current = offset;
          if (res.expiresAtMs && res.expiresAtMs - res.serverNowMs > 1000) {
            setExpiresAtMs(res.expiresAtMs);
            savePairingSession({
              pairId,
              nonce,
              pairingCode,
              expiresAtMs: res.expiresAtMs,
              serverClockOffsetMs: offset,
            });
            expiryCheckInFlightRef.current = false;
            return;
          }
        }
      } catch {
        // Network interrupted right at 00:00 — wait briefly before falling back to auto-regenerate
        expiryCheckInFlightRef.current = false;
        return;
      }

      if (!mountedRef.current) return;
      activeSessionRef.current = null;
      clearSavedPairingSession();
      setQrPayloadText('');
      setStatus('expired');
      clearRegenTimer();
      regenTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          void generateNewQr(true, false);
        }
      }, 900);
    };

    const tick = () => {
      const serverNow = Date.now() + serverClockOffsetRef.current;
      const rem = Math.max(0, Math.ceil((expiresAtMs - serverNow) / 1000));
      setSecondsLeft(rem);
      if (rem <= 0) {
        void triggerConfirmedExpiry();
      }
    };

    tick();
    const interval = window.setInterval(tick, 250);
    return () => window.clearInterval(interval);
  }, [status, expiresAtMs, pairId, nonce, pairingCode, generateNewQr]);

  // Poll server for single-use approval + immediate checks on online/focus/visibility resume
  useEffect(() => {
    if (status !== 'pending' || !pairId || !nonce) return;
    let active = true;

    const runPoll = async () => {
      if (!active || !mountedRef.current || pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const res = await pollPairingStatus(pairId, nonce);
        if (!active || !mountedRef.current) return;

        if (pollFailuresRef.current > 0) {
          pollFailuresRef.current = 0;
          setErrorMsg('');
        }

        if (typeof res.serverNowMs === 'number') {
          const offset = res.serverNowMs - Date.now();
          serverClockOffsetRef.current = offset;
          if (expiresAtMs) {
            savePairingSession({
              pairId,
              nonce,
              pairingCode,
              expiresAtMs,
              serverClockOffsetMs: offset,
            });
          }
        }

        if (res.status === 'approved') {
          active = false;
          await handleApprovedRef.current(pairId, nonce, res);
        } else if (res.status === 'rejected') {
          active = false;
          activeSessionRef.current = null;
          clearSavedPairingSession();
          setQrPayloadText('');
          setStatus('rejected');
        } else if (res.status === 'cancelled' || res.status === 'expired') {
          active = false;
          if (activeSessionRef.current?.pairId === pairId) {
            activeSessionRef.current = null;
            clearSavedPairingSession();
            setQrPayloadText('');
            setStatus('expired');
            clearRegenTimer();
            regenTimerRef.current = window.setTimeout(() => {
              if (mountedRef.current) void generateNewQr(true, false);
            }, 900);
          }
        }
      } catch (err) {
        pollFailuresRef.current += 1;
        if (pollFailuresRef.current >= 3 && active && mountedRef.current) {
          const detail = err instanceof Error ? err.message : '';
          setErrorMsg(
            isUr
              ? `سرور سے رابطہ منقطع ہے؛ QR کوڈ محفوظ رکھا گیا ہے اور دوبارہ کوشش جاری ہے... ${detail ? `(${detail})` : ''}`
              : `Connection interrupted while checking approval; keeping this QR active and retrying... ${detail ? `(${detail})` : ''}`
          );
        }
      } finally {
        pollInFlightRef.current = false;
      }
    };

    const handleResume = () => {
      if (document.visibilityState === 'visible') {
        void runPoll();
      }
    };

    const poller = window.setInterval(() => void runPoll(), 1500);
    window.addEventListener('online', handleResume);
    window.addEventListener('focus', handleResume);
    document.addEventListener('visibilitychange', handleResume);

    return () => {
      active = false;
      window.clearInterval(poller);
      window.removeEventListener('online', handleResume);
      window.removeEventListener('focus', handleResume);
      document.removeEventListener('visibilitychange', handleResume);
    };
  }, [status, pairId, nonce, expiresAtMs, pairingCode, generateNewQr, isUr]);

  const handleCopyPairingCode = async () => {
    if (!pairingCode) return;
    try {
      await navigator.clipboard.writeText(pairingCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCopyPayload = async () => {
    if (!qrPayloadText) return;
    try {
      await navigator.clipboard.writeText(qrPayloadText);
      setCopiedPayload(true);
      window.setTimeout(() => setCopiedPayload(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const progressPct = Math.max(
    0,
    Math.min(100, (secondsLeft / DEVICE_PAIRING_TTL_SECONDS) * 100)
  );
  const urgent = secondsLeft <= 20;

  return (
    <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="max-w-md w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 sm:p-6 space-y-4 shadow-2xl max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <QrCode className="w-5 h-5 text-emerald-600 shrink-0" />
            <h3 className="font-display font-bold text-base truncate">
              {isUr ? 'موجودہ اکاؤنٹ جوڑیں' : 'Link Existing Account'}
            </h3>
          </div>
          <button
            type="button"
            onClick={handleExplicitClose}
            aria-label="Close linking dialog"
            className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <ol className="text-xs text-slate-600 dark:text-slate-300 space-y-1 list-decimal pl-4">
          {isUr ? (
            <>
              <li>اپنے لاگ ان شدہ مرکزی فون پر WAQAS CHAT کھولیں۔</li>
              <li>
                <strong>Settings → Linked Devices → Link a Device</strong> پر جائیں۔
              </li>
              <li>بایومیٹرک یا PIN سے تصدیق کریں اور نیچے دیا گیا QR کوڈ اسکین کریں یا 8 ہندسوں کا عارضی کوڈ درج کریں۔</li>
            </>
          ) : (
            <>
              <li>Open WAQAS CHAT on your signed-in main phone.</li>
              <li>
                Go to <strong>Settings → Linked Devices → Link a Device</strong>.
              </li>
              <li>Verify biometrics or PIN and scan this QR code, or enter the temporary 8-character code below.</li>
            </>
          )}
        </ol>

        {errorMsg && status !== 'error' && (
          <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
            {errorMsg}
          </div>
        )}

        {/* LOADING STATE */}
        {status === 'loading' && (
          <div className="flex flex-col items-center justify-center py-10 space-y-3 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B141A]">
            <Loader2 className="w-9 h-9 text-emerald-600 animate-spin" />
            <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
              {isUr ? 'محفوظ QR کوڈ تیار کیا جا رہا ہے...' : 'Generating secure single-use QR code...'}
            </p>
          </div>
        )}

        {/* PENDING / ACTIVE QR STATE */}
        {status === 'pending' && qrPayloadText && (
          <div className="flex flex-col items-center space-y-3 py-1">
            <div className="p-3 sm:p-4 rounded-2xl bg-white border-2 border-emerald-100 dark:border-slate-700 shadow-sm w-full max-w-[280px] aspect-square flex items-center justify-center">
              <QrMatrixSvg
                value={qrPayloadText}
                size={248}
                quietZoneModules={3}
                className="w-full h-full max-w-[248px] max-h-[248px]"
                ariaLabel="Single-use WAQAS CHAT device linking QR code"
              />
            </div>

            {/* Live Server-Synced Countdown 02:00 -> 00:00 */}
            <div className="w-full max-w-[280px] space-y-1.5">
              <div className="flex items-center justify-between text-xs font-semibold tabular-nums">
                <span
                  className={`inline-flex items-center gap-1.5 ${
                    urgent
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-emerald-700 dark:text-emerald-400'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>
                    {isUr ? 'ختم ہونے میں وقت' : 'Expires in'} {formatPairingCountdown(secondsLeft)}
                  </span>
                </span>
                <span className="text-[11px] font-normal text-slate-500">
                  {isUr ? '2 منٹ' : '120s max'}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${
                    urgent ? 'bg-rose-500' : 'bg-emerald-600'
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>

            {/* Temporary 8-character pairing code alternative */}
            {pairingCode && (
              <div className="w-full p-3 rounded-xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-[11px] text-slate-500">
                    {isUr ? 'عارضی پیئرنگ کوڈ (بغیر کیمرا):' : 'Temporary pairing code (no camera needed):'}
                  </p>
                  <p className="font-mono font-bold text-base tracking-widest text-slate-900 dark:text-white select-all">
                    {pairingCode}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleCopyPairingCode}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800 text-[11px] font-semibold inline-flex items-center gap-1 shrink-0"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{copiedCode ? (isUr ? 'کاپی ہو گیا' : 'Copied') : (isUr ? 'کاپی' : 'Copy')}</span>
                </button>
              </div>
            )}

            <div className="flex items-center justify-center gap-3 flex-wrap pt-1">
              <button
                type="button"
                disabled={refreshing}
                onClick={() => void generateNewQr(false)}
                className="px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                <span>{isUr ? 'QR ری فریش کریں' : 'Refresh QR'}</span>
              </button>
              <button
                type="button"
                onClick={handleCopyPayload}
                className="inline-flex items-center gap-1.5 text-[11px] text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>
                  {copiedPayload
                    ? isUr
                      ? 'ڈیٹا کاپی ہو گیا'
                      : 'QR payload copied'
                    : isUr
                      ? 'QR ڈیٹا کاپی'
                      : 'Copy QR payload'}
                </span>
              </button>
            </div>
          </div>
        )}

        {/* EXPIRED AUTO-REGENERATING STATE */}
        {status === 'expired' && (
          <div className="p-6 rounded-2xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900 text-center space-y-3">
            <Loader2 className="w-7 h-7 text-amber-600 animate-spin mx-auto" />
            <p className="text-xs font-semibold text-amber-900 dark:text-amber-300">
              {isUr
                ? 'QR کوڈ کی میعاد (00:00) ختم ہو گئی — نیا QR کوڈ خود بخود بن رہا ہے...'
                : 'QR code expired (00:00) — automatically generating a fresh QR code...'}
            </p>
            <button
              type="button"
              onClick={() => void generateNewQr(false)}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{isUr ? 'ابھی نیا QR بنائیں' : 'Generate New QR Now'}</span>
            </button>
          </div>
        )}

        {/* REJECTED STATE */}
        {status === 'rejected' && (
          <div className="p-5 rounded-2xl bg-rose-50/60 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-900 text-center space-y-3">
            <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">
              {isUr
                ? 'مرکزی فون پر ڈیوائس لنک کی درخواست مسترد کر دی گئی۔'
                : 'Linking request was rejected on your main device.'}
            </p>
            <button
              type="button"
              onClick={() => void generateNewQr(false)}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{isUr ? 'نیا QR کوڈ بنائیں' : 'Generate Fresh QR Code'}</span>
            </button>
          </div>
        )}

        {/* ERROR STATE WITH RETRY & REFRESH */}
        {status === 'error' && (
          <div className="p-5 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-center space-y-3">
            <AlertCircle className="w-8 h-8 text-rose-600 mx-auto" />
            <p className="text-xs font-semibold text-rose-800 dark:text-rose-300">
              {errorMsg ||
                (isUr ? 'QR کوڈ بنانے میں خرابی آئی۔' : 'Failed to generate QR code.')}
            </p>
            <div className="flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => void generateNewQr(false)}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{isUr ? 'دوبارہ کوشش کریں' : 'Retry'}</span>
              </button>
            </div>
          </div>
        )}

        {/* APPROVED STATE */}
        {status === 'approved' && approvalInfo && (
          <div className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 space-y-3">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
              <div className="text-xs space-y-1">
                <p className="font-bold text-emerald-800 dark:text-emerald-300">
                  {isUr ? 'مرکزی فون سے منظوری مل گئی!' : 'Device Approved on Main Phone!'}
                </p>
                <p className="text-slate-700 dark:text-slate-300">
                  {customTokenSignInFailed ? (
                    isUr ? (
                      <>
                        یہ ڈیوائس ({approvalInfo.deviceName}) اکاؤنٹ{' '}
                        <strong>{approvalInfo.approvedEmailHint || approvalInfo.approvedUid}</strong>{' '}
                        کے لیے منظور ہو گئی ہے، لیکن خودکار ٹوکن سائن ان مکمل نہ ہو سکا۔ نیچے کلک کر کے اپنے مکمل اکاؤنٹ پاس ورڈ / Google / Phone سے سائن ان کریں۔
                      </>
                    ) : (
                      <>
                        This device ({approvalInfo.deviceName}) was approved for{' '}
                        <strong>{approvalInfo.approvedEmailHint || approvalInfo.approvedUid}</strong>,
                        but automatic custom-token sign-in failed. Tap below to finish signing in
                        with your full account credentials.
                      </>
                    )
                  ) : approvalInfo.customTokenUnavailableReason === 'iam_sign_blob_error' ? (
                    isUr ? (
                      <>
                        یہ ڈیوائس ({approvalInfo.deviceName}) اکاؤنٹ{' '}
                        <strong>{approvalInfo.approvedEmailHint || approvalInfo.approvedUid}</strong>{' '}
                        کے لیے منظور ہو گئی ہے۔ سرور پر <code>ENABLE_CUSTOM_TOKEN_LINKING=true</code> فعال ہے لیکن Firebase IAM SignBlob اجازت دستیاب نہیں۔ مکمل سائن ان کے لیے نیچے کلک کریں۔
                      </>
                    ) : (
                      <>
                        This device ({approvalInfo.deviceName}) is approved for{' '}
                        <strong>{approvalInfo.approvedEmailHint || approvalInfo.approvedUid}</strong>.
                        <code>ENABLE_CUSTOM_TOKEN_LINKING=true</code> is enabled, but the server
                        cannot sign Firebase custom tokens (IAM SignBlob unavailable). Tap below to
                        sign in with your account credentials.
                      </>
                    )
                  ) : isUr ? (
                    <>
                      یہ ڈیوائس ({approvalInfo.deviceName}) اکاؤنٹ{' '}
                      <strong>{approvalInfo.approvedEmailHint || approvalInfo.approvedUid}</strong>{' '}
                      کے لیے مجاز ہو گئی ہے۔ بغیر پاس ورڈ خودکار لاگ ان اس سرور پر بند ہے، اس لیے مکمل لاگ ان کے لیے نیچے کلک کریں اور اپنے مکمل ای میل/پاس ورڈ، Google یا Phone سے سائن ان کریں۔
                    </>
                  ) : (
                    <>
                      This device ({approvalInfo.deviceName}) is now authorized for account{' '}
                      <strong>{approvalInfo.approvedEmailHint || approvalInfo.approvedUid}</strong>.
                      Passwordless auto-login is currently disabled on this server; tap below to
                      complete sign-in using your full email/password, Google, or Phone login.
                    </>
                  )}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                onApprovedReauthHint(approvalInfo.approvedEmailHint || '');
                onClose();
              }}
              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
            >
              {isUr ? 'سائن ان جاری رکھیں' : 'Continue to Sign In'}
            </button>
          </div>
        )}

        <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          <span>
            {isUr
              ? 'اس QR کوڈ میں کوئی پاس ورڈ، Firebase ٹوکن یا نجی کلید شامل نہیں ہوتی۔ ہر QR صرف 120 سیکنڈ کے لیے کارآمد اور ایک بار استعمال کے قابل ہے۔'
              : 'No passwords, auth tokens, or private keys are ever embedded in this QR code. Each code is single-use and valid for exactly 120 seconds.'}
          </span>
        </p>
      </div>
    </div>
  );
};
