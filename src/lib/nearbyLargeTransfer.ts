/**
 * WAQAS CHAT — Streaming 256 KB Offline Large File Transfer Engine
 *
 * Designed specifically for files up to 1 GB WITHOUT loading the full file into RAM:
 * - Constant O(1) memory pure-TS incremental SHA-256 (`StreamingSha256`) matching FIPS 180-4
 * - Per-chunk ECDH P-256 -> AES-GCM-256 encryption with a fresh 12-byte IV per 256 KB chunk
 * - Safe filename sanitization (blocks path traversal / control characters)
 * - Real speed (bytes/sec), ETA (seconds), and percentage helpers
 * - OPFS (Origin Private File System) streaming disk writer fallback when available
 */

export const STREAM_CHUNK_BYTES = 256 * 1024; // 256 KB
export const MAX_STREAM_FILE_BYTES = 1024 * 1024 * 1024; // 1 GB
export const STREAM_FRAME_BYTES = 16 * 1024; // 16 KB SCTP-safe sub-frame for WebRTC DataChannel

/**
 * Pure-TypeScript incremental SHA-256 (FIPS 180-4).
 * Uses constant O(1) memory regardless of whether the file is 1 KB or 1 GB.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export class StreamingSha256 {
  private h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private block = new Uint8Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private w = new Uint32Array(64);

  update(data: Uint8Array): void {
    let offset = 0;
    const len = data.length;
    this.totalBytes += len;

    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, len);
      this.block.set(data.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.compress(this.block, 0);
        this.blockLen = 0;
      }
    }

    while (offset + 64 <= len) {
      this.compress(data, offset);
      offset += 64;
    }

    if (offset < len) {
      this.block.set(data.subarray(offset), 0);
      this.blockLen = len - offset;
    }
  }

  private compress(buf: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] =
        ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h[0];
    let b = this.h[1];
    let c = this.h[2];
    let d = this.h[3];
    let e = this.h[4];
    let f = this.h[5];
    let g = this.h[6];
    let h = this.h[7];

    for (let i = 0; i < 64; i += 1) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0] + a) >>> 0;
    this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0;
    this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
    this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0;
    this.h[7] = (this.h[7] + h) >>> 0;
  }

  digestHex(): string {
    const bitLen = this.totalBytes * 8;
    const highBits = Math.floor(bitLen / 0x100000000);
    const lowBits = bitLen >>> 0;

    const padBuf = new Uint8Array(this.blockLen < 56 ? 64 : 128);
    padBuf.set(this.block.subarray(0, this.blockLen), 0);
    padBuf[this.blockLen] = 0x80;

    const end = padBuf.length;
    padBuf[end - 8] = (highBits >>> 24) & 0xff;
    padBuf[end - 7] = (highBits >>> 16) & 0xff;
    padBuf[end - 6] = (highBits >>> 8) & 0xff;
    padBuf[end - 5] = highBits & 0xff;
    padBuf[end - 4] = (lowBits >>> 24) & 0xff;
    padBuf[end - 3] = (lowBits >>> 16) & 0xff;
    padBuf[end - 2] = (lowBits >>> 8) & 0xff;
    padBuf[end - 1] = lowBits & 0xff;

    this.compress(padBuf, 0);
    if (padBuf.length === 128) {
      this.compress(padBuf, 64);
    }

    let hex = '';
    for (let i = 0; i < 8; i += 1) {
      hex += this.h[i].toString(16).padStart(8, '0');
    }
    return hex;
  }
}

export function sanitizeOfflineFilename(raw: string): string {
  const base = String(raw || 'file')
    .replace(/\\/g, '/')
    .split('/')
    .pop() || 'file';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 140);
  return cleaned || `waqas_file_${Date.now()}`;
}

export function bytesToBase64Chunk(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + step)));
  }
  return btoa(binary);
}

export function base64ToBytesChunk(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function computeTransferRateAndEta(
  bytesTransferred: number,
  totalBytes: number,
  elapsedMs: number
): { speedBytesPerSec: number; etaSeconds: number; percent: number } {
  const safeTotal = Math.max(1, totalBytes);
  const clampedBytes = Math.min(Math.max(0, bytesTransferred), safeTotal);
  const percent = Math.min(100, Math.round((clampedBytes / safeTotal) * 100));
  const safeElapsedSec = Math.max(0.1, elapsedMs / 1000);
  const speedBytesPerSec = clampedBytes > 0 ? Math.round(clampedBytes / safeElapsedSec) : 0;
  const remaining = Math.max(0, safeTotal - clampedBytes);
  const etaSeconds =
    speedBytesPerSec > 0 ? Math.max(0, Math.ceil(remaining / speedBytesPerSec)) : 0;
  return { speedBytesPerSec, etaSeconds, percent };
}

export function formatTransferSpeed(bytesPerSec?: number): string {
  if (!bytesPerSec || bytesPerSec <= 0) return '—';
  if (bytesPerSec < 1024) return `${bytesPerSec} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function formatEtaSeconds(etaSeconds?: number): string {
  if (!etaSeconds || etaSeconds <= 0) return '0s';
  if (etaSeconds < 60) return `${etaSeconds}s`;
  const mins = Math.floor(etaSeconds / 60);
  const secs = etaSeconds % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

/**
 * Derive an AES-GCM-256 symmetric key for chunked streaming from ECDH P-256 keys.
 */
