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

export function getCurrentDeviceMeta(): LocalDeviceMeta {
  const deviceId = getOrCreateLocalDeviceId();
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  const osType: 'Android' | 'iPhone' | 'Web' =
    /iphone|ipad|ipod/.test(ua) ? 'iPhone' : /android/.test(ua) ? 'Android' : 'Web';
  const browserName = /edg\//.test(ua)
    ? 'Edge'
    : /chrome|crios/.test(ua)
      ? 'Chrome'
      : /safari/.test(ua) && !/chrome/.test(ua)
        ? 'Safari'
        : /firefox|fxios/.test(ua)
          ? 'Firefox'
          : 'Browser';
  const deviceName =
    osType === 'iPhone'
      ? `iPhone (${browserName})`
      : osType === 'Android'
        ? `Android (${browserName})`
        : `${browserName} Web`;
  return { deviceId, deviceName, osType, browserName };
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
      // If stored credential is invalid for this origin, re-enroll below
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
        { alg: -7, type: 'public-key' }, // ES256
        { alg: -257, type: 'public-key' }, // RS256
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
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  expiresAtMs: number;
}

export interface QrPairingInspectResponse {
  pairId: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
  expiresAtMs: number;
  status: string;
}

export interface QrPairingStatusResponse {
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  expiresAtMs?: number;
  deviceId?: string;
  deviceName?: string;
  osType?: 'Android' | 'iPhone' | 'Web';
  approvedUid?: string;
  approvedEmailHint?: string;
  customToken?: string | null;
  customTokenMode?: 'custom_token' | 'owner_reauth_required';
}

export async function createDevicePairingRequest(): Promise<QrPairingCreateResponse> {
  const meta = getCurrentDeviceMeta();
  const res = await fetch('/api/devices/pairing/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceName: meta.deviceName,
      osType: meta.osType,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'Could not generate pairing QR session.');
  }
  return data as QrPairingCreateResponse;
}

export async function inspectScannedPairingQr(
  pairId: string,
  nonce: string
): Promise<QrPairingInspectResponse> {
  const user = auth.currentUser;
  if (!user) throw new Error('You must be signed in on your main device.');
  await ensureFreshVerifiedToken(user);
  const token = await user.getIdToken();
  const res = await fetch(
    `/api/devices/pairing/inspect/${encodeURIComponent(pairId)}?nonce=${encodeURIComponent(nonce)}`,
    {
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'QR code is invalid or expired.');
  }
  return data as QrPairingInspectResponse;
}

export async function approveOrRejectPairingQr(params: {
  pairId: string;
  nonce: string;
  deviceId: string;
  action: 'approve' | 'reject';
}): Promise<{
  ok: boolean;
  status: string;
  deviceId?: string;
  deviceName?: string;
  osType?: 'Android' | 'iPhone' | 'Web';
  browserName?: string;
  customTokenMode?: 'custom_token' | 'owner_reauth_required';
}> {
  const user = auth.currentUser;
  if (!user) throw new Error('Authentication required.');
  await ensureFreshVerifiedToken(user);
  const token = await user.getIdToken();
  const res = await fetch('/api/devices/pairing/approve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || 'Could not process pairing approval.');
  }
  return data;
}

export async function pollPairingStatus(
  pairId: string,
  nonce: string
): Promise<QrPairingStatusResponse> {
  const res = await fetch(
    `/api/devices/pairing/status/${encodeURIComponent(pairId)}?nonce=${encodeURIComponent(nonce)}`
  );
  const data = await res.json().catch(() => ({ status: 'expired' }));
  return data as QrPairingStatusResponse;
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
    // Non-fatal if offline; Firestore rule/snapshot still enforces removal
  }
}
