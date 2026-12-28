export const DEVICE_PAIRING_TTL_SECONDS = 120;
export const DEVICE_PAIRING_TTL_MS = DEVICE_PAIRING_TTL_SECONDS * 1000;

export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export type PairingApiErrorCode =
  | 'NOT_FOUND'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'ALREADY_USED'
  | 'PROCESSING'
  | 'INVALID_INPUT'
  | 'NETWORK';

export interface ParsedDevicePairingInput {
  mode: 'qr' | 'code';
  pairId?: string;
  nonce?: string;
  code?: string;
  sourceHost?: string;
}

const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF]/g;
const SMART_DASH_REGEX = /[\u2010-\u2015\u2212]/g;
const SAFE_PAIR_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;
const SAFE_NONCE_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;

export function formatPairingCountdown(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function normalizePairingCode(raw: string): string {
  return String(raw || '')
    .replace(ZERO_WIDTH_REGEX, '')
    .replace(SMART_DASH_REGEX, '-')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

export function formatPairingCodeDisplay(raw: string): string {
  const norm = normalizePairingCode(raw);
  if (norm.length <= 4) return norm;
  return `${norm.slice(0, 4)}-${norm.slice(4, 8)}`;
}

export function buildDevicePairingQrPayload(pairId: string, nonce: string): string {
  return JSON.stringify({
    type: 'waqas-device-link',
    v: 2,
    pairId: pairId.trim(),
    nonce: nonce.trim(),
  });
}

function tryParseUrlPairingInput(trimmed: string): ParsedDevicePairingInput | null {
  if (
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('https://') &&
    !trimmed.startsWith('waqaschat://') &&
    !trimmed.includes('pairId=') &&
    !trimmed.includes('code=')
  ) {
    return null;
  }
  try {
    const normalizedUrl = trimmed.includes('://')
      ? trimmed
      : `https://waqas.local/${trimmed.startsWith('?') ? trimmed : `?${trimmed}`}`;
    const parsedUrl = new URL(normalizedUrl);
    const pairId = (parsedUrl.searchParams.get('pairId') || parsedUrl.searchParams.get('pid') || '').trim();
    const nonce = (parsedUrl.searchParams.get('nonce') || parsedUrl.searchParams.get('n') || '').trim();
    if (pairId && nonce) {
      if (!SAFE_PAIR_ID_REGEX.test(pairId) || !SAFE_NONCE_REGEX.test(nonce)) {
        throw new Error('This QR link contains an invalid pairing session identifier.');
      }
      return {
        mode: 'qr',
        pairId,
        nonce,
        sourceHost: parsedUrl.hostname !== 'waqas.local' ? parsedUrl.hostname : undefined,
      };
    }
    const rawCode = parsedUrl.searchParams.get('code') || '';
    const normCode = normalizePairingCode(rawCode);
    if (normCode.length === 8) {
      return { mode: 'code', code: normCode };
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('invalid pairing session')) {
      throw err;
    }
  }
  return null;
}

export function parseDevicePairingInput(raw: string): ParsedDevicePairingInput {
  const trimmed = String(raw || '').replace(ZERO_WIDTH_REGEX, '').trim();
  if (!trimmed) {
    throw new Error('Enter a pairing code or scan a valid WAQAS CHAT QR code.');
  }

  // JSON QR payload from new device
  if (trimmed.startsWith('{')) {
    let parsed: { type?: unknown; pairId?: unknown; nonce?: unknown; host?: unknown };
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Invalid pairing QR payload format.');
    }
    if (
      parsed?.type !== 'waqas-device-link' ||
      typeof parsed.pairId !== 'string' ||
      typeof parsed.nonce !== 'string' ||
      !parsed.pairId.trim() ||
      !parsed.nonce.trim()
    ) {
      throw new Error('This QR code is not a valid WAQAS CHAT device linking code.');
    }
    return {
      mode: 'qr',
      pairId: parsed.pairId.trim(),
      nonce: parsed.nonce.trim(),
      sourceHost: typeof parsed.host === 'string' && parsed.host.trim() ? parsed.host.trim() : undefined,
    };
  }

  // Optional URL-wrapped pairing payload
  const fromUrl = tryParseUrlPairingInput(trimmed);
  if (fromUrl) return fromUrl;

  // Manual 8-character temporary pairing code fallback (e.g., K7M9-P2QX or "k7m9 p2qx")
  const compactUpper = trimmed
    .replace(SMART_DASH_REGEX, '-')
    .toUpperCase()
    .replace(/[\s-]+/g, '');
  const normCode = normalizePairingCode(trimmed);
  if (compactUpper.length === 8 && /^[0-9]{8}$/.test(compactUpper) && /[01]/.test(compactUpper)) {
    throw new Error(
      'This looks like an 8-digit Nearby Offline Pairing code (account linking codes never contain 0, O, 1, or I). Use Nearby Chat → Offline Device Pairing for digit codes, or double-check the Linked Devices code.'
    );
  }
  if (compactUpper.length === 8 && /[01IO]/.test(compactUpper)) {
    throw new Error(
      'Pairing codes never use the characters 0, O, 1, or I. Please double-check the 8-character code on the second phone.'
    );
  }
  if (normCode.length === 8 && compactUpper.length === 8) {
    return {
      mode: 'code',
      code: normCode,
    };
  }

  throw new Error('Enter the 8-character pairing code (e.g. ABCD-EFGH) or scan a valid QR code.');
}

export function formatPairingApiError(
  code: string | undefined,
  fallbackMessage: string,
  language: 'en' | 'ur' = 'en',
  currentHost?: string
): string {
  const isUr = language === 'ur';
  const cleanCode = String(code || '').toUpperCase();
  const hostHintEn = currentHost ? ` (${currentHost})` : '';
  const hostHintUr = currentHost ? ` (${currentHost})` : '';

  switch (cleanCode) {
    case 'EXPIRED':
      return isUr
        ? 'یہ QR یا 8 ہندسوں کا کوڈ ختم (Expired) ہو چکا ہے (2 منٹ کی میعاد)۔ دوسرے فون پر نیا QR کوڈ اسکین کریں۔'
        : 'This QR or pairing code has expired (2-minute limit). Scan the fresh QR code on the second phone.';
    case 'CANCELLED':
      return isUr
        ? 'یہ QR سیشن منسوخ ہو گیا ہے کیونکہ دوسرے فون پر نیا QR کوڈ بن چکا ہے۔ اسکرین پر موجود تازہ QR کوڈ اسکین کریں۔'
        : 'This QR session was replaced because a newer QR code was generated. Scan the latest QR code shown on the second phone.';
    case 'ALREADY_USED':
      return isUr
        ? 'یہ QR یا پیئرنگ کوڈ پہلے ہی استعمال ہو چکا ہے۔ دوبارہ لنک کرنے کے لیے نیا QR کوڈ بنائیں۔'
        : 'This QR or pairing code has already been used. Generate a fresh QR code on the second phone to link again.';
    case 'PROCESSING':
      return isUr
        ? 'یہ QR کوڈ پہلے ہی پروسیس ہو رہا ہے۔ چند سیکنڈ انتظار کریں۔'
        : 'This QR code is already being processed. Please wait a moment.';
    case 'NOT_FOUND':
      return isUr
        ? `یہ QR یا پیئرنگ کوڈ اس سرور پر نہیں ملا۔ یقینی بنائیں کہ دونوں فونز ایک ہی WAQAS CHAT لنک${hostHintUr} پر کھلے ہیں، اور تازہ QR یا 8 ہندسوں کا کوڈ استعمال کریں۔`
        : `This QR or pairing code was not found on this server. Make sure both phones are using the exact same WAQAS CHAT URL/app${hostHintEn} and try the latest QR or 8-character code.`;
    case 'NETWORK':
      return isUr
        ? 'سرور سے رابطہ منقطع ہو گیا یا انٹرنیٹ سست ہے۔ انٹرنیٹ چیک کر کے دوبارہ کوشش کریں — آپ کا QR کوڈ ضائع نہیں ہوا۔'
        : 'Could not reach the server due to a network interruption. Check your internet connection and retry—your QR session was kept active.';
    case 'INVALID_INPUT':
      return isUr
        ? 'غلط QR یا 8 ہندسوں کا پیئرنگ کوڈ۔ براہِ کرم کوڈ چیک کر کے دوبارہ درج کریں۔'
        : fallbackMessage || 'Invalid QR code or 8-character pairing code format.';
    default:
      return fallbackMessage || (isUr ? 'غلط یا ایکسپائر شدہ QR / پیئرنگ کوڈ۔' : 'Invalid or expired QR / pairing code.');
  }
}

export function detectFriendlyDeviceMeta(
  uaRaw: string,
  requestedOs?: unknown,
  requestedName?: unknown,
  maxTouchPoints?: number
): {
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
} {
  const ua = String(uaRaw || '').toLowerCase();

  const isIpad =
    /ipad/.test(ua) ||
    (/macintosh/.test(ua) && (/mobile/.test(ua) || (typeof maxTouchPoints === 'number' && maxTouchPoints > 1)));
  const isIphone = /iphone|ipod/.test(ua);
  const isAndroid = /android/.test(ua);
  const isAndroidTablet = isAndroid && !/mobile/.test(ua);
  const isWindows = /windows/.test(ua);
  const isMac = /macintosh|mac os x/.test(ua) && !isIpad && !isIphone;
  const isLinux = /linux/.test(ua) && !isAndroid;

  const browserOnly = /edg\//.test(ua) || /edga\//.test(ua) || /edgios\//.test(ua)
    ? 'Edge'
    : /opr\//.test(ua) || /opera/.test(ua)
      ? 'Opera'
      : /chrome|crios/.test(ua)
        ? 'Chrome'
        : /safari/.test(ua) && !/chrome/.test(ua)
          ? 'Safari'
          : /firefox|fxios/.test(ua)
            ? 'Firefox'
            : 'Browser';

  const platformLabel = isIpad
    ? 'iPad'
    : isIphone
      ? 'iPhone'
      : isAndroidTablet
        ? 'Android Tablet'
        : isAndroid
          ? 'Android Phone'
          : isWindows
            ? 'Windows'
            : isMac
              ? 'macOS'
              : isLinux
                ? 'Linux'
                : 'Desktop';

  const inferredOsType: 'Android' | 'iPhone' | 'Web' =
    isIpad || isIphone ? 'iPhone' : isAndroid ? 'Android' : 'Web';

  const osType: 'Android' | 'iPhone' | 'Web' =
    requestedOs === 'Android' || requestedOs === 'iPhone' || requestedOs === 'Web'
      ? requestedOs
      : inferredOsType;

  const browserName = `${platformLabel} · ${browserOnly}`.slice(0, 40);
  const fallbackName = `${platformLabel} (${browserOnly})`.slice(0, 80);

  const cleanRequestedName =
    typeof requestedName === 'string' && requestedName.trim()
      ? requestedName.trim().slice(0, 80)
      : fallbackName;

  return {
    deviceName: cleanRequestedName,
    osType,
    browserName,
  };
}
