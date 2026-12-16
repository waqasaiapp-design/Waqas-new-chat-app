const BIO_CRED_STORAGE_PREFIX = 'waqas_bio_cred_';

function toBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(base64url: string): Uint8Array {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((base64url.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.PublicKeyCredential !== 'undefined' &&
    Boolean(navigator.credentials?.create) &&
    Boolean(navigator.credentials?.get)
  );
}

export function getLocalBiometricCredentialId(uid: string): string | null {
  try {
    const val = localStorage.getItem(`${BIO_CRED_STORAGE_PREFIX}${uid}`);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function clearLocalBiometricCredential(uid: string): void {
  try {
    localStorage.removeItem(`${BIO_CRED_STORAGE_PREFIX}${uid}`);
  } catch {
    // ignore storage restriction
  }
}

export function hasRegisteredBiometricCredential(
  uid: string,
  remoteCredentialId?: string
): boolean {
  return Boolean(getLocalBiometricCredentialId(uid) || remoteCredentialId?.trim());
}

/**
 * Registers a device-scoped, non-discoverable platform WebAuthn credential
 * (`residentKey: 'discouraged'`) so subsequent verification uses `allowCredentials`
 * and never triggers Android Chrome's saved-passkey account chooser popup.
 */
export async function registerLocalBiometricCredential(
  uid: string,
  displayName: string
): Promise<string> {
  if (!isWebAuthnSupported()) {
    throw new Error('Device biometric unlock is not supported in this browser.');
  }

  const available = await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(
    () => true
  );
  if (!available) {
    throw new Error('No fingerprint or screen-lock biometric authenticator is configured on this device.');
  }

  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userIdBytes = new TextEncoder().encode(uid.slice(0, 64));

  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: {
        name: 'WAQAS CHAT',
        id: window.location.hostname,
      },
      user: {
        id: userIdBytes,
        name: uid.slice(0, 64),
        displayName: (displayName || 'WAQAS CHAT User').slice(0, 64),
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 }, // ES256
        { type: 'public-key', alg: -257 }, // RS256
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        residentKey: 'discouraged',
        requireResidentKey: false,
        userVerification: 'required',
      },
      timeout: 45000,
      attestation: 'none',
    },
  })) as PublicKeyCredential | null;

  if (!cred || !cred.rawId) {
    throw new Error('Biometric registration was canceled.');
  }

  const credId = toBase64Url(cred.rawId);
  try {
    localStorage.setItem(`${BIO_CRED_STORAGE_PREFIX}${uid}`, credId);
  } catch {
    // non-fatal if storage quota is blocked
  }
  return credId;
}

/**
 * Verifies the registered local biometric credential using explicit `allowCredentials`.
 * Refuses to invoke an empty `credentials.get` call so Android never opens a passkey account chooser.
 */
export async function verifyLocalBiometricCredential(
  uid: string,
  remoteCredentialId?: string
): Promise<void> {
  if (!isWebAuthnSupported()) {
    throw new Error('Device biometric unlock is not supported in this browser.');
  }

  const credId = getLocalBiometricCredentialId(uid) || remoteCredentialId?.trim() || '';
  if (!credId) {
    throw new Error(
      'Biometric unlock is not registered on this device yet. Unlock with your App PIN and re-enable Biometrics in Settings → Security.'
    );
  }

  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const rawId = fromBase64Url(credId);

  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge,
      allowCredentials: [
        {
          id: rawId as unknown as BufferSource,
          type: 'public-key',
          transports: ['internal'],
        },
      ],
      userVerification: 'required',
      timeout: 30000,
    },
  });

  if (!assertion) {
    throw new Error('Biometric verification did not complete.');
  }

  // Cache synced remote credential locally if this browser did not store it yet
  if (!getLocalBiometricCredentialId(uid)) {
    try {
      localStorage.setItem(`${BIO_CRED_STORAGE_PREFIX}${uid}`, credId);
    } catch {
      // ignore
    }
  }
}
