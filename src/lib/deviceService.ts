import { detectFriendlyDeviceMeta, PairingApiErrorCode } from './devicePairingUtils';
import { auth, ensureFreshVerifiedToken } from './firebase';

const LOCAL_DEVICE_ID_KEY = 'waqas_local_device_id';
const WEBAUTHN_CRED_PREFIX = 'waqas_webauthn_cred_';

export const MAX_LINKED_DEVICES = 5;

export interface LocalDeviceMeta {
  deviceId: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
}

export function getOrCreateLocalDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(LOCAL_DEVICE_ID_KEY);
    if (existing && /^[a-zA-Z0-9_-]{6,64}$/.test(existing)) {
      return existing;
    }
    const created = `dev_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    window.localStorage.setItem(LOCAL_DEVICE_ID_KEY, created);
    return created;
  } catch {
    return `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function setLocalDeviceId(deviceId: string): void {
  if (!deviceId || !/^[a-zA-Z0-9_-]{6,64}$/.test(deviceId)) return;
  try {
    window.localStorage.setItem(LOCAL_DEVICE_ID_KEY, deviceId);
  } catch {
    // ignore storage restriction
  }
}

export function getCurrentDeviceMeta(): LocalDeviceMeta {
  const deviceId = getOrCreateLocalDeviceId();
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const touchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0;
  const detected = detectFriendlyDeviceMeta(ua, undefined, undefined, touchPoints);
  return { deviceId, ...detected };
}

function base64UrlToUint8Array(b64url: string): Uint8Array {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const b64 = (b64url + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bufferToBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function isPlatformBiometricAvailable(): Promise<boolean> {
  if (
    typeof window === 'undefined' ||
    !window.PublicKeyCredential ||
    !PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable
  ) {
    return false;
  }
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

/**
 * Performs real OS-level biometric verification via WebAuthn Platform Authenticator
 * (Fingerprint / Face ID / Touch ID / Windows Hello). Never stores raw biometric templates.
 */
export async function verifyWithDeviceBiometrics(uid: string, displayLabel: string): Promise<void> {
  const supported = await isPlatformBiometricAvailable();
  if (!supported || !navigator.credentials) {
    throw new Error('Platform biometric authenticator is unavailable on this browser/device.');
  }

  const credStorageKey = `${WEBAUTHN_CRED_PREFIX}${uid}`;
  const storedCredId = window.localStorage.getItem(credStorageKey);
  const challenge = crypto.getRandomValues(new Uint8Array(32));

  if (storedCredId) {
    try {
      const assertion = await navigator.credentials.get({
        publicKey: {
          challenge,
          timeout: 60000,
          userVerification: 'required',
          allowCredentials: [
            {
              id: base64UrlToUint8Array(storedCredId) as BufferSource,
              type: 'public-key',
              transports: ['internal'],
            },
          ],
        },
      });
      if (!assertion) {
        throw new Error('Biometric verification was canceled.');
      }
      return;
    } catch (err) {
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') {
        throw new Error('Biometric prompt was dismissed or timed out.');
      }
      window.localStorage.removeItem(credStorageKey);
    }
  }

  const userIdBytes = new TextEncoder().encode(uid.slice(0, 64));
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: {
        name: 'WAQAS CHAT',
      },
      user: {
        id: userIdBytes,
        name: displayLabel.slice(0, 64) || uid,
        displayName: displayLabel.slice(0, 64) || 'WAQAS CHAT Owner',
      },
      pubKeyCredParams: [
        { alg: -7, type: 'public-key' },
        { alg: -257, type: 'public-key' },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred',
      },
      timeout: 60000,
      attestation: 'none',
    },
  })) as PublicKeyCredential | null;

  if (!credential) {
    throw new Error('Could not complete device biometric verification.');
  }
  window.localStorage.setItem(credStorageKey, bufferToBase64Url(credential.rawId));
}

export interface QrPairingCreateResponse {
  pairId: string;
  nonce: string;
  pairingCode: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
  serverNowMs: number;
  expiresAtMs: number;
  ttlSeconds: number;
}

export interface QrPairingInspectResponse {
  pairId: string;
  requestedDeviceId?: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
  serverNowMs: number;
  expiresAtMs: number;
  status: string;
}

