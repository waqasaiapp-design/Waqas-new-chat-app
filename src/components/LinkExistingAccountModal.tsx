import React, { useEffect, useState } from 'react';
import { signInWithCustomToken } from 'firebase/auth';
import QRCode from 'qrcode';
import { CheckCircle2, Copy, QrCode, RefreshCw, ShieldCheck, X } from 'lucide-react';
import {
  createDevicePairingRequest,
  pollPairingStatus,
  QrPairingStatusResponse,
} from '../lib/deviceService';
import { auth } from '../lib/firebase';

interface LinkExistingAccountModalProps {
  onClose: () => void;
  onApprovedReauthHint: (emailHint: string) => void;
}

export const LinkExistingAccountModal: React.FC<LinkExistingAccountModalProps> = ({
  onClose,
  onApprovedReauthHint,
}) => {
  const [pairId, setPairId] = useState('');
  const [nonce, setNonce] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrPayloadText, setQrPayloadText] = useState('');
  const [expiresAtMs, setExpiresAtMs] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [status, setStatus] = useState<'loading' | 'pending' | 'approved' | 'rejected' | 'expired'>('loading');
  const [approvalInfo, setApprovalInfo] = useState<QrPairingStatusResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [copied, setCopied] = useState(false);

  const generateNewQr = async () => {
    setErrorMsg('');
    setStatus('loading');
    setApprovalInfo(null);
    try {
      const req = await createDevicePairingRequest();
      const payload = JSON.stringify({
        type: 'waqas-device-link',
        pairId: req.pairId,
        nonce: req.nonce,
      });
      const dataUrl = await QRCode.toDataURL(payload, {
        width: 240,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#0B141A', light: '#FFFFFF' },
      });
      setPairId(req.pairId);
      setNonce(req.nonce);
      setQrPayloadText(payload);
      setQrDataUrl(dataUrl);
      setExpiresAtMs(req.expiresAtMs);
      setSecondsLeft(Math.max(0, Math.ceil((req.expiresAtMs - Date.now()) / 1000)));
      setStatus('pending');
    } catch (err) {
      setStatus('expired');
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create temporary QR code.');
    }
  };

  useEffect(() => {
    generateNewQr();
  }, []);

  // Countdown timer
  useEffect(() => {
    if (status !== 'pending' || !expiresAtMs) return;
    const t = window.setInterval(() => {
      const rem = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
      setSecondsLeft(rem);
      if (rem <= 0) {
        setStatus('expired');
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [status, expiresAtMs]);

  // Poll server for single-use approval
  useEffect(() => {
    if (status !== 'pending' || !pairId || !nonce) return;
    let active = true;
    const poller = window.setInterval(async () => {
      try {
        const res = await pollPairingStatus(pairId, nonce);
        if (!active) return;
        if (res.status === 'approved') {
          window.clearInterval(poller);
          setApprovalInfo(res);
          if (res.customToken) {
            try {
              await signInWithCustomToken(auth, res.customToken);
              onClose();
              return;
            } catch (err) {
              setErrorMsg(
                err instanceof Error
                  ? `Custom token sign-in failed: ${err.message}`
                  : 'Custom token sign-in failed.'
              );
            }
          }
          setStatus('approved');
        } else if (res.status === 'rejected') {
          window.clearInterval(poller);
          setStatus('rejected');
        } else if (res.status === 'expired') {
          window.clearInterval(poller);
          setStatus('expired');
        }
      } catch {
        // retry on next tick
      }
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(poller);
    };
  }, [status, pairId, nonce, onClose]);

  const handleCopyPayload = async () => {
    try {
      await navigator.clipboard.writeText(qrPayloadText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/65 flex items-center justify-center p-4">
      <div className="max-w-md w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <QrCode className="w-5 h-5 text-emerald-600" />
            <h3 className="font-display font-bold text-base">Link Existing Account</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <ol className="text-xs text-slate-600 dark:text-slate-300 space-y-1 list-decimal pl-4">
          <li>Open WAQAS CHAT on your signed-in main phone.</li>
          <li>
            Go to <strong>Settings → Linked Devices → Link a Device</strong>.
          </li>
          <li>Verify biometrics or PIN and scan this single-use QR code.</li>
        </ol>

        {errorMsg && (
          <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
            {errorMsg}
          </div>
        )}

        {status === 'pending' && qrDataUrl && (
          <div className="flex flex-col items-center space-y-3 py-2">
            <div className="p-3 rounded-2xl bg-white border border-slate-200 shadow-sm">
              <img src={qrDataUrl} alt="Single-use device pairing QR" className="w-52 h-52" />
            </div>
            <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400 tabular-nums">
              Waiting for main phone approval · Expires in {secondsLeft}s
            </p>
            <button
              type="button"
              onClick={handleCopyPayload}
              className="inline-flex items-center gap-1.5 text-[11px] text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{copied ? 'Pairing payload copied' : 'Copy pairing code fallback'}</span>
            </button>
          </div>
        )}

        {(status === 'expired' || status === 'rejected') && (
          <div className="p-5 rounded-2xl bg-slate-50 dark:bg-[#0B141A] text-center space-y-3">
            <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              {status === 'rejected'
                ? 'Linking request was rejected on your main phone.'
                : 'This single-use QR code has expired.'}
            </p>
            <button
              type="button"
              onClick={generateNewQr}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Generate Fresh QR Code</span>
            </button>
          </div>
        )}

        {status === 'approved' && approvalInfo && (
          <div className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 space-y-3">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
              <div className="text-xs space-y-1">
                <p className="font-bold text-emerald-800 dark:text-emerald-300">
                  Device Approved on Main Phone!
                </p>
                <p className="text-slate-700 dark:text-slate-300">
                  This device ({approvalInfo.deviceName}) is now authorized for account{' '}
                  <strong>{approvalInfo.approvedEmailHint || approvalInfo.approvedUid}</strong>.
                  Passwordless auto-login requires server Custom Token signing
                  (<code>ENABLE_CUSTOM_TOKEN_LINKING=true</code> + IAM SignBlob); tap below to
                  complete sign-in with your account credentials.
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
              Continue to Sign In
            </button>
          </div>
        )}

        <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          <span>No passwords, tokens, or private keys are ever embedded in this QR code.</span>
        </p>
      </div>
    </div>
  );
};
