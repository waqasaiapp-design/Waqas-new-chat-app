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

  const clearRegenTimer = () => {
    if (regenTimerRef.current !== null) {
      window.clearTimeout(regenTimerRef.current);
      regenTimerRef.current = null;
    }
  };

  const generateNewQr = useCallback(async (isAutoRegen = false) => {
    clearRegenTimer();
    const myGen = ++generationCounterRef.current;
    const prev = activeSessionRef.current;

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

    try {
      const req = await createDevicePairingRequest(
        prev ? { pairId: prev.pairId, nonce: prev.nonce } : undefined
      );
      if (!mountedRef.current || myGen !== generationCounterRef.current) {
        // Modal closed or superseded by a newer refresh — cancel this session immediately
        void cancelDevicePairingRequest(req.pairId, req.nonce);
        return;
      }

      const payload = buildDevicePairingQrPayload(req.pairId, req.nonce);
      const offset = typeof req.serverNowMs === 'number' ? req.serverNowMs - Date.now() : 0;
      serverClockOffsetRef.current = offset;

      const serverNow = Date.now() + offset;
      const initialSeconds = Math.max(
        0,
        Math.min(DEVICE_PAIRING_TTL_SECONDS, Math.ceil((req.expiresAtMs - serverNow) / 1000))
      );

      activeSessionRef.current = { pairId: req.pairId, nonce: req.nonce };
      setPairId(req.pairId);
      setNonce(req.nonce);
      setPairingCode(req.pairingCode || '');
      setQrPayloadText(payload);
      setExpiresAtMs(req.expiresAtMs);
      setSecondsLeft(initialSeconds);
      setErrorMsg('');
      setStatus(initialSeconds > 0 ? 'pending' : 'expired');
    } catch (err) {
      if (!mountedRef.current || myGen !== generationCounterRef.current) return;
      activeSessionRef.current = null;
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
  }, [isUr]);

  // Initial session on mount & clean cancel on unmount
  useEffect(() => {
    mountedRef.current = true;
    void generateNewQr(false);

    return () => {
      mountedRef.current = false;
      clearRegenTimer();
      generationCounterRef.current += 1;
      const prev = activeSessionRef.current;
      activeSessionRef.current = null;
      if (prev) {
        void cancelDevicePairingRequest(prev.pairId, prev.nonce);
      }
    };
  }, [generateNewQr]);

  // Exact server-synced countdown timer: 02:00 -> 01:59 -> ... -> 00:00, then auto-regenerate
  useEffect(() => {
    if (status !== 'pending' || !expiresAtMs) return;

    const tick = () => {
      const serverNow = Date.now() + serverClockOffsetRef.current;
      const rem = Math.max(0, Math.ceil((expiresAtMs - serverNow) / 1000));
      setSecondsLeft(rem);
      if (rem <= 0) {
        setStatus('expired');
        setQrPayloadText('');
        const expiredSess = activeSessionRef.current;
        if (expiredSess) {
          void cancelDevicePairingRequest(expiredSess.pairId, expiredSess.nonce);
          activeSessionRef.current = null;
        }
        clearRegenTimer();
        regenTimerRef.current = window.setTimeout(() => {
          if (mountedRef.current) {
            void generateNewQr(true);
          }
        }, 900);
      }
    };

    tick();
    const interval = window.setInterval(tick, 250);
    return () => window.clearInterval(interval);
  }, [status, expiresAtMs, generateNewQr]);

  // Poll server for single-use approval
  useEffect(() => {
    if (status !== 'pending' || !pairId || !nonce) return;
    let active = true;
    const poller = window.setInterval(async () => {
      try {
        const res = await pollPairingStatus(pairId, nonce);
        if (!active || !mountedRef.current) return;

        if (pollFailuresRef.current > 0) {
          pollFailuresRef.current = 0;
          setErrorMsg('');
        }

        if (typeof res.serverNowMs === 'number') {
          serverClockOffsetRef.current = res.serverNowMs - Date.now();
        }

        if (res.status === 'approved') {
          window.clearInterval(poller);
          activeSessionRef.current = null;
          // CRITICAL: Adopt the exact approved deviceId so no duplicate device record is created
          if (res.deviceId) {
            setLocalDeviceId(res.deviceId);
          }
          setApprovalInfo(res);
          if (res.exchangeCode && res.customTokenMode === 'custom_token') {
            try {
              const exchanged = await exchangePairingToken(pairId, nonce, res.exchangeCode);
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
              onClose();
              return;
            } catch (err) {
              setCustomTokenSignInFailed(true);
              const errCode = getAuthErrorCode(err);
              const friendly = formatAuthErrorMessage(err, {
                language: isUr ? 'ur' : 'en',
                host: typeof window !== 'undefined' ? window.location.hostname : 'this domain',
                context: 'link',
              });
              const detail = errCode && !friendly.includes(errCode) ? `${friendly} [${errCode}]` : friendly;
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
          setStatus('approved');
        } else if (res.status === 'rejected') {
          window.clearInterval(poller);
          activeSessionRef.current = null;
          setQrPayloadText('');
          setStatus('rejected');
        } else if (res.status === 'cancelled' || res.status === 'expired') {
          window.clearInterval(poller);
          if (activeSessionRef.current?.pairId === pairId) {
            activeSessionRef.current = null;
            setQrPayloadText('');
            setStatus('expired');
            clearRegenTimer();
            regenTimerRef.current = window.setTimeout(() => {
              if (mountedRef.current) void generateNewQr(true);
            }, 900);
          }
        }
      } catch (err) {
        pollFailuresRef.current += 1;
        if (pollFailuresRef.current >= 3 && active && mountedRef.current) {
          const detail = err instanceof Error ? err.message : '';
          setErrorMsg(
            isUr
              ? `سرور سے رابطہ منقطع ہے؛ دوبارہ کوشش جاری ہے... ${detail ? `(${detail})` : ''}`
              : `Connection interrupted while checking approval; retrying... ${detail ? `(${detail})` : ''}`
          );
        }
      }
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(poller);
    };
  }, [status, pairId, nonce, onClose, generateNewQr, isUr]);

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
            onClick={onClose}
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