export interface QrPairingStatusResponse {
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  code?: PairingApiErrorCode | string;
  serverNowMs?: number;
  expiresAtMs?: number;
  deviceId?: string;
  deviceName?: string;
  osType?: 'Android' | 'iPhone' | 'Web';
  browserName?: string;
  approvedUid?: string;
  approvedEmailHint?: string;
  exchangeCode?: string | null;
  exchangeExpiresAtMs?: number;
  customTokenMode?: 'custom_token' | 'owner_reauth_required';
  customTokenUnavailableReason?: 'disabled_by_env' | 'iam_sign_blob_error';
  error?: string;
}

export class PairingRequestError extends Error {
  public readonly code?: PairingApiErrorCode | string;
  public readonly httpStatus?: number;

  constructor(message: string, code?: PairingApiErrorCode | string, httpStatus?: number) {
    super(message);
    this.name = 'PairingRequestError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface QrPairingExchangeResponse {
  ok: true;
  customToken: string;
  deviceId: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
  approvedUid: string;
  approvedEmailHint: string;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 12_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

function formatPairingFetchError(err: unknown, fallback: string): PairingRequestError {
  if (err instanceof PairingRequestError) return err;
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (
      err.name === 'AbortError' ||
      msg.includes('failed to fetch') ||
      msg.includes('networkerror') ||
      msg.includes('load failed') ||
      msg.includes('aborted') ||
      err.name === 'TypeError'
    ) {
      return new PairingRequestError(
        'Cannot reach the WAQAS CHAT server. Check your internet connection and verify the server URL is online.',
        'NETWORK'
      );
    }
    return new PairingRequestError(err.message || fallback, 'NETWORK');
  }
  return new PairingRequestError(fallback, 'NETWORK');
}

export async function createDevicePairingRequest(previous?: {
  pairId?: string;
  nonce?: string;
}): Promise<QrPairingCreateResponse> {
  const meta = getCurrentDeviceMeta();
  let res: Response;
  try {
    res = await fetchWithTimeout('/api/devices/pairing/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        deviceId: meta.deviceId,
        deviceName: meta.deviceName,
        osType: meta.osType,
        previousPairId: previous?.pairId,
        previousNonce: previous?.nonce,
      }),
    });
  } catch (err) {
    throw formatPairingFetchError(err, 'Could not generate pairing QR session.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new PairingRequestError(
      data.error || 'Could not generate pairing QR session.',
      data.code || (res.status === 429 || res.status >= 500 ? 'NETWORK' : undefined),
      res.status
    );
  }
  return data as QrPairingCreateResponse;
}

export async function cancelDevicePairingRequest(pairId: string, nonce: string): Promise<void> {
  if (!pairId || !nonce) return;
  try {
    await fetchWithTimeout(
      '/api/devices/pairing/cancel',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ pairId, nonce }),
      },
      6_000
    );
  } catch {
    // Best-effort cleanup
  }
}

export async function inspectScannedPairingQr(
  pairId: string,
  nonce: string
): Promise<QrPairingInspectResponse> {
  const user = auth.currentUser;
  if (!user) throw new PairingRequestError('You must be signed in on your main device.');
  await ensureFreshVerifiedToken(user);
  const token = await user.getIdToken();
  let res: Response;
  try {
    res = await fetchWithTimeout(
      `/api/devices/pairing/inspect/${encodeURIComponent(pairId)}?nonce=${encodeURIComponent(nonce)}`,
      {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      }
    );
  } catch (err) {
    throw formatPairingFetchError(err, 'QR code is invalid or expired.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new PairingRequestError(
      data.error || 'QR code is invalid or expired.',
      data.code || (res.status === 429 || res.status >= 500 ? 'NETWORK' : undefined),
      res.status
    );
  }
  return data as QrPairingInspectResponse;
}

export async function inspectPairingCode(code: string): Promise<QrPairingInspectResponse> {
  const user = auth.currentUser;
  if (!user) throw new PairingRequestError('You must be signed in on your main device.');
  await ensureFreshVerifiedToken(user);
  const token = await user.getIdToken();
  let res: Response;
  try {
    res = await fetchWithTimeout('/api/devices/pairing/inspect-code', {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ code }),
    });
  } catch (err) {
    throw formatPairingFetchError(err, 'Pairing code is invalid or expired.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new PairingRequestError(
      data.error || 'Pairing code is invalid or expired.',
      data.code || (res.status === 429 || res.status >= 500 ? 'NETWORK' : undefined),
      res.status
    );
  }
  return data as QrPairingInspectResponse;
}

