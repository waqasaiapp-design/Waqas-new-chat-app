import type { WhatsAppRecentRecipient } from '../types/whatsapp';

export const WHATSAPP_24H_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface PhoneNormalizationResult {
  valid: boolean;
  digits: string;
  e164: string;
  error?: string;
}

/**
 * Normalizes international phone numbers into E.164 digit-only form required by
 * `https://wa.me/<digits>` and Meta's WhatsApp Cloud API.
 * Never requests or accepts passwords or OTPs.
 */
export function normalizeWhatsAppPhone(
  rawInput: string,
  defaultCountryCode = '92'
): PhoneNormalizationResult {
  const trimmed = (rawInput || '').trim();
  if (!trimmed) {
    return { valid: false, digits: '', e164: '', error: 'Please enter a phone number.' };
  }

  // Keep only digits and leading +
  const startsWithPlus = trimmed.startsWith('+');
  let digits = trimmed.replace(/\D/g, '');

  if (!digits) {
    return { valid: false, digits: '', e164: '', error: 'Phone number must contain digits.' };
  }

  // Strip international 00 prefix (e.g. 00923001234567 -> 923001234567)
  if (!startsWithPlus && digits.startsWith('00') && digits.length > 9) {
    digits = digits.slice(2);
  } else if (!startsWithPlus && digits.startsWith('0')) {
    // Convert local leading-0 format (e.g. 03001234567 -> 923001234567)
    const cc = defaultCountryCode.replace(/\D/g, '');
    if (cc) {
      digits = `${cc}${digits.slice(1)}`;
    }
  }

  if (digits.length < 7 || digits.length > 15) {
    return {
      valid: false,
      digits: '',
      e164: '',
      error: 'Enter a valid international phone number (7–15 digits, including country code).',
    };
  }

  return { valid: true, digits, e164: `+${digits}` };
}

export function formatWhatsAppPhone(digits: string): string {
  const clean = (digits || '').replace(/\D/g, '');
  if (!clean) return '';
  if (clean.length === 12 && clean.startsWith('92')) {
    return `+${clean.slice(0, 2)} ${clean.slice(2, 5)} ${clean.slice(5)}`;
  }
  if (clean.length === 11 && clean.startsWith('1')) {
    return `+1 ${clean.slice(1, 4)} ${clean.slice(4, 7)} ${clean.slice(7)}`;
  }
  return `+${clean}`;
}

export function buildWhatsAppSendUrl(phoneInput: string, text = ''): string | null {
  const normalized = normalizeWhatsAppPhone(phoneInput);
  if (!normalized.valid) return null;
  const trimmedText = (text || '').trim();
  const base = `https://wa.me/${normalized.digits}`;
  if (!trimmedText) return base;
  return `${base}?text=${encodeURIComponent(trimmedText)}`;
}

export function buildWhatsAppShareTextUrl(text: string): string {
  const trimmedText = (text || '').trim();
  return `https://api.whatsapp.com/send?text=${encodeURIComponent(trimmedText)}`;
}

