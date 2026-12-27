// Real Web Crypto API utilities (SHA-256 hashing + ECDH P-256 + AES-GCM-256 E2EE)
// Private keys remain in browser IndexedDB and are never sent to Firestore or backend.

const DB_NAME = 'waqas-chat-keystore';
const STORE_NAME = 'keys';

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const req = tx.objectStore(STORE_NAME).put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface StoredKeyMaterial {
  privateJwk: JsonWebKey;
  publicJwk: string;
}

export async function ensureIdentityKeyPair(uid: string): Promise<string> {
  try {
    const existing = await idbGet<StoredKeyMaterial>(`ecdh:${uid}`);
    if (existing?.privateJwk && existing?.publicJwk) {
      return existing.publicJwk;
    }
    const keyPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveKey']
    );
    const privateJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
    const publicJwkObj = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
    const publicJwk = JSON.stringify(publicJwkObj);
    await idbSet(`ecdh:${uid}`, { privateJwk, publicJwk });
    return publicJwk;
  } catch {
    return '';
  }
}

async function deriveSharedAesKey(
  myUid: string,
  peerPublicKeyJwk: string
): Promise<CryptoKey | null> {
  const stored = await idbGet<StoredKeyMaterial>(`ecdh:${myUid}`);
  if (!stored?.privateJwk) return null;
  const myPrivateKey = await crypto.subtle.importKey(
    'jwk',
    stored.privateJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveKey']
  );
  const peerPub = await crypto.subtle.importKey(
    'jwk',
    JSON.parse(peerPublicKeyJwk),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  return crypto.subtle.deriveKey(
    { name: 'ECDH', public: peerPub },
    myPrivateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Reuses the user's existing ECDH P-256 identity key stored locally in IndexedDB
 * to derive an AES-GCM-256 key for streaming large offline file chunks.
 */
export async function deriveSharedAesKeyForPeer(
  myUid: string,
  peerPublicKeyJwk: string
): Promise<CryptoKey | null> {
  try {
    if (!myUid || !peerPublicKeyJwk) return null;
    return await deriveSharedAesKey(myUid, peerPublicKeyJwk);
  } catch {
    return null;
  }
}

export async function encryptDirectMessage(
  myUid: string,
  peerPublicKeyJwk: string,
  plaintext: string
): Promise<{
  ciphertext: string;
  iv: string;
  senderPublicKeyJwk: string;
} | null> {
  try {
    const stored = await idbGet<StoredKeyMaterial>(`ecdh:${myUid}`);
    if (!stored || !peerPublicKeyJwk) return null;
    const aesKey = await deriveSharedAesKey(myUid, peerPublicKeyJwk);
    if (!aesKey) return null;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(plaintext);
    const encrypted = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      aesKey,
      encoded
    );
    return {
      ciphertext: bytesToBase64(new Uint8Array(encrypted)),
      iv: bytesToBase64(iv),
      senderPublicKeyJwk: stored.publicJwk,
    };
  } catch {
    return null;
  }
}

export async function decryptDirectMessage(
  myUid: string,
  otherPartyPublicKeyJwk: string,
  ciphertext: string,
  iv: string
): Promise<string | null> {
  try {
    if (!otherPartyPublicKeyJwk || !ciphertext || !iv) return null;
    const aesKey = await deriveSharedAesKey(myUid, otherPartyPublicKeyJwk);
    if (!aesKey) return null;
    const ivBytes = base64ToBytes(iv);
    const cipherBytes = base64ToBytes(ciphertext);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivBytes.buffer as ArrayBuffer },
      aesKey,
      cipherBytes.buffer as ArrayBuffer
    );
    return new TextDecoder().decode(decrypted);
  } catch {
    return null;
  }
}

export async function hashAppPin(uid: string, pin: string): Promise<string> {
  return sha256Hex(`waqas-pin:${uid}:${pin}`);
}
