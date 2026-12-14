import React, { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Fingerprint,
  KeyRound,
  Laptop,
  LogOut,
  QrCode,
  ShieldCheck,
  Smartphone,
  Upload,
  X,
} from 'lucide-react';
import {
  registerApprovedLinkedDevice,
  removeLinkedDeviceRecord,
  revokeLinkedDeviceRecord,
  subscribeLinkedDevices,
} from '../lib/chatService';
import { hashAppPin } from '../lib/crypto';
import {
  approveOrRejectPairingQr,
  getOrCreateLocalDeviceId,
  inspectScannedPairingQr,
  isPlatformBiometricAvailable,
  MAX_LINKED_DEVICES,
  QrPairingInspectResponse,
  revokeDeviceSessionOnServer,
  verifyWithDeviceBiometrics,
} from '../lib/deviceService';
import { formatAppError } from '../lib/firebase';
import { LinkedDeviceRecord, UserPrivateInfo, UserProfile } from '../types/chat';

interface LinkedDevicesSectionProps {
  myProfile: UserProfile;
  privateInfo: UserPrivateInfo | null;
  onNotify: (msg: string) => void;
  onError: (msg: string) => void;
}

function formatDeviceTimestamp(ts: unknown): string {
  if (!ts) return 'Just now';
  const d =
    typeof (ts as { toDate?: () => Date })?.toDate === 'function'
      ? (ts as { toDate: () => Date }).toDate()
      : new Date(ts as string | number);
  if (Number.isNaN(d.getTime())) return 'Active';
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const LinkedDevicesSection: React.FC<LinkedDevicesSectionProps> = ({
  myProfile,
  privateInfo,
  onNotify,
  onError,
}) => {
  const [devices, setDevices] = useState<LinkedDeviceRecord[]>([]);
  const [biometricSupported, setBiometricSupported] = useState(false);

  // Link flow states: idle -> auth_gate -> scan -> confirm
  const [linkStep, setLinkStep] = useState<'idle' | 'auth_gate' | 'scan' | 'confirm'>('idle');
  const [pinInput, setPinInput] = useState('');
  const [verifyingAuth, setVerifyingAuth] = useState(false);
  const [stepError, setStepError] = useState('');

  // QR Scanner state
  const [scanningCamera, setScanningCamera] = useState(false);
  const [scannedRawCode, setScannedRawCode] = useState('');
  const [inspectedTarget, setInspectedTarget] = useState<
    (QrPairingInspectResponse & { nonce: string }) | null
  >(null);
  const [approving, setApproving] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);

  const currentDeviceId = getOrCreateLocalDeviceId();

  useEffect(() => {
    isPlatformBiometricAvailable().then(setBiometricSupported);
    return subscribeLinkedDevices(myProfile.uid, setDevices);
  }, [myProfile.uid]);

  const stopCamera = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((tr) => tr.stop());
      streamRef.current = null;
    }
    setScanningCamera(false);
  };

  useEffect(() => {
    return () => stopCamera();
  }, []);

  const activeDevices = devices.filter((d) => d.status === 'active');

  const handleStartLinkDevice = async () => {
    setStepError('');
    setPinInput('');
    setScannedRawCode('');
    setInspectedTarget(null);

    if (activeDevices.length >= MAX_LINKED_DEVICES) {
      onError(
        `Maximum of ${MAX_LINKED_DEVICES} linked devices reached. Remove an old device first.`
      );
      return;
    }

    setLinkStep('auth_gate');

    if (biometricSupported) {
      setVerifyingAuth(true);
      try {
        await verifyWithDeviceBiometrics(myProfile.uid, myProfile.fullName);
        setLinkStep('scan');
      } catch (err) {
        setStepError(err instanceof Error ? err.message : 'Biometric authentication failed.');
      } finally {
        setVerifyingAuth(false);
      }
    }
  };

  const handleVerifyPinFallback = async (e: React.FormEvent) => {
    e.preventDefault();
    setStepError('');
    if (!privateInfo?.pinHash) {
      setStepError(
        'No App PIN is set yet and device biometrics were unavailable. Set a PIN in Settings → Security first.'
      );
      return;
    }
    setVerifyingAuth(true);
    try {
      const candidateHash = await hashAppPin(myProfile.uid, pinInput.trim());
      if (candidateHash !== privateInfo.pinHash) {
        setStepError('Incorrect App PIN.');
        return;
      }
      setPinInput('');
      setLinkStep('scan');
    } catch {
      setStepError('PIN verification failed.');
    } finally {
      setVerifyingAuth(false);
    }
  };

  const parseAndInspectQrString = async (raw: string) => {
    setStepError('');
    try {
      const parsed = JSON.parse(raw.trim()) as {
        type?: string;
        pairId?: string;
        nonce?: string;
      };
      if (parsed.type !== 'waqas-device-link' || !parsed.pairId || !parsed.nonce) {
        throw new Error('This QR code is not a valid WAQAS CHAT device pairing code.');
      }
      const inspected = await inspectScannedPairingQr(parsed.pairId, parsed.nonce);
      stopCamera();
      setInspectedTarget({ ...inspected, nonce: parsed.nonce });
      setLinkStep('confirm');
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Invalid QR code.');
    }
  };

  const startQrCamera = async () => {
    setStepError('');
    stopCamera();
    if (!navigator.mediaDevices?.getUserMedia) {
      setStepError('Camera unavailable here. Upload a QR screenshot or paste the pairing code.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
        audio: false,
      });
      streamRef.current = stream;
      setScanningCamera(true);

      const scanFrame = () => {
        const video = videoRef.current;
        const canvas = canvasRef.current;
        if (!video || !canvas || !streamRef.current) return;
        if (video.srcObject !== stream) {
          video.srcObject = stream;
          video.play().catch(() => {});
        }
        if (video.readyState >= 2 && video.videoWidth > 0) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
            if (code?.data) {
              parseAndInspectQrString(code.data);
              return;
            }
          }
        }
        rafRef.current = requestAnimationFrame(scanFrame);
      };
      rafRef.current = requestAnimationFrame(scanFrame);
    } catch {
      setStepError('Camera permission denied. Upload a QR image or paste the pairing payload.');
      stopCamera();
    }
  };

  const handleQrImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setStepError('');
    try {
      const bitmap = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable.');
      ctx.drawImage(bitmap, 0, 0);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = jsQR(img.data, img.width, img.height);
      if (!decoded?.data) {
        throw new Error('Could not detect a valid QR code in that image.');
      }
      await parseAndInspectQrString(decoded.data);
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Failed to decode QR image.');
    }
  };

  const handleDecision = async (action: 'approve' | 'reject') => {
    if (!inspectedTarget) return;
    setApproving(true);
    setStepError('');
    try {
      const newDeviceId = `dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const res = await approveOrRejectPairingQr({
        pairId: inspectedTarget.pairId,
        nonce: inspectedTarget.nonce,
        deviceId: newDeviceId,
        action,
      });
      if (action === 'approve' && res.status === 'approved') {
        await registerApprovedLinkedDevice(
          myProfile.uid,
          {
            deviceId: newDeviceId,
            deviceName: inspectedTarget.deviceName,
            osType: inspectedTarget.osType,
            browserName: inspectedTarget.browserName,
          },
          MAX_LINKED_DEVICES
        );
        onNotify(
          `${inspectedTarget.deviceName} (${inspectedTarget.osType}) approved and registered!`
        );
      } else {
        onNotify('Device link request rejected.');
      }
      setLinkStep('idle');
      setInspectedTarget(null);
    } catch (err) {
      setStepError(formatAppError(err, 'firestore'));
    } finally {
      setApproving(false);
    }
  };

  const handleRevokeDevice = async (dev: LinkedDeviceRecord) => {
    try {
      await revokeLinkedDeviceRecord(myProfile.uid, dev.deviceId);
      await revokeDeviceSessionOnServer(dev.deviceId);
      await removeLinkedDeviceRecord(myProfile.uid, dev.deviceId);
      onNotify(`Removed ${dev.deviceName} and revoked its active session.`);
    } catch (err) {
      onError(formatAppError(err, 'firestore'));
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="font-display font-bold text-base">Linked Devices</h3>
          <p className="text-xs text-slate-500">
            Use WAQAS CHAT across up to {MAX_LINKED_DEVICES} devices ({activeDevices.length}/
            {MAX_LINKED_DEVICES} active)
          </p>
        </div>
        {linkStep === 'idle' && (
          <button
            type="button"
            onClick={handleStartLinkDevice}
            className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm"
          >
            <QrCode className="w-4 h-4" />
            <span>Link a Device</span>
          </button>
        )}
      </div>

      {/* Step 1: OS Biometric / PIN Verification */}
      {linkStep === 'auth_gate' && (
        <div className="p-4 rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-[#0B141A] space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Fingerprint className="w-5 h-5 text-emerald-600" />
              <p className="text-sm font-bold">Verify Identity Before Linking</p>
            </div>
            <button
              type="button"
              onClick={() => setLinkStep('idle')}
              className="p-1 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <p className="text-xs text-slate-600 dark:text-slate-300">
            {biometricSupported
              ? 'Complete Fingerprint / Face ID / device unlock via WebAuthn, or use your App PIN fallback.'
              : 'Device biometrics are unavailable in this browser. Verify using your WAQAS CHAT App PIN.'}
          </p>

          {stepError && (
            <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
              {stepError}
            </div>
          )}

          {biometricSupported && (
            <button
              type="button"
              disabled={verifyingAuth}
              onClick={handleStartLinkDevice}
              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-2"
            >
              <Fingerprint className="w-4 h-4" />
              <span>{verifyingAuth ? 'Waiting for OS Biometrics...' : 'Authenticate with Biometrics'}</span>
            </button>
          )}

          <form onSubmit={handleVerifyPinFallback} className="flex gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
            <div className="relative flex-1">
              <KeyRound className="w-4 h-4 text-slate-400 absolute top-2.5 left-3" />
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={pinInput}
                onChange={(e) => setPinInput(e.target.value.replace(/[^0-9]/g, ''))}
                placeholder={privateInfo?.pinHash ? 'Enter 4-6 digit App PIN' : 'Set App PIN in Security tab'}
                className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs"
              />
            </div>
            <button
              type="submit"
              disabled={verifyingAuth || !privateInfo?.pinHash}
              className="px-4 py-2 rounded-xl border border-emerald-600 text-emerald-700 dark:text-emerald-400 text-xs font-semibold disabled:opacity-50"
            >
              Verify PIN
            </button>
          </form>
        </div>
      )}

      {/* Step 2: QR Scanner */}
      {linkStep === 'scan' && (
        <div className="p-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B141A] space-y-4">
          <div className="flex items-center justify-between">
            <p className="text-sm font-bold flex items-center gap-2">
              <Camera className="w-4 h-4 text-emerald-600" />
              Scan QR Code on New Device
            </p>
            <button
              type="button"
              onClick={() => {
                stopCamera();
                setLinkStep('idle');
              }}
              className="p-1 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {stepError && (
            <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
              {stepError}
            </div>
          )}

          {scanningCamera ? (
            <div className="relative rounded-xl overflow-hidden bg-black">
              <video ref={videoRef} playsInline muted className="w-full max-h-64 object-cover" />
              <canvas ref={canvasRef} className="hidden" />
              <button
                type="button"
                onClick={stopCamera}
                className="mt-2 w-full py-2 bg-slate-800 text-white text-xs font-medium"
              >
                Stop Camera
              </button>
            </div>
          ) : (
            <div className="grid sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={startQrCamera}
                className="py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                <Camera className="w-4 h-4" />
                <span>Open QR Camera</span>
              </button>
              <label className="py-2.5 px-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800 text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer">
                <Upload className="w-4 h-4 text-emerald-600" />
                <span>Upload QR Screenshot</span>
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={handleQrImageUpload}
                />
              </label>
            </div>
          )}

          <div className="flex gap-2">
            <input
              type="text"
              value={scannedRawCode}
              onChange={(e) => setScannedRawCode(e.target.value)}
              placeholder='Or paste pairing JSON payload from new device...'
              className="flex-1 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs font-mono"
            />
            <button
              type="button"
              onClick={() => parseAndInspectQrString(scannedRawCode)}
              disabled={!scannedRawCode.trim()}
              className="px-3.5 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold disabled:opacity-50"
            >
              Inspect
            </button>
          </div>
        </div>
      )}

      {/* Step 3: Confirmation Screen with New Device Name & Type */}
      {linkStep === 'confirm' && inspectedTarget && (
        <div className="p-4 rounded-2xl border border-amber-200 dark:border-amber-900 bg-amber-50/50 dark:bg-amber-950/20 space-y-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="text-sm font-bold">Approve Device Linking?</p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Verify this is your device before granting access to your chats and contacts:
              </p>
              <div className="p-3 rounded-xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 text-xs space-y-1 mt-2">
                <p>
                  <strong>Device Name:</strong> {inspectedTarget.deviceName}
                </p>
                <p>
                  <strong>Platform / Type:</strong> {inspectedTarget.osType} · {inspectedTarget.browserName}
                </p>
              </div>
            </div>
          </div>

          {stepError && (
            <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
              {stepError}
            </div>
          )}

          <div className="flex gap-2">
            <button
              type="button"
              disabled={approving}
              onClick={() => handleDecision('approve')}
              className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>{approving ? 'Approving...' : 'Approve & Link Device'}</span>
            </button>
            <button
              type="button"
              disabled={approving}
              onClick={() => handleDecision('reject')}
              className="px-4 py-2.5 rounded-xl border border-rose-200 dark:border-rose-800 text-rose-600 text-xs font-semibold"
            >
              Reject
            </button>
          </div>
        </div>
      )}

      {/* Active Devices List */}
      <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
        {devices.length === 0 ? (
          <p className="p-4 text-xs text-slate-500">
            No registered device records yet. Refresh or sign in again to register this device.
          </p>
        ) : (
          devices.map((dev) => {
            const isThisDevice = dev.deviceId === currentDeviceId;
            return (
              <div
                key={dev.deviceId}
                className="p-3.5 flex items-center justify-between gap-3 bg-white dark:bg-[#111B21]"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
                    {dev.osType === 'Web' ? (
                      <Laptop className="w-5 h-5" />
                    ) : (
                      <Smartphone className="w-5 h-5" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-xs font-bold truncate">{dev.deviceName}</p>
                      <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-medium">
                        {dev.osType}
                      </span>
                      {isThisDevice && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold">
                          This device
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-500 truncate">
                      {dev.status === 'active' ? 'Active' : 'Revoked'} · Last active:{' '}
                      {formatDeviceTimestamp(dev.lastActiveAt)} · Linked:{' '}
                      {formatDeviceTimestamp(dev.linkedAt)}
                    </p>
                  </div>
                </div>

                {!isThisDevice && (
                  <button
                    type="button"
                    onClick={() => handleRevokeDevice(dev)}
                    className="px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-xs font-medium flex items-center gap-1 shrink-0"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Remove</span>
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className="p-3 rounded-xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 space-y-1">
        <p className="font-semibold flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
          Multi-Device Security & Platform Notes
        </p>
        <p>
          QR codes expire after 2 minutes, are strictly single-use, and never contain passwords,
          tokens, or private keys. Fingerprint/Face unlock uses standard WebAuthn biometrics and is
          never stored in Firebase.
        </p>
      </div>
    </div>
  );
};