export function normalizeRoutingCode(rawInput: string): {
  valid: boolean;
  code: string;
  error?: string;
} {
  const clean = (rawInput || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (!clean || clean.length < 3 || clean.length > 24) {
    return {
      valid: false,
      code: '',
      error: 'Routing code must be 3–24 letters, numbers, or hyphens.',
    };
  }
  return { valid: true, code: clean };
}

export function parseRoutingCommandFromText(text: string): {
  routingCode: string | null;
  remainingText: string;
} {
  const trimmed = (text || '').trim();
  if (!trimmed) return { routingCode: null, remainingText: '' };
  const match = trimmed.match(/^(?:START|TO|ROUTE)\s+([A-Za-z0-9-]{3,24})(?:\s+([\s\S]*))?$/i);
  if (match) {
    return {
      routingCode: match[1].toUpperCase(),
      remainingText: (match[2] || '').trim(),
    };
  }
  const hashMatch = trimmed.match(/^#([A-Za-z0-9-]{3,24})(?:\s+([\s\S]*))?$/);
  if (hashMatch) {
    return {
      routingCode: hashMatch[1].toUpperCase(),
      remainingText: (hashMatch[2] || '').trim(),
    };
  }
  return { routingCode: null, remainingText: trimmed };
}

export function buildGatewayInviteUrl(
  gatewayNumber: string | null | undefined,
  routingCode: string
): string | null {
  if (!gatewayNumber) return null;
  const phone = normalizeWhatsAppPhone(gatewayNumber);
  const rc = normalizeRoutingCode(routingCode);
  if (!phone.valid || !rc.valid) return null;
  return `https://wa.me/${phone.digits}?text=${encodeURIComponent(`START ${rc.code}`)}`;
}

export function isInside24hWindow(
  lastIncomingAtMs: number | null | undefined,
  nowMs = Date.now()
): boolean {
  if (typeof lastIncomingAtMs !== 'number' || !Number.isFinite(lastIncomingAtMs) || lastIncomingAtMs <= 0) {
    return false;
  }
  return nowMs - lastIncomingAtMs <= WHATSAPP_24H_WINDOW_MS;
}

export function getRemaining24hWindowLabel(
  lastIncomingAtMs: number | null | undefined,
  nowMs = Date.now()
): string | null {
  if (!isInside24hWindow(lastIncomingAtMs, nowMs) || !lastIncomingAtMs) return null;
  const remainingMs = Math.max(0, WHATSAPP_24H_WINDOW_MS - (nowMs - lastIncomingAtMs));
  const hours = Math.floor(remainingMs / (60 * 60 * 1000));
  const mins = Math.floor((remainingMs % (60 * 60 * 1000)) / (60 * 1000));
  if (hours <= 0) return `${Math.max(1, mins)}m`;
  return `${hours}h ${mins}m`;
}

export function validateWhatsAppTemplateInput(
  templateName: string,
  languageCode: string
): { valid: boolean; name: string; language: string; error?: string } {
  const name = (templateName || '').trim().toLowerCase();
  const language = (languageCode || 'en_US').trim();
  if (!/^[a-z0-9_]{1,128}$/.test(name)) {
    return {
      valid: false,
      name,
      language,
      error: 'Template name must use lowercase letters, numbers, or underscores only.',
    };
  }
  if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(language)) {
    return {
      valid: false,
      name,
      language,
      error: 'Language code must look like en, en_US, or ur.',
    };
  }
  return { valid: true, name, language };
}

export function safeMediaFilename(rawName?: string, mimeType?: string): string {
  const clean = (rawName || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .trim()
    .slice(0, 120);
  if (clean) return clean;
  const mime = (mimeType || '').toLowerCase();
  if (mime.startsWith('image/')) return `waqas-photo.${mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg'}`;
  if (mime.startsWith('video/')) return 'waqas-video.mp4';
  if (mime.startsWith('audio/')) return mime.includes('mpeg') ? 'waqas-audio.mp3' : 'waqas-voice.ogg';
  if (mime === 'application/pdf') return 'waqas-document.pdf';
  return 'waqas-file';
}

export function canUseContactPicker(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { contacts?: { select?: unknown } };
  return Boolean(nav.contacts && typeof nav.contacts.select === 'function');
}

export async function pickContactsWithConsent(): Promise<
  Array<{ name: string; tel: string; digits: string }>
> {
  if (!canUseContactPicker()) return [];
  const nav = navigator as Navigator & {
    contacts: {
      select: (
        props: string[],
        options?: { multiple?: boolean }
      ) => Promise<Array<{ name?: string[]; tel?: string[] }>>;
    };
  };
  const selected = await nav.contacts.select(['name', 'tel'], { multiple: false });
  const results: Array<{ name: string; tel: string; digits: string }> = [];
  for (const item of selected || []) {
    const name = item.name?.[0]?.trim() || 'Contact';
    for (const tel of item.tel || []) {
      const normalized = normalizeWhatsAppPhone(tel);
      if (normalized.valid) {
        results.push({ name, tel: normalized.e164, digits: normalized.digits });
      }
    }
  }
  return results;
}

export function canShareFilesNatively(): boolean {
  if (typeof navigator === 'undefined') return false;
  return typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
}

export interface ShareMediaResult {
  status: 'shared' | 'cancelled' | 'fallback_download' | 'error';
  message: string;
}

function isTrustedShareMediaUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (rawUrl.startsWith('/api/media/') || rawUrl.startsWith('/uploads/')) return true;
  if (rawUrl.startsWith('blob:')) return true;
  try {
    const parsed = new URL(rawUrl, typeof window !== 'undefined' ? window.location.origin : 'https://localhost');
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (typeof window !== 'undefined' && parsed.origin === window.location.origin) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Shares an actual media file via the OS native share sheet (Android/iOS/supported desktop),
 * which lets the user pick WhatsApp directly. Never sends fake or temporary URLs as media.
 */
export async function shareMediaFileToWhatsApp(params: {
  url: string;
  filename?: string;
  mime?: string;
  caption?: string;
}): Promise<ShareMediaResult> {
  const { url, caption } = params;
  if (!isTrustedShareMediaUrl(url)) {
    return {
      status: 'error',
      message: 'This media URL is not valid for secure sharing.',
    };
  }

  let blob: Blob;
  try {
    const resp = await fetch(url);
    if (!resp.ok) {
      return {
        status: 'error',
        message: 'Could not load the real media file for sharing (HTTP ' + resp.status + ').',
      };
    }
    blob = await resp.blob();
  } catch {
    return {
      status: 'error',
      message: 'Network error while preparing the media file. Please check your connection.',
    };
  }

  const effectiveMime = (params.mime || blob.type || 'application/octet-stream').split(';')[0].trim();
  const filename = safeMediaFilename(params.filename, effectiveMime);
  const file = new File([blob], filename, { type: effectiveMime });

  if (canShareFilesNatively()) {
    try {
      const shareData: ShareData = {
        files: [file],
        title: filename,
        ...(caption?.trim() ? { text: caption.trim() } : {}),
      };
      if (navigator.canShare(shareData)) {
        await navigator.share(shareData);
        return {
          status: 'shared',
          message: 'Share sheet opened. Select WhatsApp and confirm sending.',
        };
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        return { status: 'cancelled', message: 'Sharing cancelled.' };
      }
    }
  }

  // Honest fallback: download real file locally so the user can attach it inside WhatsApp.
  try {
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 15000);
    return {
      status: 'fallback_download',
      message:
        'Your browser cannot share files directly into WhatsApp. The real file was downloaded—attach it inside WhatsApp.',
    };
  } catch {
    return {
      status: 'error',
      message: 'Unable to open share sheet or download the file in this browser.',
    };
  }
}

export function detectDevicePlatform(): 'android' | 'ios' | 'desktop' {
  if (typeof navigator === 'undefined') return 'desktop';
  const ua = navigator.userAgent.toLowerCase();
  if (/android/.test(ua)) return 'android';
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  return 'desktop';
}

function getRecentStorageKey(uid: string): string {
  return `waqas_whatsapp_recent_v1_${uid}`;
}

function getPersonalPrefKey(uid: string): string {
  return `waqas_whatsapp_personal_pref_v1_${uid}`;
}

export function loadRecentWhatsAppRecipients(uid: string): WhatsAppRecentRecipient[] {
  if (!uid || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(getRecentStorageKey(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is WhatsAppRecentRecipient =>
          Boolean(item) &&
          typeof item.digits === 'string' &&
          /^\d{7,15}$/.test(item.digits) &&
          typeof item.displayName === 'string' &&
          typeof item.lastUsedAtMs === 'number'
      )
      .slice(0, 15);
  } catch {
    return [];
  }
}

export function saveRecentWhatsAppRecipient(
  uid: string,
  digits: string,
  displayName: string
): WhatsAppRecentRecipient[] {
  if (!uid || typeof localStorage === 'undefined') return [];
  const cleanDigits = digits.replace(/\D/g, '');
  if (!/^\d{7,15}$/.test(cleanDigits)) return loadRecentWhatsAppRecipients(uid);
  const existing = loadRecentWhatsAppRecipients(uid).filter((r) => r.digits !== cleanDigits);
  const next: WhatsAppRecentRecipient[] = [
    {
      digits: cleanDigits,
      displayName: (displayName || '').trim().slice(0, 64) || formatWhatsAppPhone(cleanDigits),
      lastUsedAtMs: Date.now(),
    },
    ...existing,
  ].slice(0, 15);
  try {
    localStorage.setItem(getRecentStorageKey(uid), JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

export function removeRecentWhatsAppRecipient(uid: string, digits: string): WhatsAppRecentRecipient[] {
  if (!uid || typeof localStorage === 'undefined') return [];
  const next = loadRecentWhatsAppRecipients(uid).filter((r) => r.digits !== digits);
  try {
    localStorage.setItem(getRecentStorageKey(uid), JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function loadPersonalQuickSendEnabled(uid: string): boolean {
  if (!uid || typeof localStorage === 'undefined') return true;
  try {
    return localStorage.getItem(getPersonalPrefKey(uid)) !== 'disabled';
  } catch {
    return true;
  }
}

export function savePersonalQuickSendEnabled(uid: string, enabled: boolean): void {
  if (!uid || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(getPersonalPrefKey(uid), enabled ? 'enabled' : 'disabled');
  } catch {
    // ignore
  }
}