export async function deriveStreamAesKey(
  myPrivateKey: CryptoKey,
  peerPublicKeyJwk: string
): Promise<CryptoKey | null> {
  try {
    const peerJwk = JSON.parse(peerPublicKeyJwk) as JsonWebKey;
    const peerPub = await globalThis.crypto.subtle.importKey(
      'jwk',
      peerJwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );
    return await globalThis.crypto.subtle.deriveKey(
      { name: 'ECDH', public: peerPub },
      myPrivateKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  } catch {
    return null;
  }
}

export async function encryptStreamChunk(
  key: CryptoKey,
  plainBytes: Uint8Array,
  transferId: string,
  chunkIndex: number
): Promise<{ iv: Uint8Array; ciphertext: Uint8Array }> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`${transferId}:${chunkIndex}`);
  const plainCopy = plainBytes.slice().buffer as ArrayBuffer;
  const encrypted = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    plainCopy
  );
  return { iv, ciphertext: new Uint8Array(encrypted) };
}

export async function decryptStreamChunk(
  key: CryptoKey,
  iv: Uint8Array,
  cipherBytes: Uint8Array,
  transferId: string,
  chunkIndex: number
): Promise<Uint8Array> {
  const aad = new TextEncoder().encode(`${transferId}:${chunkIndex}`);
  const ivCopy = iv.slice();
  const cipherCopy = cipherBytes.slice().buffer as ArrayBuffer;
  const decrypted = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivCopy, additionalData: aad },
    key,
    cipherCopy
  );
  return new Uint8Array(decrypted);
}

/**
 * Trigger a browser save-to-storage download from a Blob without keeping base64 in memory.
 */
export function triggerLocalBlobDownload(blob: Blob, filename: string): string {
  const safeName = sanitizeOfflineFilename(filename);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
  }, 500);
  return url;
}

/**
 * Streaming file writer that prefers OPFS (real disk file, tiny RAM) when supported,
 * and falls back cleanly to chunked Blob parts without base64 expansion.
 */
export class OfflineStreamFileWriter {
  private fileHandle: FileSystemFileHandle | null = null;
  private writable: FileSystemWritableFileStream | null = null;
  private opfsFileName: string;
  private fallbackParts: Uint8Array[] = [];
  private mime: string;
  private safeName: string;
  bytesWritten = 0;

  constructor(transferId: string, filename: string, mime: string) {
    this.safeName = sanitizeOfflineFilename(filename);
    this.opfsFileName = `waqas_rx_${transferId.replace(/[^A-Za-z0-9_-]/g, '')}.part`;
    this.mime = mime || 'application/octet-stream';
  }

  async init(): Promise<void> {
    try {
      const storage = navigator?.storage as (StorageManager & {
        getDirectory?: () => Promise<FileSystemDirectoryHandle>;
      }) | undefined;
      if (typeof storage?.getDirectory === 'function') {
        const root = await storage.getDirectory();
        this.fileHandle = await root.getFileHandle(this.opfsFileName, { create: true });
        if (typeof this.fileHandle.createWritable === 'function') {
          this.writable = await this.fileHandle.createWritable({ keepExistingData: false });
        }
      }
    } catch {
      this.fileHandle = null;
      this.writable = null;
    }
  }

  async append(chunk: Uint8Array): Promise<void> {
    if (this.writable) {
      await this.writable.write(chunk.slice().buffer as ArrayBuffer);
    } else {
      this.fallbackParts.push(chunk.slice());
    }
    this.bytesWritten += chunk.byteLength;
  }

  async finalizeAsBlob(): Promise<Blob> {
    if (this.writable && this.fileHandle) {
      await this.writable.close();
      this.writable = null;
      const file = await this.fileHandle.getFile();
      return file.slice(0, file.size, this.mime);
    }
    const blob = new Blob(
      this.fallbackParts.map((p) => p.slice().buffer as ArrayBuffer),
      { type: this.mime }
    );
    this.fallbackParts = [];
    return blob;
  }

  async cleanup(): Promise<void> {
    try {
      if (this.writable) {
        await this.writable.close();
        this.writable = null;
      }
      const storage = navigator?.storage as (StorageManager & {
        getDirectory?: () => Promise<FileSystemDirectoryHandle>;
      }) | undefined;
      if (typeof storage?.getDirectory === 'function' && this.fileHandle) {
        const root = await storage.getDirectory();
        await root.removeEntry(this.opfsFileName);
      }
    } catch {
      // Ignore cleanup errors
    } finally {
      this.fileHandle = null;
      this.fallbackParts = [];
    }
  }

  get filename(): string {
    return this.safeName;
  }
}

export function calculateChunkCount(totalBytes: number, chunkSize = STREAM_CHUNK_BYTES): number {
  if (totalBytes <= 0) return 1;
  return Math.ceil(totalBytes / Math.max(1024, chunkSize));
}

export function calculateResumeByteOffset(chunkIndex: number, totalBytes: number, chunkSize = STREAM_CHUNK_BYTES): number {
  if (chunkIndex <= 0) return 0;
  return Math.min(Math.max(0, totalBytes), chunkIndex * Math.max(1024, chunkSize));
}
