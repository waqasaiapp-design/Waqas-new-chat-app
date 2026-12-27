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
  Trash2,
  Upload,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  registerApprovedLinkedDevice,
  removeLinkedDeviceRecord,
  revokeAllOtherLinkedDevices,
  revokeLinkedDeviceRecord,
  subscribeLinkedDevices,
} from '../lib/chatService';
import { hashAppPin } from '../lib/crypto';
import {
  formatPairingApiError,
  formatPairingCodeDisplay,
  parseDevicePairingInput,
} from '../lib/devicePairingUtils';
import {
  approveOrRejectPairingQr,
  fetchOnlineDeviceIds,
  getOrCreateLocalDeviceId,
  inspectPairingCode,
  inspectScannedPairingQr,
  isPlatformBiometricAvailable,
  MAX_LINKED_DEVICES,
  PairingRequestError,
  QrPairingInspectResponse,
  revokeDeviceSessionOnServer,
  revokeOtherDevicesOnServer,
  verifyWithDeviceBiometrics,
} from '../lib/deviceService';
import { auth, formatAppError, resolveVerifiedUserSession } from '../lib/firebase';
import { Language, LinkedDeviceRecord, UserPrivateInfo, UserProfile } from '../types/chat';

interface LinkedDevicesSectionProps {
  myProfile: UserProfile;
  privateInfo: UserPrivateInfo | null;
  onNotify: (msg: string) => void;
  onError: (msg: string) => void;
  language?: Language;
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
  language = 'en',
}) => {
  const isUr = language === 'ur';

  const [devices, setDevices] = useState<LinkedDeviceRecord[]>([]);
  const [onlineIds, setOnlineIds] = useState<Set<string>>(new Set());
  const [biometricSupported, setBiometricSupported] = useState(false);

  // Link flow states: idle -> auth_gate -> scan -> confirm
  const [linkStep, setLinkStep] = useState<'idle' | 'auth_gate' | 'scan' | 'confirm'>('idle');
  const [pinInput, setPinInput] = useState('');
  const [verifyingAuth, setVerifyingAuth] = useState(false);
  const [stepError, setStepError] = useState('');

  // QR Scanner + 8-char code state
  const [scanningCamera, setScanningCamera] = useState(false);
  const [scannedRawCode, setScannedRawCode] = useState('');
  const [inspectingCode, setInspectingCode] = useState(false);
  const [inspectedTarget, setInspectedTarget] = useState<
    (QrPairingInspectResponse & { nonce?: string; code?: string }) | null
  >(null);
  const [approving, setApproving] = useState(false);
  const [pendingFirestoreDevice, setPendingFirestoreDevice] = useState<{
    deviceId: string;
    deviceName: string;
    osType: 'Android' | 'iPhone' | 'Web';
    browserName: string;
  } | null>(null);
  const [confirmUnlinkAll, setConfirmUnlinkAll] = useState(false);
  const [unlinkingAll, setUnlinkingAll] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const scanInFlightRef = useRef(false);
  const lastScanAtRef = useRef(0);
  const lastFailedRawRef = useRef('');
  const lastFailedAtRef = useRef(0);
  const inspectQrRef = useRef<(raw: string) => Promise<boolean>>(async () => false);

  const currentDeviceId = getOrCreateLocalDeviceId();

  useEffect(() => {
    isPlatformBiometricAvailable().then(setBiometricSupported);
    return subscribeLinkedDevices(myProfile.uid, setDevices);
  }, [myProfile.uid]);

  // Periodically check live connected WebSocket device IDs
  useEffect(() => {
    let active = true;
    const loadOnline = async () => {
      const ids = await fetchOnlineDeviceIds();
      if (active) setOnlineIds(new Set(ids));
    };
    void loadOnline();
    const timer = window.setInterval(loadOnline, 20_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [myProfile.uid, devices.length]);

  const stopCamera = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (videoRef.current && videoRef.current.srcObject) {
      videoRef.current.srcObject = null;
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

  // Attach MediaStream & start throttled QR scan loop (BarcodeDetector fast path + jsQR fallback)
  // Never permanently freezes on a failed scan — resumes automatically while deduping failed payloads.
  useEffect(() => {
    if (!scanningCamera || !streamRef.current) return;
    let cancelled = false;
    const stream = streamRef.current;

    type BarcodeDetectorLike = {
      detect: (source: ImageBitmapSource) => Promise<Array<{ rawValue?: string }>>;
    };
    const BarcodeDetectorCtor = (
      window as unknown as {
        BarcodeDetector?: new (opts?: { formats?: string[] }) => BarcodeDetectorLike;
      }
    ).BarcodeDetector;

    let nativeDetector: BarcodeDetectorLike | null = null;
    if (BarcodeDetectorCtor) {
      try {
        nativeDetector = new BarcodeDetectorCtor({ formats: ['qr_code'] });
      } catch {
        nativeDetector = null;
      }
    }

    const scheduleNext = () => {
      if (!cancelled && streamRef.current) {
        rafRef.current = requestAnimationFrame(scanFrame);
      }
    };

    const handleDetectedRaw = async (rawData: string) => {
      const cleaned = rawData.trim();
      if (!cleaned) {
        scheduleNext();
        return;
      }
      const now = Date.now();
      if (cleaned === lastFailedRawRef.current && now - lastFailedAtRef.current < 4000) {
        scheduleNext();
        return;
      }
      scanInFlightRef.current = true;
      try {
        const ok = await inspectQrRef.current(cleaned);
        if (ok) {
          cancelled = true;
          lastFailedRawRef.current = '';
          return;
        }
        lastFailedRawRef.current = cleaned;
        lastFailedAtRef.current = Date.now();
      } finally {
        scanInFlightRef.current = false;
      }
      scheduleNext();
    };

    const scanFrame = () => {
      if (cancelled || !streamRef.current) return;
      const video = videoRef.current;
      const canvas = canvasRef.current;
      const now = Date.now();

      if (video && video.srcObject !== stream) {
        video.srcObject = stream;
        video.play().catch(() => {});
      }

      if (
        video &&
        canvas &&
        !scanInFlightRef.current &&
        now - lastScanAtRef.current >= 140 &&
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        video.videoHeight > 0
      ) {
        lastScanAtRef.current = now;
        const maxWidth = 720;
        const scale = Math.min(1, maxWidth / video.videoWidth);
        const targetW = Math.max(1, Math.round(video.videoWidth * scale));
        const targetH = Math.max(1, Math.round(video.videoHeight * scale));
        if (canvas.width !== targetW) canvas.width = targetW;
        if (canvas.height !== targetH) canvas.height = targetH;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(video, 0, 0, targetW, targetH);

          if (nativeDetector) {
            scanInFlightRef.current = true;
            nativeDetector
              .detect(canvas)
              .then((results) => {
                if (cancelled) return;
                const hit = results.find((r) => typeof r.rawValue === 'string' && r.rawValue.trim());
                if (hit?.rawValue) {
                  void handleDetectedRaw(hit.rawValue);
                  return;
                }
                const img = ctx.getImageData(0, 0, targetW, targetH);
                const code = jsQR(img.data, img.width, img.height, {
                  inversionAttempts: 'attemptBoth',
                });
                scanInFlightRef.current = false;
                if (code?.data) {
                  void handleDetectedRaw(code.data);
                } else {
                  scheduleNext();
                }
              })
              .catch(() => {
                nativeDetector = null;
                scanInFlightRef.current = false;
                scheduleNext();
              });
            return;
          }

          const img = ctx.getImageData(0, 0, targetW, targetH);
          const code = jsQR(img.data, img.width, img.height, {
            inversionAttempts: 'attemptBoth',
          });
          if (code?.data) {
            void handleDetectedRaw(code.data);
            return;
          }
        }
      }

      scheduleNext();
    };

    rafRef.current = requestAnimationFrame(scanFrame);

    return () => {
      cancelled = true;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [scanningCamera]);

  const activeDevices = devices.filter((d) => d.status === 'active');
  const otherActiveDevices = activeDevices.filter((d) => d.deviceId !== currentDeviceId);

  const handleStartLinkDevice = async () => {
    setStepError('');
    setPinInput('');
    setScannedRawCode('');
    setInspectedTarget(null);

    if (activeDevices.length >= MAX_LINKED_DEVICES) {
      onError(
        isUr
          ? `زیادہ سے زیادہ ${MAX_LINKED_DEVICES} ڈیوائسز منسلک کی جا سکتی ہیں۔ پہلے پرانی ڈیوائس ہٹائیں۔`
          : `Maximum of ${MAX_LINKED_DEVICES} linked devices reached. Unlink an old device first.`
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

  const handleVerifyActiveSession = async () => {
    setStepError('');
    setVerifyingAuth(true);
    try {
      const user = auth.currentUser;
      if (!user) {
        throw new Error(
          isUr
            ? 'آپ اس وقت لاگ ان نہیں ہیں۔ براہ کرم دوبارہ سائن ان کریں۔'
            : 'No active signed-in session found. Please sign in again.'
        );
      }
      await user.getIdToken(true);
      const verification = await resolveVerifiedUserSession(user);
      if (!verification.verified) {
        throw new Error(
          isUr
            ? 'اکاؤنٹ کی ای میل یا فون تصدیق ضروری ہے۔'
            : 'Verified email or phone account identity is required.'
        );
      }
      setLinkStep('scan');
    } catch (err) {
      setStepError(formatAppError(err, 'auth'));
    } finally {
      setVerifyingAuth(false);
    }
  };

  const handleVerifyPinFallback = async (e: React.FormEvent) => {
    e.preventDefault();
    setStepError('');
    if (!privateInfo?.pinHash) {
      setStepError(
        isUr
          ? 'ابھی App PIN سیٹ نہیں ہے۔ بایومیٹرک استعمال کریں یا نیچے تصدیق شدہ سیشن کے ساتھ جاری رکھیں۔'
          : 'No App PIN is set yet. Use biometrics above or continue with your verified session below.'
      );
      return;
    }
    setVerifyingAuth(true);
    try {
      const candidateHash = await hashAppPin(myProfile.uid, pinInput.trim());
      if (candidateHash !== privateInfo.pinHash) {
        setStepError(isUr ? 'غلط App PIN۔' : 'Incorrect App PIN.');
        return;
      }
      setPinInput('');
      setLinkStep('scan');
    } catch {
      setStepError(isUr ? 'PIN تصدیق ناکام ہوئی۔' : 'PIN verification failed.');
    } finally {
      setVerifyingAuth(false);
    }
  };

  const parseAndInspectQrString = async (raw: string): Promise<boolean> => {
    setStepError('');
    setInspectingCode(true);
    try {
      const parsed = parseDevicePairingInput(raw);
      if (parsed.mode === 'qr' && parsed.pairId && parsed.nonce) {
        const inspected = await inspectScannedPairingQr(parsed.pairId, parsed.nonce);
        stopCamera();
        setInspectedTarget({ ...inspected, nonce: parsed.nonce });
        setLinkStep('confirm');
        return true;
      }
      if (parsed.mode === 'code' && parsed.code) {
        const inspected = await inspectPairingCode(parsed.code);
        stopCamera();
        setInspectedTarget({ ...inspected, code: parsed.code });
        setLinkStep('confirm');
        return true;
      }
      return false;
    } catch (err) {
      const host = typeof window !== 'undefined' ? window.location.hostname : undefined;
      if (err instanceof PairingRequestError) {
        setStepError(
          formatPairingApiError(err.code, err.message, isUr ? 'ur' : 'en', host)
        );
      } else {
        setStepError(
          err instanceof Error && err.message
            ? err.message
            : isUr
              ? 'غلط یا ایکسپائر شدہ QR / پیئرنگ کوڈ۔'
              : 'Invalid or expired QR / pairing code.'
        );
      }
      return false;
    } finally {
      setInspectingCode(false);
    }
  };

  inspectQrRef.current = parseAndInspectQrString;

  const startQrCamera = async () => {
    setStepError('');
    lastFailedRawRef.current = '';
    lastFailedAtRef.current = 0;
    stopCamera();
    if (!window.isSecureContext) {
      setStepError(
        isUr
          ? 'کیمرا اسکینر کے لیے محفوظ HTTPS کنکشن ضروری ہے۔ نیچے 8 ہندسوں کا کوڈ درج کریں یا اسکرین شاٹ اپ لوڈ کریں۔'
          : 'Camera scanning requires a secure HTTPS connection. Upload a QR screenshot or enter the 8-character pairing code below.'
      );
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setStepError(
        isUr
          ? 'اس براؤزر میں کیمرا دستیاب نہیں۔ QR اسکرین شاٹ اپ لوڈ کریں یا 8 ہندسوں کا کوڈ درج کریں۔'
          : 'Camera unavailable here. Upload a QR screenshot or enter the 8-character pairing code below.'
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setScanningCamera(true);
    } catch (err) {
      const errName = err instanceof Error ? err.name : '';
      if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
        setStepError(
          isUr
            ? 'اس ڈیوائس پر کیمرا نہیں ملا۔ QR اسکرین شاٹ اپ لوڈ کریں یا نیچے 8 ہندسوں کا عارضی کوڈ درج کریں۔'
            : 'No camera was detected on this device. Upload a QR screenshot or enter the 8-character pairing code below.'
        );
      } else if (errName === 'NotReadableError' || errName === 'TrackStartError') {
        setStepError(
          isUr
            ? 'کیمرا کسی اور ایپ میں استعمال ہو رہا ہے۔ دوسری ایپس بند کر کے دوبارہ کوشش کریں یا 8 ہندسوں کا کوڈ درج کریں۔'
            : 'Camera is currently in use by another app. Close other camera apps and retry, or enter the 8-character pairing code below.'
        );
      } else {
        setStepError(
          isUr
            ? 'کیمرا اجازت مسترد ہے یا دستیاب نہیں۔ براؤزر/فون سیٹنگز میں Camera Permission دیں، QR اسکرین شاٹ اپ لوڈ کریں، یا 8 ہندسوں کا عارضی کوڈ درج کریں۔'
            : 'Camera permission was denied or unavailable. Enable Camera access in your browser/phone Settings (address bar lock icon → Camera → Allow), upload a QR screenshot, or enter the 8-character pairing code below.'
        );
      }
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
      const decoded = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
      if (!decoded?.data) {
        throw new Error(
          isUr
            ? 'اس تصویر میں درست QR کوڈ نہیں ملا۔'
            : 'Could not detect a valid QR code in that image.'
        );
      }
      await parseAndInspectQrString(decoded.data);
    } catch (err) {
      setStepError(err instanceof Error ? err.message : 'Failed to decode QR image.');
    }
  };

  const handleRetryFirestoreSave = async () => {
    if (!pendingFirestoreDevice) return;
    setApproving(true);
    setStepError('');
    try {
      await registerApprovedLinkedDevice(
        myProfile.uid,
        pendingFirestoreDevice,
        MAX_LINKED_DEVICES
      );
      onNotify(
        isUr
          ? `${pendingFirestoreDevice.deviceName} (${pendingFirestoreDevice.browserName}) کامیابی سے لنک ہو گئی!`
          : `${pendingFirestoreDevice.deviceName} (${pendingFirestoreDevice.browserName}) approved and linked!`
      );
      setPendingFirestoreDevice(null);
      setLinkStep('idle');
      setInspectedTarget(null);
      setScannedRawCode('');
    } catch (err) {
      setStepError(formatAppError(err, 'firestore'));
    } finally {
      setApproving(false);
    }
  };

  const handleDecision = async (action: 'approve' | 'reject') => {
    if (!inspectedTarget) return;
    setApproving(true);
    setStepError('');

    const rawRequestedId = inspectedTarget.requestedDeviceId || '';
    const canReuseId =
      /^[a-zA-Z0-9_-]{6,64}$/.test(rawRequestedId) && rawRequestedId !== currentDeviceId;
    const targetDeviceId = canReuseId
      ? rawRequestedId
      : `dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;

    const otherActiveCount = activeDevices.filter((d) => d.deviceId !== targetDeviceId).length;
    if (action === 'approve' && otherActiveCount >= MAX_LINKED_DEVICES) {
      setStepError(
        isUr
          ? `زیادہ سے زیادہ ${MAX_LINKED_DEVICES} ڈیوائسز منسلک کی جا سکتی ہیں۔ پہلے پرانی ڈیوائس ہٹائیں۔`
          : `Device limit reached (${MAX_LINKED_DEVICES} linked devices max). Remove an existing device first.`
      );
      setApproving(false);
      return;
    }

    const newDeviceMeta = {
      deviceId: targetDeviceId,
      deviceName: inspectedTarget.deviceName,
      osType: inspectedTarget.osType,
      browserName: inspectedTarget.browserName,
    };

    let res: Awaited<ReturnType<typeof approveOrRejectPairingQr>>;
    try {
      res = await approveOrRejectPairingQr({
        pairId: inspectedTarget.pairId,
        nonce: inspectedTarget.nonce,
        code: inspectedTarget.code,
        deviceId: newDeviceMeta.deviceId,
        ownerDeviceId: currentDeviceId,
        action,
      });
    } catch (err) {
      const host = typeof window !== 'undefined' ? window.location.hostname : undefined;
      if (err instanceof PairingRequestError) {
        setStepError(formatPairingApiError(err.code, err.message, isUr ? 'ur' : 'en', host));
      } else {
        setStepError(err instanceof Error ? err.message : 'Could not process pairing approval.');
      }
      setApproving(false);
      return;
    }
    if (res.deviceId && /^[a-zA-Z0-9_-]{6,64}$/.test(res.deviceId)) {
      newDeviceMeta.deviceId = res.deviceId;
    }

    if (action === 'approve' && res.status === 'approved') {
      try {
        await registerApprovedLinkedDevice(myProfile.uid, newDeviceMeta, MAX_LINKED_DEVICES);
        setPendingFirestoreDevice(null);
        onNotify(
          isUr
            ? `${inspectedTarget.deviceName} (${inspectedTarget.browserName}) کامیابی سے لنک ہو گئی!`
            : `${inspectedTarget.deviceName} (${inspectedTarget.browserName}) approved and linked!`
        );
        setLinkStep('idle');
        setInspectedTarget(null);
        setScannedRawCode('');
      } catch (err) {
        setPendingFirestoreDevice(newDeviceMeta);
        setStepError(
          isUr
            ? `سرور پر منظوری مکمل ہو گئی لیکن ڈیوائس فہرست محفوظ نہیں ہو سکی: ${formatAppError(err, 'firestore')}`
            : `Server approval succeeded, but saving to your device list failed: ${formatAppError(err, 'firestore')}`
        );
      } finally {
        setApproving(false);
      }
      return;
    }

    onNotify(isUr ? 'ڈیوائس لنک کی درخواست مسترد کر دی گئی۔' : 'Device link request rejected.');
    setPendingFirestoreDevice(null);
    setLinkStep('idle');
    setInspectedTarget(null);
    setScannedRawCode('');
    setApproving(false);
  };

  // Remote log out / unlink: marks status='revoked' in Firestore so even offline devices sign out on reconnect
  const handleUnlinkDevice = async (dev: LinkedDeviceRecord) => {
    try {
      await revokeLinkedDeviceRecord(myProfile.uid, dev.deviceId);
      await revokeDeviceSessionOnServer(dev.deviceId);
      setOnlineIds((prev) => {
        const next = new Set(prev);
        next.delete(dev.deviceId);
        return next;
      });
      onNotify(
        isUr
          ? `${dev.deviceName} کا سیشن منقطع کر دیا گیا۔`
          : `${dev.deviceName} was unlinked and logged out remotely.`
      );
    } catch (err) {
      onError(formatAppError(err, 'firestore'));
    }
  };

  // Cleanly remove an already-revoked entry from history list
  const handleRemoveRevokedEntry = async (dev: LinkedDeviceRecord) => {
    try {
      await removeLinkedDeviceRecord(myProfile.uid, dev.deviceId);
      onNotify(
        isUr
          ? `${dev.deviceName} فہرست سے ہٹا دی گئی۔`
          : `Removed ${dev.deviceName} from linked devices list.`
      );
    } catch (err) {
      onError(formatAppError(err, 'firestore'));
    }
  };

  const handleUnlinkAllOtherDevices = async () => {
    setUnlinkingAll(true);
    try {
      const revokedIds = await revokeAllOtherLinkedDevices(myProfile.uid, currentDeviceId);
      await revokeOtherDevicesOnServer(currentDeviceId, revokedIds);
      setOnlineIds(new Set([currentDeviceId]));
      setConfirmUnlinkAll(false);
      onNotify(
        isUr
          ? `باقی تمام ${revokedIds.length} ڈیوائسز لاگ آؤٹ کر دی گئیں۔`
          : `Unlinked and logged out ${revokedIds.length} other device(s).`
      );
    } catch (err) {
      onError(formatAppError(err, 'firestore'));
    } finally {
      setUnlinkingAll(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="font-display font-bold text-base">
            {isUr ? 'منسلک آلات (Linked Devices)' : 'Linked Devices'}
          </h3>
          <p className="text-xs text-slate-500">
            {isUr
              ? `ایک اکاؤنٹ بیک وقت ${MAX_LINKED_DEVICES} ڈیوائسز پر استعمال کریں (${activeDevices.length}/${MAX_LINKED_DEVICES} فعال)`
              : `Use WAQAS CHAT across up to ${MAX_LINKED_DEVICES} devices (${activeDevices.length}/${MAX_LINKED_DEVICES} active)`}
          </p>
        </div>
        {linkStep === 'idle' && (
          <div className="flex items-center gap-2 flex-wrap">
            {otherActiveDevices.length > 0 && !confirmUnlinkAll && (
              <button
                type="button"
                onClick={() => setConfirmUnlinkAll(true)}
                className="px-3 py-2 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-xs font-semibold flex items-center gap-1.5"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>{isUr ? 'باقی سب ہٹائیں' : 'Unlink All Others'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleStartLinkDevice}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm"
            >
              <QrCode className="w-4 h-4" />
              <span>{isUr ? 'نئی ڈیوائس جوڑیں' : 'Link a Device'}</span>
            </button>
          </div>
        )}
      </div>

      {/* Inline confirmation for Unlink All Other Devices (never window.confirm) */}
      {confirmUnlinkAll && (
        <div className="p-4 rounded-2xl border border-rose-200 dark:border-rose-900 bg-rose-50/70 dark:bg-rose-950/20 flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-rose-800 dark:text-rose-300 font-medium">
            {isUr
              ? `کیا آپ باقی تمام ${otherActiveDevices.length} منسلک ڈیوائسز کو فوری لاگ آؤٹ کرنا چاہتے ہیں؟`
              : `Remotely log out and unlink all ${otherActiveDevices.length} other active device(s)?`}
          </p>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={unlinkingAll}
              onClick={handleUnlinkAllOtherDevices}
              className="px-3.5 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold"
            >
              {unlinkingAll
                ? isUr
                  ? 'لاگ آؤٹ ہو رہا ہے...'
                  : 'Logging out...'
                : isUr
                  ? 'جی ہاں، لاگ آؤٹ کریں'
                  : 'Confirm Log Out All'}
            </button>
            <button
              type="button"
              disabled={unlinkingAll}
              onClick={() => setConfirmUnlinkAll(false)}
              className="px-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-medium"
            >
              {isUr ? 'منسوخ' : 'Cancel'}
            </button>
          </div>
        </div>
      )}

      {/* Step 1: OS Biometric / PIN Verification */}
      {linkStep === 'auth_gate' && (
        <div className="p-4 rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-[#0B141A] space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Fingerprint className="w-5 h-5 text-emerald-600" />
              <p className="text-sm font-bold">
                {isUr ? 'ڈیوائس جوڑنے سے پہلے تصدیق' : 'Verify Identity Before Linking'}
              </p>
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
              ? isUr
                ? 'فنگر پرنٹ / Face ID کے ذریعے تصدیق کریں یا اپنا App PIN درج کریں۔'
                : 'Complete Fingerprint / Face ID / device unlock via WebAuthn, or use your App PIN fallback.'
              : isUr
                ? 'اس براؤزر میں بایومیٹرک دستیاب نہیں، اپنا WAQAS CHAT App PIN درج کریں۔'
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
              <span>
                {verifyingAuth
                  ? isUr
                    ? 'بایومیٹرک کا انتظار...'
                    : 'Waiting for OS Biometrics...'
                  : isUr
                    ? 'بایومیٹرک سے تصدیق کریں'
                    : 'Authenticate with Biometrics'}
              </span>
            </button>
          )}

          {!privateInfo?.pinHash ? (
            <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {isUr
                  ? 'اگر اس براؤزر میں بایومیٹرک کام نہ کرے اور App PIN سیٹ نہ ہو، تو اپنے فعال تصدیق شدہ Firebase سیشن کی دوبارہ تصدیق کر کے آگے بڑھیں۔'
                  : 'No App PIN is configured on this account. If biometrics are unavailable here, re-verify your active Firebase session to continue (you can also set an App PIN in Settings → Security).'}
              </p>
              <button
                type="button"
                disabled={verifyingAuth}
                onClick={handleVerifyActiveSession}
                className="w-full py-2.5 rounded-xl border border-emerald-600 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 text-xs font-semibold flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <ShieldCheck className="w-4 h-4" />
                <span>
                  {verifyingAuth
                    ? isUr
                      ? 'سیشن کی تصدیق ہو رہی ہے...'
                      : 'Verifying Active Session...'
                    : isUr
                      ? 'تصدیق شدہ سیشن کے ساتھ جاری رکھیں'
                      : 'Continue with Verified Session'}
                </span>
              </button>
            </div>
          ) : (
            <form
              onSubmit={handleVerifyPinFallback}
              className="flex gap-2 pt-2 border-t border-slate-200 dark:border-slate-800"
            >
              <div className="relative flex-1">
                <KeyRound className="w-4 h-4 text-slate-400 absolute top-2.5 left-3" />
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  value={pinInput}
                  onChange={(e) => setPinInput(e.target.value.replace(/[^0-9]/g, ''))}
                  placeholder={isUr ? '4-6 ہندسوں کا App PIN' : 'Enter 4-6 digit App PIN'}
                  className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs"
                />
              </div>
              <button
                type="submit"
                disabled={verifyingAuth}
                className="px-4 py-2 rounded-xl border border-emerald-600 text-emerald-700 dark:text-emerald-400 text-xs font-semibold disabled:opacity-50"
              >
                {isUr ? 'تصدیق' : 'Verify PIN'}
              </button>
            </form>
          )}
        </div>
      )}

      {/* Step 2: QR Scanner + 8-Char Pairing Code */}
      {linkStep === 'scan' && (
        <div className="p-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B141A] space-y-4">
          <div className="flex items-center justify-between">
            <p className="text-sm font-bold flex items-center gap-2">
              <Camera className="w-4 h-4 text-emerald-600" />
              {isUr ? 'نئی ڈیوائس پر QR اسکین کریں' : 'Scan QR Code on New Device'}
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

          <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
            {isUr ? (
              <>
                دوسرے فون پر سائن ان اسکرین کھولیں اور <strong>موجودہ اکاؤنٹ جوڑیں (Link Existing Account)</strong> دبائیں تاکہ QR کوڈ اور 8 ہندسوں کا کوڈ ظاہر ہو، پھر یہاں سے اسکین کریں۔
              </>
            ) : (
              <>
                On the second phone, open the Sign In screen and tap <strong>Link Existing Account</strong> to display its QR code and 8-character code, then scan it here.
              </>
            )}
          </p>

          {stepError && (
            <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 leading-relaxed">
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
                className="w-full py-2.5 bg-slate-800 text-white text-xs font-medium"
              >
                {isUr ? 'کیمرا بند کریں' : 'Stop Camera'}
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
                <span>{isUr ? 'QR کیمرا کھولیں' : 'Open QR Camera'}</span>
              </button>
              <label className="py-2.5 px-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800 text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer">
                <Upload className="w-4 h-4 text-emerald-600" />
                <span>{isUr ? 'QR اسکرین شاٹ اپ لوڈ' : 'Upload QR Screenshot'}</span>
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={handleQrImageUpload}
                />
              </label>
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!inspectingCode && scannedRawCode.trim()) {
                void parseAndInspectQrString(scannedRawCode);
              }
            }}
            className="space-y-1.5"
          >
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400">
              {isUr
                ? 'یا نئی ڈیوائس کا 8 ہندسوں کا عارضی کوڈ (جیسے K7M9-P2QX) درج کریں:'
                : 'Or enter the 8-character temporary pairing code (e.g. K7M9-P2QX):'}
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                value={scannedRawCode}
                onChange={(e) => {
                  const val = e.target.value;
                  const trimmed = val.trim();
                  if (
                    trimmed.startsWith('{') ||
                    trimmed.startsWith('http://') ||
                    trimmed.startsWith('https://') ||
                    trimmed.includes('pairId=')
                  ) {
                    setScannedRawCode(val);
                  } else {
                    setScannedRawCode(formatPairingCodeDisplay(val));
                  }
                }}
                placeholder="ABCD-EFGH"
                className="flex-1 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs font-mono tracking-wider"
              />
              <button
                type="submit"
                disabled={inspectingCode || !scannedRawCode.trim()}
                className="px-3.5 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold disabled:opacity-50"
              >
                {inspectingCode ? '...' : isUr ? 'جانچیں' : 'Verify'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Step 3: Confirmation Screen with New Device Name & Type */}
      {linkStep === 'confirm' && inspectedTarget && (
        <div className="p-4 rounded-2xl border border-amber-200 dark:border-amber-900 bg-amber-50/50 dark:bg-amber-950/20 space-y-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
            <div className="space-y-1 flex-1 min-w-0">
              <p className="text-sm font-bold">
                {isUr ? 'کیا اس ڈیوائس کو لنک کرنے کی اجازت دیں؟' : 'Approve Device Linking?'}
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {isUr
                  ? 'تصدیق کریں کہ یہ آپ کی اپنی ڈیوائس ہے:'
                  : 'Verify this is your device before granting access to your chats and contacts:'}
              </p>
              <div className="p-3 rounded-xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 text-xs space-y-1 mt-2">
                <p>
                  <strong>{isUr ? 'ڈیوائس کا نام:' : 'Device Name:'}</strong>{' '}
                  {inspectedTarget.deviceName}
                </p>
                <p>
                  <strong>{isUr ? 'سسٹم / براؤزر:' : 'Platform / Browser:'}</strong>{' '}
                  {inspectedTarget.browserName}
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
            {pendingFirestoreDevice ? (
              <button
                type="button"
                disabled={approving}
                onClick={handleRetryFirestoreSave}
                className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  {approving
                    ? isUr
                      ? 'محفوظ ہو رہا ہے...'
                      : 'Saving...'
                    : isUr
                      ? 'ڈیوائس فہرست میں دوبارہ محفوظ کریں'
                      : 'Retry Saving Device Record'}
                </span>
              </button>
            ) : (
              <button
                type="button"
                disabled={approving}
                onClick={() => handleDecision('approve')}
                className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>
                  {approving
                    ? isUr
                      ? 'منظوری ہو رہی ہے...'
                      : 'Approving...'
                    : isUr
                      ? 'منظور اور لنک کریں'
                      : 'Approve & Link Device'}
                </span>
              </button>
            )}
            <button
              type="button"
              disabled={approving}
              onClick={() => {
                setPendingFirestoreDevice(null);
                if (pendingFirestoreDevice) {
                  setLinkStep('idle');
                  setInspectedTarget(null);
                  setScannedRawCode('');
                } else {
                  void handleDecision('reject');
                }
              }}
              className="px-4 py-2.5 rounded-xl border border-rose-200 dark:border-rose-800 text-rose-600 text-xs font-semibold"
            >
              {pendingFirestoreDevice
                ? isUr
                  ? 'بند کریں'
                  : 'Close'
                : isUr
                  ? 'مسترد'
                  : 'Reject'}
            </button>
          </div>
        </div>
      )}

      {/* Active & Revoked Devices List */}
      <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
        {devices.length === 0 ? (
          <p className="p-4 text-xs text-slate-500">
            {isUr
              ? 'ابھی کوئی منسلک ڈیوائس ریکارڈ نہیں ہے۔'
              : 'No registered device records yet. Refresh or sign in again to register this device.'}
          </p>
        ) : (
          devices.map((dev) => {
            const isThisDevice = dev.deviceId === currentDeviceId;
            const isRevoked = dev.status === 'revoked';
            const isOnline = !isRevoked && (isThisDevice || onlineIds.has(dev.deviceId));
            return (
              <div
                key={dev.deviceId}
                className="p-3.5 flex flex-wrap items-center justify-between gap-3 bg-white dark:bg-[#111B21]"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                      isRevoked
                        ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-500'
                        : 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                    }`}
                  >
                    {dev.osType === 'Web' ? (
                      <Laptop className="w-5 h-5" />
                    ) : (
                      <Smartphone className="w-5 h-5" />
                    )}
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-xs font-bold truncate">{dev.deviceName}</p>
                      <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400">
                        {dev.browserName || dev.osType}
                      </span>
                      {isThisDevice && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 text-[10px] font-semibold">
                          {isUr ? 'یہ ڈیوائس' : 'This device'}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] flex items-center gap-1.5 flex-wrap text-slate-500">
                      {isRevoked ? (
                        <span className="text-rose-600 dark:text-rose-400 font-semibold">
                          {isUr ? 'منقطع / لاگ آؤٹ' : 'Revoked / Logged out'}
                        </span>
                      ) : isOnline ? (
                        <span className="text-emerald-600 dark:text-emerald-400 font-semibold inline-flex items-center gap-1">
                          <Wifi className="w-3 h-3" />
                          {isUr ? 'آن لائن' : 'Connected'}
                        </span>
                      ) : (
                        <span className="text-slate-500 inline-flex items-center gap-1">
                          <WifiOff className="w-3 h-3" />
                          {isUr ? 'آف لائن' : 'Offline'}
                        </span>
                      )}
                      <span>·</span>
                      <span>
                        {isUr ? 'آخری فعال:' : 'Last active:'}{' '}
                        {formatDeviceTimestamp(dev.lastActiveAt)}
                      </span>
                      <span>·</span>
                      <span>
                        {isUr ? 'لنک کی تاریخ:' : 'Linked:'} {formatDeviceTimestamp(dev.linkedAt)}
                      </span>
                    </p>
                  </div>
                </div>

                {!isThisDevice && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!isRevoked ? (
                      <button
                        type="button"
                        onClick={() => handleUnlinkDevice(dev)}
                        className="px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 text-xs font-medium flex items-center gap-1"
                      >
                        <LogOut className="w-3.5 h-3.5" />
                        <span>{isUr ? 'ان لنک / لاگ آؤٹ' : 'Log Out'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleRemoveRevokedEntry(dev)}
                        className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium flex items-center gap-1"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>{isUr ? 'فہرست سے ہٹائیں' : 'Remove'}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className="p-3 rounded-xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 space-y-1">
        <p className="font-semibold flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
          {isUr ? 'ملٹی ڈیوائس سیکیورٹی' : 'Multi-Device Security'}
        </p>
        <p>
          {isUr
            ? 'ہر QR کوڈ اور عارضی کوڈ ٹھیک 120 سیکنڈ بعد خودکار ختم ہو جاتا ہے، صرف ایک بار استعمال ہوتا ہے، اور سرور پر SHA-256 ہیش کی صورت میں محفوظ رہتا ہے۔ کسی ڈیوائس کو ان لنک کرنے پر اس کا سیشن فوراً ختم ہو جاتا ہے۔'
            : 'QR codes and 8-character pairing codes expire after exactly 120 seconds, are strictly single-use, and are stored as SHA-256 hashes server-side. Unlinking a device immediately kicks live sessions and blocks offline devices on reconnect.'}
        </p>
      </div>
    </div>
  );
};
