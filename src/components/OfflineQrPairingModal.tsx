import React, { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import QRCode from 'qrcode';
import {
  Camera,
  Check,
  Copy,
  QrCode,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { decodeOfflinePairingToken, OfflinePairingTokenPayload } from '../lib/nearbyProtocol';

interface OfflineQrPairingModalProps {
  onClose: () => void;
  onCreateOffer: () => Promise<{ requestId: string; offerToken: string }>;
  onCompleteAnswer: (answerToken: string) => Promise<void>;
  onAcceptOffer: (offerToken: string) => Promise<{ answerToken: string }>;
  onRejectOffer: (parsed: OfflinePairingTokenPayload) => Promise<void>;
}

export const OfflineQrPairingModal: React.FC<OfflineQrPairingModalProps> = ({
  onClose,
  onCreateOffer,
  onCompleteAnswer,
  onAcceptOffer,
  onRejectOffer,
}) => {
  const [mode, setMode] = useState<'host' | 'join'>('host');
  const [offerToken, setOfferToken] = useState('');
  const [offerQrUrl, setOfferQrUrl] = useState('');
  const [answerInput, setAnswerInput] = useState('');

  const [incomingOfferRaw, setIncomingOfferRaw] = useState('');
  const [parsedIncomingOffer, setParsedIncomingOffer] =
    useState<OfflinePairingTokenPayload | null>(null);
  const [generatedAnswerToken, setGeneratedAnswerToken] = useState('');
  const [generatedAnswerQrUrl, setGeneratedAnswerQrUrl] = useState('');

  const [scanningTarget, setScanningTarget] = useState<'offer' | 'answer' | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);

  const stopCamera = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setScanningTarget(null);
  };

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, []);

  const generateOffer = async () => {
    setErrorMsg('');
    setBusy(true);
    try {
      const { offerToken: tok } = await onCreateOffer();
      setOfferToken(tok);
      const qr = await QRCode.toDataURL(tok, {
        width: 240,
        margin: 2,
        errorCorrectionLevel: 'L',
        color: { dark: '#064e3b', light: '#ffffff' },
      });
      setOfferQrUrl(qr);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not prepare offline pairing QR.'
      );
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (mode === 'host' && !offerToken) {
      generateOffer();
    }
  }, [mode]);

  const startCameraScan = async (target: 'offer' | 'answer') => {
    setErrorMsg('');
    stopCamera();
    if (!navigator.mediaDevices?.getUserMedia) {
      setErrorMsg(
        'Camera access is unavailable in this browser. Copy and paste the WNC1: pairing token manually instead.'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      streamRef.current = stream;
      setScanningTarget(target);

      const attachAndScan = () => {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || !canvas) {
          rafRef.current = requestAnimationFrame(attachAndScan);
          return;
        }
        if (video.srcObject !== stream) {
          video.srcObject = stream;
          video.play().catch(() => {});
        }
        if (video.readyState === video.HAVE_ENOUGH_DATA) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(imgData.data, imgData.width, imgData.height);
            if (code?.data && code.data.startsWith('WNC1:')) {
              stopCamera();
              if (target === 'offer') {
                handleInspectOffer(code.data);
              } else {
                setAnswerInput(code.data);
                handleFinishAnswer(code.data);
              }
              return;
            }
          }
        }
        rafRef.current = requestAnimationFrame(attachAndScan);
      };

      rafRef.current = requestAnimationFrame(attachAndScan);
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setErrorMsg(
          'Camera permission denied. Allow camera access in browser settings or paste the WNC1: token manually.'
        );
      } else {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : 'Could not open camera for QR scanning.'
        );
      }
      stopCamera();
    }
  };

  const handleInspectOffer = (raw: string) => {
    setErrorMsg('');
    try {
      const parsed = decodeOfflinePairingToken(raw);
      if (parsed.kind !== 'offer') {
        setErrorMsg('That token is an Answer token, not an Offer.');
        return;
      }
      setIncomingOfferRaw(raw.trim());
      setParsedIncomingOffer(parsed);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Invalid pairing token.'
      );
    }
  };

  const handleAccept = async () => {
    if (!incomingOfferRaw) return;
    setErrorMsg('');
    setBusy(true);
    try {
      const { answerToken } = await onAcceptOffer(incomingOfferRaw);
      setGeneratedAnswerToken(answerToken);
      const qr = await QRCode.toDataURL(answerToken, {
        width: 240,
        margin: 2,
        errorCorrectionLevel: 'L',
        color: { dark: '#064e3b', light: '#ffffff' },
      });
      setGeneratedAnswerQrUrl(qr);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not accept pairing request.'
      );
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async () => {
    if (!parsedIncomingOffer) return;
    await onRejectOffer(parsedIncomingOffer);
    setParsedIncomingOffer(null);
    setIncomingOfferRaw('');
  };

  const handleFinishAnswer = async (rawOverride?: string) => {
    const raw = (rawOverride ?? answerInput).trim();
    if (!raw) return;
    setErrorMsg('');
    setBusy(true);
    try {
      await onCompleteAnswer(raw);
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not complete pairing.'
      );
    } finally {
      setBusy(false);
    }
  };

  const copyToken = async (key: string, val: string) => {
    await navigator.clipboard.writeText(val).catch(() => {});
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1500);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] text-slate-900 dark:text-slate-100 shadow-2xl p-6 space-y-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="font-display text-lg font-bold">
              Offline Local Wi-Fi / Hotspot Pairing
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Connect Android, iPhone, or desktop peers directly over a shared hotspot or local Wi-Fi without mobile data or internet servers.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              stopCamera();
              onClose();
            }}
            className="min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Mode Selector */}
        <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-emerald-50/70 dark:bg-[#0B141A]">
          <button
            type="button"
            onClick={() => {
              stopCamera();
              setMode('host');
            }}
            className={`min-h-[40px] rounded-lg text-xs font-semibold whitespace-nowrap transition-colors ${
              mode === 'host'
                ? 'bg-white dark:bg-emerald-700 text-emerald-700 dark:text-white shadow-sm'
                : 'text-slate-600 dark:text-slate-400'
            }`}
          >
            1. Invite Nearby Peer
          </button>
          <button
            type="button"
            onClick={() => {
              stopCamera();
              setMode('join');
            }}
            className={`min-h-[40px] rounded-lg text-xs font-semibold whitespace-nowrap transition-colors ${
              mode === 'join'
                ? 'bg-white dark:bg-emerald-700 text-emerald-700 dark:text-white shadow-sm'
                : 'text-slate-600 dark:text-slate-400'
            }`}
          >
            2. Scan / Accept Peer
          </button>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/40 text-xs text-rose-700 dark:text-rose-300">
            {errorMsg}
          </div>
        )}

        {scanningTarget && (
          <div className="space-y-2 rounded-xl border border-emerald-200 dark:border-emerald-900 p-3 bg-emerald-50/30 dark:bg-[#0B141A]">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold">Point camera at WAQAS NEARBY QR code</span>
              <button
                type="button"
                onClick={stopCamera}
                className="text-xs text-rose-600 font-medium"
              >
                Stop Camera
              </button>
            </div>
            <video
              ref={videoRef}
              playsInline
              muted
              className="w-full h-56 object-cover rounded-xl bg-black"
            />
            <canvas ref={canvasRef} className="hidden" />
          </div>
        )}

        {mode === 'host' && (
          <div className="space-y-4">
            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-emerald-50/30 dark:bg-[#0B141A] flex flex-col items-center gap-3">
              {offerQrUrl ? (
                <img
                  src={offerQrUrl}
                  alt="Offline P2P Offer QR Code"
                  className="w-52 h-52 rounded-xl bg-white p-2 border border-emerald-100"
                />
              ) : (
                <div className="w-52 h-52 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-xs text-slate-500">
                  {busy ? 'Generating local Offer...' : 'Offer unavailable'}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => copyToken('offer', offerToken)}
                  disabled={!offerToken}
                  className="min-h-[40px] px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
                >
                  {copiedKey === 'offer' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedKey === 'offer' ? 'Copied Token' : 'Copy Offer Token'}</span>
                </button>
                <button
                  type="button"
                  onClick={generateOffer}
                  disabled={busy}
                  className="min-h-[40px] px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>New Offer</span>
                </button>
              </div>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-semibold">
                Scan or paste Peer Answer to open encrypted P2P channel
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={answerInput}
                  onChange={(e) => setAnswerInput(e.target.value)}
                  placeholder="Paste WNC1: answer token..."
                  className="flex-1 px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-xs font-mono"
                />
                <button
                  type="button"
                  onClick={() => startCameraScan('answer')}
                  className="min-h-[40px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Camera className="w-4 h-4 text-emerald-600" />
                  <span>Scan Answer</span>
                </button>
              </div>
              <button
                type="button"
                disabled={busy || !answerInput.trim()}
                onClick={() => handleFinishAnswer()}
                className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-semibold"
              >
                Complete P2P Connection
              </button>
            </div>
          </div>
        )}

        {mode === 'join' && !parsedIncomingOffer && (
          <div className="space-y-4">
            <button
              type="button"
              onClick={() => startCameraScan('offer')}
              className="w-full min-h-[48px] py-3 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-2"
            >
              <QrCode className="w-4 h-4" />
              <span>Scan Peer Offer QR Code</span>
            </button>

            <div className="space-y-2">
              <label className="block text-xs font-semibold">
                Or paste Offer Token (`WNC1:...`)
              </label>
              <textarea
                rows={3}
                value={incomingOfferRaw}
                onChange={(e) => setIncomingOfferRaw(e.target.value)}
                placeholder="Paste WNC1: offer token from the other phone..."
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-xs font-mono"
              />
              <button
                type="button"
                disabled={!incomingOfferRaw.trim()}
                onClick={() => handleInspectOffer(incomingOfferRaw)}
                className="w-full min-h-[44px] py-2.5 px-4 rounded-xl border border-emerald-600 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 disabled:opacity-50 text-xs font-semibold"
              >
                Review Connection Request
              </button>
            </div>
          </div>
        )}

        {mode === 'join' && parsedIncomingOffer && !generatedAnswerToken && (
          <div className="p-4 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-[#0B141A] space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center overflow-hidden shrink-0">
                {parsedIncomingOffer.identity.photoUrl ? (
                  <img
                    src={parsedIncomingOffer.identity.photoUrl}
                    alt={parsedIncomingOffer.identity.displayName}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  parsedIncomingOffer.identity.displayName.slice(0, 1).toUpperCase()
                )}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-bold truncate">
                  {parsedIncomingOffer.identity.displayName}
                </p>
                <p className="text-xs text-slate-500 truncate">
                  @{parsedIncomingOffer.identity.username} · {parsedIncomingOffer.identity.platform} · Local P2P
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-400">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span>ECDH P-256 + AES-GCM-256 end-to-end encryption will be activated upon approval.</span>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleReject}
                className="flex-1 min-h-[44px] py-2.5 px-4 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 text-xs font-semibold"
              >
                Reject
              </button>
              <button
                type="button"
                onClick={handleAccept}
                disabled={busy}
                className="flex-1 min-h-[44px] py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
              >
                {busy ? 'Generating Answer...' : 'Accept & Connect'}
              </button>
            </div>
          </div>
        )}

        {mode === 'join' && generatedAnswerToken && (
          <div className="p-4 rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-[#0B141A] space-y-3 text-center">
            <p className="text-xs font-semibold">
              Show this Answer QR (or copy token) to the inviting peer to start chatting
            </p>
            {generatedAnswerQrUrl && (
              <img
                src={generatedAnswerQrUrl}
                alt="Offline P2P Answer QR Code"
                className="w-52 h-52 mx-auto rounded-xl bg-white p-2 border border-emerald-100"
              />
            )}
            <div className="flex justify-center gap-2">
              <button
                type="button"
                onClick={() => copyToken('answer', generatedAnswerToken)}
                className="min-h-[40px] px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center gap-1.5"
              >
                {copiedKey === 'answer' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedKey === 'answer' ? 'Copied Answer' : 'Copy Answer Token'}</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
              >
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