export async function approveOrRejectPairingQr(params: {
  pairId?: string;
  nonce?: string;
  code?: string;
  deviceId: string;
  ownerDeviceId?: string;
  action: 'approve' | 'reject';
}): Promise<{
  ok: boolean;
  status: string;
  deviceId?: string;
  deviceName?: string;
  osType?: 'Android' | 'iPhone' | 'Web';
  browserName?: string;
  customTokenMode?: 'custom_token' | 'owner_reauth_required';
  customTokenUnavailableReason?: 'disabled_by_env' | 'iam_sign_blob_error';
}> {
  const user = auth.currentUser;
  if (!user) throw new PairingRequestError('Authentication required.');
  await ensureFreshVerifiedToken(user);
  const token = await user.getIdToken();
  let res: Response;
  try {
    res = await fetchWithTimeout(
      '/api/devices/pairing/approve',
      {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(params),
      },
      15_000
    );
  } catch (err) {
    throw formatPairingFetchError(err, 'Could not process pairing approval.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new PairingRequestError(
      data.error || 'Could not process pairing approval.',
      data.code || (res.status === 429 || res.status >= 500 ? 'NETWORK' : undefined),
      res.status
    );
  }
  return data;
}

export async function pollPairingStatus(
  pairId: string,
  nonce: string
): Promise<QrPairingStatusResponse> {
  let res: Response;
  try {
    res = await fetchWithTimeout(
      `/api/devices/pairing/status/${encodeURIComponent(pairId)}?nonce=${encodeURIComponent(nonce)}`,
      { cache: 'no-store' },
      10_000
    );
  } catch (err) {
    throw formatPairingFetchError(err, 'Temporary network interruption while checking approval.');
  }
  if (!res.ok && (res.status >= 500 || res.status === 429)) {
    throw new PairingRequestError(
      `Server temporarily unavailable (HTTP ${res.status}).`,
      'NETWORK',
      res.status
    );
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new PairingRequestError(
      'Temporary invalid server response while checking approval.',
      'NETWORK',
      res.status
    );
  }
  const record = data as Partial<QrPairingStatusResponse> | null;
  if (!record || typeof record.status !== 'string') {
    throw new PairingRequestError(
      'Temporary invalid server response while checking approval.',
      'NETWORK',
      res.status
    );
  }
  return record as QrPairingStatusResponse;
}

export async function exchangePairingToken(
  pairId: string,
  nonce: string,
  exchangeCode: string
): Promise<QrPairingExchangeResponse> {
  let res: Response;
  try {
    res = await fetchWithTimeout('/api/devices/pairing/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({ pairId, nonce, exchangeCode }),
    });
  } catch (err) {
    throw formatPairingFetchError(err, 'Could not exchange pairing token.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.customToken) {
    throw new PairingRequestError(
      data?.error || 'Pairing token exchange failed or expired.',
      data?.code || (res.status === 429 || res.status >= 500 ? 'NETWORK' : undefined),
      res.status
    );
  }
  return data as QrPairingExchangeResponse;
}

export async function fetchOnlineDeviceIds(): Promise<string[]> {
  const user = auth.currentUser;
  if (!user) return [];
  try {
    const token = await user.getIdToken();
    const res = await fetch('/api/devices/online', {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    return Array.isArray(data.onlineDeviceIds) ? data.onlineDeviceIds : [];
  } catch {
    return [];
  }
}

export async function revokeDeviceSessionOnServer(deviceId: string): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  try {
    const token = await user.getIdToken();
    await fetch('/api/devices/revoke', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ deviceId }),
    });
  } catch {
    // Non-fatal if offline; Firestore revoked status still enforces sign-out on reconnect
  }
}

export async function revokeOtherDevicesOnServer(
  keepDeviceId: string,
  deviceIds: string[]
): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  try {
    const token = await user.getIdToken();
    await fetch('/api/devices/revoke-others', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ keepDeviceId, deviceIds }),
    });
  } catch {
    // Non-fatal if offline; Firestore revoked status still enforces sign-out on reconnect
  }
}
