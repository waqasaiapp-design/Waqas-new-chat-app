export const DEVICE_PAIRING_TTL_SECONDS = 120;
export const DEVICE_PAIRING_TTL_MS = DEVICE_PAIRING_TTL_SECONDS * 1000;

export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface ParsedDevicePairingInput {
  mode: 'qr' | 'code';
  pairId?: string;
  nonce?: string;
  code?: string;
}

export function formatPairingCountdown(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function normalizePairingCode(raw: string): string {
  return String(raw || '')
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

export function parseDevicePairingInput(raw: string): ParsedDevicePairingInput {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('Enter a pairing code or scan a valid WAQAS CHAT QR code.');
  }

  // JSON QR payload from new device
  if (trimmed.startsWith('{')) {
    let parsed: { type?: unknown; pairId?: unknown; nonce?: unknown };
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
    };
  }

  // Manual 8-character temporary pairing code fallback (e.g., K7M9-P2QX)
  const normCode = normalizePairingCode(trimmed);
  if (normCode.length === 8) {
    return {
      mode: 'code',
      code: normCode,
    };
  }

  throw new Error('Enter the 8-character pairing code (e.g. ABCD-EFGH) or scan a valid QR code.');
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
