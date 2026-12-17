import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import {
  Camera,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  MessageSquare,
  QrCode,
  RefreshCw,
  Share2,
  ShieldCheck,
  Smartphone,
  Wifi,
  X,
  XCircle,
} from 'lucide-react';
import {
  formatPairingCode,
  isValidPairingCode,
  normalizePairingCode,
} from '../lib/nearbyProtocol';
import {
  NearbyPeer,
  OfflinePairingInvite,
  OfflinePairingPreview,
} from '../types/nearby';

interface OfflineQrPairingModalProps {
  isOpen: boolean;
  initialMode?: 'invite' | 'join';
  activeInvite: OfflinePairingInvite | null;
  peers: NearbyPeer[];
  onCreateInvite: () => Promise<OfflinePairingInvite>;
  onCancelInvite: (inviteId?: string) => Promise<void>;
  onResolvePairingInput: (rawInput: string) => Promise<OfflinePairingPreview>;
  onAcceptPairing: (preview: OfflinePairingPreview) => Promise<NearbyPeer>;
  onRejectPairing: (preview: OfflinePairingPreview) => Promise<void>;
  onConnectedOpenChat: (peer: NearbyPeer) => void;
  onClose: () => void;
}

function formatCountdown(remainingMs: number): string {
  const secs = Math.max(0, Math.ceil(remainingMs / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const OfflineQrPairingModal: React.FC<OfflineQrPairingModalProps> = ({
  isOpen,
  initialMode = 'invite',
  activeInvite,
  peers,
  onCreateInvite,
  onCancelInvite,
  onResolvePairingInput,
  onAcceptPairing,
  onRejectPairing,
  onConnectedOpenChat,
  onClose,
}) => {
  const [tab, setTab] = useState<'invite' | 'join'>(initialMode);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [generatingInvite, setGeneratingInvite] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [remainingMs, setRemainingMs] = useState(0);

  // Join (Phone B) state
  const [codeInput, setCodeInput] = useState('');
  const [cameraActive, setCameraActive] = useState(false);
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [preview, setPreview] = useState<OfflinePairingPreview | null>(null);
  const [acceptedPeer, setAcceptedPeer] = useState<NearbyPeer | null>(null);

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
    setCameraActive(false);
  };

  useEffect(() => {
    if (!isOpen) {
      stopCamera();
      setInviteError(null);
      setJoinError(null);
      setPreview(null);
      setAcceptedPeer(null);
      return;
    }
    setTab(initialMode);
  }, [isOpen, initialMode]);

  // Auto-generate clean invite when opening in Invite tab without an active waiting invite
  const handleGenerateInvite = async () => {
    setGeneratingInvite(true);
    setInviteError(null);
    setCopiedCode(false);
    try {
      const invite = await onCreateInvite();
      const url = await QRCode.toDataURL(invite.compactQrPayload, {
        width: 240,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#0f172a', light: '#ffffff' },
      });
      setQrDataUrl(url);
      setRemainingMs(Math.max(0, invite.expiresAt - Date.now()));
    } catch (err) {
      setQrDataUrl('');
      setInviteError(
        err instanceof Error
          ? err.message
          : 'Could not generate pairing code. Tap Refresh Code to retry.'
      );
    } finally {
      setGeneratingInvite(false);
    }
  };

  useEffect(() => {
    if (!isOpen || tab !== 'invite') return;
    if (
      !activeInvite ||
      activeInvite.status === 'cancelled' ||
      activeInvite.status === 'expired'
    ) {
      handleGenerateInvite();
      return;
    }
    // Render QR cleanly for current active invite
    QRCode.toDataURL(activeInvite.compactQrPayload, {
      width: 240,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f172a', light: '#ffffff' },
    })
      .then((url) => setQrDataUrl(url))
      .catch(() => {});
  }, [isOpen, tab]);

  // Keep live QR & countdown updated whenever activeInvite changes
  useEffect(() => {
    if (!isOpen || !activeInvite) return;
    setRemainingMs(Math.max(0, activeInvite.expiresAt - Date.now()));

    if (activeInvite.compactQrPayload) {
      QRCode.toDataURL(activeInvite.compactQrPayload, {
        width: 240,
        margin: 2,
        errorCorrectionLevel: 'M',
        color: { dark: '#0f172a', light: '#ffffff' },
      })
        .then((url) => setQrDataUrl(url))
        .catch(() => {});
    }

    const interval = window.setInterval(() => {
      setRemainingMs(Math.max(0, activeInvite.expiresAt - Date.now()));
    }, 1000);
    return () => window.clearInterval(interval);
  }, [isOpen, activeInvite]);

  // Watch peers list for acceptedPeer transition to 'connected'
  const liveAcceptedPeer = acceptedPeer
    ? peers.find((p) => p.peerId === acceptedPeer.peerId) || acceptedPeer
    : null;

  useEffect(() => () => stopCamera(), []);

  if (!isOpen) return null;

  const canResolveInput = (() => {
    const trimmed = codeInput.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('WN2:') || trimmed.startsWith('WNC1:')) return true;
    return isValidPairingCode(trimmed);
  })();

  const handleCopyCode = async () => {
    if (!activeInvite?.pairingCode) return;
    const formatted = formatPairingCode(activeInvite.pairingCode);
    try {
      await navigator.clipboard.writeText(formatted);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      setInviteError('Clipboard permission unavailable.');
    }
  };

  const handleShareCode = async () => {
    if (!activeInvite?.pairingCode) return;
    const formatted = formatPairingCode(activeInvite.pairingCode);
    const shareText = `WAQAS CHAT Offline Pairing Code: ${formatted}`;
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: 'WAQAS NEARBY Pairing Code',
          text: shareText,
        });
        return;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return;
      }
    }
    await handleCopyCode();
  };

  const handleCancelActiveInvite = async () => {
    if (!activeInvite) return;
    await onCancelInvite(activeInvite.inviteId);
    setQrDataUrl('');
  };

  const resolveInputString = async (rawValue: string) => {
    setJoinBusy(true);
    setJoinError(null);
    setPreview(null);
    setAcceptedPeer(null);
    try {
      const resolved = await onResolvePairingInput(rawValue);
      setPreview(resolved);
    } catch (err) {
      setJoinError(
        err instanceof Error
          ? err.message
          : 'Could not find device with that code. Check Wi-Fi / Hotspot and retry.'
      );
    } finally {
      setJoinBusy(false);
    }
  };

  const startCameraScan = async () => {
    stopCamera();
    setJoinError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setJoinError('Camera is unavailable here. Enter the 6–8 digit pairing code below.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
      });
      streamRef.current = stream;
      setCameraActive(true);
      window.setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
          scanNextFrame();
        }
      }, 60);
    } catch {
      setJoinError('Camera permission denied. Allow camera access or enter the pairing code below.');
    }
  };

  const scanNextFrame = () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !streamRef.current) return;
    if (video.readyState === video.HAVE_ENOUGH_DATA) {
      canvas.width = video.videoWidth || 320;
      canvas.height = video.videoHeight || 240;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const decoded = jsQR(img.data, img.width, img.height);
        if (decoded?.data) {
          const text = decoded.data.trim();
          if (text.startsWith('WN2:') || isValidPairingCode(text) || text.startsWith('WNC1:')) {
            stopCamera();
            setCodeInput(text.startsWith('WN2:') ? text : formatPairingCode(text));
            void resolveInputString(text);
            return;
          }
        }
      }
    }
    rafRef.current = requestAnimationFrame(scanNextFrame);
  };

  const handleAccept = async () => {
    if (!preview) return;
    setJoinBusy(true);
    setJoinError(null);
    try {
      const peer = await onAcceptPairing(preview);
      setAcceptedPeer(peer);
      setPreview(null);
    } catch (err) {
      setJoinError(
        err instanceof Error ? err.message : 'Connection failed. Tap Retry Connection.'
      );
    } finally {
      setJoinBusy(false);
    }
  };

  const handleReject = async () => {
    if (!preview) return;
    await onRejectPairing(preview).catch(() => {});
    setPreview(null);
    setCodeInput('');
  };

  const hostConnectedPeer =
    activeInvite?.status === 'connected' ? activeInvite.connectedPeer : null;

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-2 sm:p-4 overflow-y-auto overflow-x-hidden">
      <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 shadow-2xl overflow-hidden max-h-[94dvh] flex flex-col">
        {/* Header */}
        <div className="px-4 py-3.5 bg-emerald-600 text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Wifi className="w-5 h-5 shrink-0" />
            <div className="min-w-0">
              <h3 className="font-bold text-sm truncate">Offline Device Pairing</h3>
              <p className="text-[11px] text-emerald-100 truncate">
                Local Wi-Fi / Mobile Hotspot • Zero Internet
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              stopCamera();
              onClose();
            }}
            aria-label="Close pairing dialog"
            className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl hover:bg-white/15 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Simple Two-Mode Switcher */}
        <div className="px-4 pt-3 pb-2 border-b border-slate-200 dark:border-slate-800 grid grid-cols-2 gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              stopCamera();
              setTab('invite');
            }}
            className={`min-h-[44px] px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors ${
              tab === 'invite'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200'
            }`}
          >
            <QrCode className="w-4 h-4 shrink-0" />
            <span>Invite Device</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('join')}
            className={`min-h-[44px] px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors ${
              tab === 'join'
                ? 'bg-emerald-600 text-white shadow-sm'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200'
            }`}
          >
            <Camera className="w-4 h-4 shrink-0" />
            <span>Scan / Enter Code</span>
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="p-4 overflow-y-auto space-y-4">
          {/* ===================== TAB 1: PHONE A — INVITE ===================== */}
          {tab === 'invite' && (
            <div className="space-y-4">
              {hostConnectedPeer ? (
                <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-center space-y-3">
                  <div className="w-12 h-12 rounded-2xl bg-emerald-600 text-white flex items-center justify-center mx-auto">
                    <CheckCircle2 className="w-6 h-6" />
                  </div>
                  <div>
                    <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      Connected to {hostConnectedPeer.displayName}
                    </p>
                    <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                      {hostConnectedPeer.deviceName} is now paired offline.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      stopCamera();
                      onConnectedOpenChat(hostConnectedPeer);
                    }}
                    className="w-full min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold flex items-center justify-center gap-2"
                  >
                    <MessageSquare className="w-4 h-4" />
                    <span>Open Offline Chat</span>
                  </button>
                </div>
              ) : (
                <>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    Connect both phones to the same Wi-Fi or Mobile Hotspot. Ask your friend to tap{' '}
                    <span className="font-semibold text-slate-900 dark:text-white">
                      Scan / Enter Code
                    </span>{' '}
                    and scan this QR code or type the 8-digit pairing code.
                  </p>

                  {inviteError && (
                    <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-200 flex items-start gap-2">
                      <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div className="space-y-1.5 flex-1">
                        <p>{inviteError}</p>
                        <button
                          type="button"
                          onClick={handleGenerateInvite}
                          className="font-bold underline"
                        >
                          Try Again
                        </button>
                      </div>
                    </div>
                  )}

                  {/* QR Card */}
                  <div className="flex flex-col items-center p-4 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
                    {generatingInvite ? (
                      <div className="w-[216px] h-[216px] rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex flex-col items-center justify-center gap-2 text-slate-500 text-xs">
                        <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
                        <span>Preparing pairing code...</span>
                      </div>
                    ) : activeInvite?.status === 'cancelled' ||
                      activeInvite?.status === 'expired' ? (
                      <div className="w-[216px] h-[216px] rounded-xl bg-white dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-600 flex flex-col items-center justify-center gap-2.5 p-4 text-center">
                        <XCircle className="w-7 h-7 text-amber-500" />
                        <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                          {activeInvite.status === 'expired'
                            ? 'Pairing code expired'
                            : 'Invitation cancelled'}
                        </p>
                        <button
                          type="button"
                          onClick={handleGenerateInvite}
                          className="min-h-[40px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-bold flex items-center gap-1.5"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>New Pairing Code</span>
                        </button>
                      </div>
                    ) : qrDataUrl ? (
                      <div className="p-2.5 bg-white rounded-xl border border-slate-200 shadow-xs">
                        <img
                          src={qrDataUrl}
                          alt="WAQAS Offline Pairing QR Code"
                          className="w-[200px] h-[200px] block"
                        />
                      </div>
                    ) : (
                      <div className="w-[216px] h-[216px] rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex flex-col items-center justify-center gap-2 p-4 text-center">
                        <p className="text-xs text-slate-500">Could not render QR code.</p>
                        <button
                          type="button"
                          onClick={handleGenerateInvite}
                          className="min-h-[40px] px-3 rounded-xl bg-emerald-600 text-white text-xs font-bold"
                        >
                          Retry
                        </button>
                      </div>
                    )}

                    {/* Short 8-Digit Pairing Code */}
                    {activeInvite &&
                      activeInvite.status !== 'cancelled' &&
                      activeInvite.status !== 'expired' && (
                        <div className="w-full mt-4 pt-3 border-t border-slate-200 dark:border-slate-700 text-center space-y-1.5">
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                            My Pairing Code
                          </p>
                          <p
                            data-testid="pairing-code-value"
                            className="text-2xl sm:text-3xl font-extrabold font-mono tracking-[0.18em] text-slate-900 dark:text-white select-all tabular-nums"
                          >
                            {formatPairingCode(activeInvite.pairingCode)}
                          </p>
                          <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                            {activeInvite.status === 'connecting' ? (
                              <span className="text-emerald-600 dark:text-emerald-400 font-semibold inline-flex items-center gap-1.5">
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                Connecting to friend&apos;s device...
                              </span>
                            ) : (
                              <>
                                Waiting for device • Expires in{' '}
                                <span className="font-semibold text-slate-700 dark:text-slate-200">
                                  {formatCountdown(remainingMs)}
                                </span>
                              </>
                            )}
                          </p>
                        </div>
                      )}
                  </div>

                  {/* Host Action Buttons */}
                  {activeInvite &&
                    activeInvite.status !== 'cancelled' &&
                    activeInvite.status !== 'expired' && (
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={handleCopyCode}
                          disabled={generatingInvite}
                          className="min-h-[44px] px-3 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                        >
                          {copiedCode ? (
                            <>
                              <Check className="w-4 h-4 text-emerald-600" />
                              <span>Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-4 h-4" />
                              <span>Copy Code</span>
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={handleShareCode}
                          disabled={generatingInvite}
                          className="min-h-[44px] px-3 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                        >
                          <Share2 className="w-4 h-4" />
                          <span>Share Code</span>
                        </button>
                        <button
                          type="button"
                          onClick={handleGenerateInvite}
                          disabled={generatingInvite}
                          className="min-h-[44px] px-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                        >
                          <RefreshCw className="w-4 h-4" />
                          <span>Refresh Code</span>
                        </button>
                        <button
                          type="button"
                          onClick={handleCancelActiveInvite}
                          disabled={generatingInvite}
                          className="min-h-[44px] px-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                        >
                          <XCircle className="w-4 h-4" />
                          <span>Cancel Invitation</span>
                        </button>
                      </div>
                    )}
                </>
              )}
            </div>
          )}

          {/* ===================== TAB 2: PHONE B — SCAN / ENTER CODE ===================== */}
          {tab === 'join' && (
            <div className="space-y-4">
              {liveAcceptedPeer ? (
                <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-center space-y-3">
                  {liveAcceptedPeer.state === 'connected' ? (
                    <>
                      <div className="w-12 h-12 rounded-2xl bg-emerald-600 text-white flex items-center justify-center mx-auto">
                        <CheckCircle2 className="w-6 h-6" />
                      </div>
                      <div>
                        <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                          Connected to {liveAcceptedPeer.displayName}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Ready to chat and share media without internet.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          stopCamera();
                          onConnectedOpenChat(liveAcceptedPeer);
                        }}
                        className="w-full min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold flex items-center justify-center gap-2"
                      >
                        <MessageSquare className="w-4 h-4" />
                        <span>Open Offline Chat</span>
                      </button>
                    </>
                  ) : liveAcceptedPeer.state === 'disconnected' ? (
                    <>
                      <div className="w-12 h-12 rounded-2xl bg-amber-500 text-white flex items-center justify-center mx-auto">
                        <XCircle className="w-6 h-6" />
                      </div>
                      <div>
                        <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                          Could not finish direct connection
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Ensure both phones are on the same Wi-Fi or Hotspot and retry.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setAcceptedPeer(null);
                          setPreview(null);
                        }}
                        className="w-full min-h-[44px] rounded-xl bg-emerald-600 text-white text-sm font-bold flex items-center justify-center gap-2"
                      >
                        <RefreshCw className="w-4 h-4" />
                        <span>Retry Connection</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <Loader2 className="w-8 h-8 animate-spin text-emerald-600 mx-auto" />
                      <div>
                        <p className="text-sm font-bold text-slate-900 dark:text-slate-100">
                          Connecting to {liveAcceptedPeer.displayName}...
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                          Establishing encrypted local link on Wi-Fi / Hotspot
                        </p>
                      </div>
                    </>
                  )}
                </div>
              ) : preview ? (
                /* Step 2: Review Peer Device Name before Accepting */
                <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 space-y-4">
                  <div className="flex items-center gap-3">
                    <div className="w-12 h-12 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
                      <Smartphone className="w-6 h-6" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                        Device Found Nearby
                      </p>
                      <h4 className="text-base font-bold text-slate-900 dark:text-white truncate">
                        {preview.peer.displayName}
                      </h4>
                      <p className="text-xs text-slate-600 dark:text-slate-300 truncate">
                        {preview.peer.deviceName} (@{preview.peer.username})
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700">
                    <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span>End-to-end encrypted offline P2P session</span>
                  </div>

                  {joinError && (
                    <p className="text-xs text-rose-600 dark:text-rose-400 font-medium">
                      {joinError}
                    </p>
                  )}

                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={handleReject}
                      disabled={joinBusy}
                      className="min-h-[44px] rounded-xl bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-100 text-xs font-bold"
                    >
                      Decline
                    </button>
                    <button
                      type="button"
                      onClick={handleAccept}
                      disabled={joinBusy}
                      className="min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center justify-center gap-1.5"
                    >
                      {joinBusy ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Check className="w-4 h-4" />
                      )}
                      <span>Accept Connection</span>
                    </button>
                  </div>
                </div>
              ) : (
                /* Step 1: Scan QR or Enter 6–8 Digit Code */
                <>
                  <div className="space-y-2.5">
                    {!cameraActive ? (
                      <button
                        type="button"
                        onClick={startCameraScan}
                        className="w-full min-h-[48px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold flex items-center justify-center gap-2 shadow-sm"
                      >
                        <Camera className="w-4 h-4" />
                        <span>Scan Friend&apos;s QR Code</span>
                      </button>
                    ) : (
                      <div className="space-y-2">
                        <div className="relative rounded-xl overflow-hidden bg-black aspect-[4/3]">
                          <video
                            ref={videoRef}
                            className="w-full h-full object-cover"
                            playsInline
                            muted
                          />
                          <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                            <div className="w-44 h-44 border-2 border-emerald-400 rounded-xl" />
                          </div>
                        </div>
                        <canvas ref={canvasRef} className="hidden" />
                        <button
                          type="button"
                          onClick={stopCamera}
                          className="w-full min-h-[44px] rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-100 text-xs font-bold"
                        >
                          Stop Camera
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
                    <span>or enter pairing code</span>
                    <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
                  </div>

                  <div className="space-y-2.5">
                    <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      6–8 Digit Pairing Code
                    </label>
                    <div className="relative">
                      <KeyRound className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        inputMode="numeric"
                        value={codeInput}
                        onChange={(e) => {
                          setJoinError(null);
                          const val = e.target.value;
                          if (val.trim().startsWith('WN2:') || val.trim().startsWith('WNC1:')) {
                            setCodeInput(val);
                          } else {
                            // Keep digits and clean spacing cleanly up to 8 digits
                            const digits = normalizePairingCode(val).replace(/[^\d]/g, '').slice(0, 8);
                            setCodeInput(
                              digits.length > 4 ? `${digits.slice(0, 4)} ${digits.slice(4)}` : digits
                            );
                          }
                        }}
                        placeholder="e.g. 4829 1507"
                        className="w-full min-h-[48px] pl-10 pr-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-base font-mono font-bold tracking-widest text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      />
                    </div>

                    {joinError && (
                      <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-200 flex items-start gap-2">
                        <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                        <span>{joinError}</span>
                      </div>
                    )}

                    <button
                      type="button"
                      disabled={joinBusy || !canResolveInput}
                      onClick={() => resolveInputString(codeInput)}
                      className="w-full min-h-[46px] rounded-xl bg-slate-900 dark:bg-emerald-600 hover:opacity-95 text-white text-sm font-bold flex items-center justify-center gap-2 disabled:opacity-45"
                    >
                      {joinBusy ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Checking Code...</span>
                        </>
                      ) : (
                        <span>Find Device &amp; Connect</span>
                      )}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
