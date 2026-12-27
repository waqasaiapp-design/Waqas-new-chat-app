import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import {
  base64ToBytesChunk,
  bytesToBase64Chunk,
  calculateChunkCount,
  calculateResumeByteOffset,
  computeTransferRateAndEta,
  decryptStreamChunk,
  encryptStreamChunk,
  formatEtaSeconds,
  formatTransferSpeed,
  MAX_STREAM_FILE_BYTES,
  sanitizeOfflineFilename,
  STREAM_CHUNK_BYTES,
  StreamingSha256,
} from '../src/lib/nearbyLargeTransfer';
import {
  MAX_NEARBY_FILE_BYTES,
  OFFLINE_STREAM_CHUNK_SIZE,
} from '../src/lib/nearbyProtocol';

describe('Nearby Chat 1 GB Streaming Offline File Transfer', () => {
  it('raises the transfer limit to 1 GB and uses 256 KB streaming chunks', () => {
    assert.equal(MAX_NEARBY_FILE_BYTES, 1024 * 1024 * 1024);
    assert.equal(MAX_STREAM_FILE_BYTES, 1024 * 1024 * 1024);
    assert.equal(OFFLINE_STREAM_CHUNK_SIZE, 256 * 1024);
    assert.equal(STREAM_CHUNK_BYTES, 256 * 1024);
  });

  it('computes exact chunk counts and resume byte offsets for 100 MB, 500 MB, and 1 GB files', () => {
    const mb100 = 100 * 1024 * 1024;
    const mb500 = 500 * 1024 * 1024;
    const gb1 = 1024 * 1024 * 1024;

    assert.equal(calculateChunkCount(mb100, STREAM_CHUNK_BYTES), 400);
    assert.equal(calculateChunkCount(mb500, STREAM_CHUNK_BYTES), 2000);
    assert.equal(calculateChunkCount(gb1, STREAM_CHUNK_BYTES), 4096);
    assert.equal(calculateResumeByteOffset(150, mb100, STREAM_CHUNK_BYTES), 150 * 256 * 1024);
    assert.equal(calculateResumeByteOffset(99999, mb100, STREAM_CHUNK_BYTES), mb100);
    assert.equal(calculateResumeByteOffset(0, mb100, STREAM_CHUNK_BYTES), 0);
  });

  it('StreamingSha256 matches FIPS 180-4 node:crypto SHA-256 across empty, unaligned, and multi-chunk 256 KB data', () => {
    // 1. Empty
    const emptyHasher = new StreamingSha256();
    assert.equal(
      emptyHasher.digestHex(),
      crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex')
    );

    // 2. Short string
    const textBytes = new TextEncoder().encode('WAQAS CHAT offline 1GB transfer');
    const textHasher = new StreamingSha256();
    textHasher.update(textBytes);
    assert.equal(
      textHasher.digestHex(),
      crypto.createHash('sha256').update(textBytes).digest('hex')
    );

    // 3. Exact 64-byte boundary
    const block64 = new Uint8Array(64);
    for (let i = 0; i < 64; i += 1) block64[i] = i;
    const b64Hasher = new StreamingSha256();
    b64Hasher.update(block64);
    assert.equal(
      b64Hasher.digestHex(),
      crypto.createHash('sha256').update(block64).digest('hex')
    );

    // 4. Multi-chunk 1.2 MB split into 256 KB streaming slices
    const totalLen = Math.floor(1.2 * 1024 * 1024) + 17;
    const full = new Uint8Array(totalLen);
    for (let i = 0; i < totalLen; i += 1) full[i] = (i * 31 + 7) & 0xff;
    const streamHasher = new StreamingSha256();
    for (let off = 0; off < totalLen; off += STREAM_CHUNK_BYTES) {
      streamHasher.update(full.subarray(off, Math.min(totalLen, off + STREAM_CHUNK_BYTES)));
    }
    assert.equal(
      streamHasher.digestHex(),
      crypto.createHash('sha256').update(full).digest('hex')
    );
  });

  it('encrypts and decrypts 256 KB chunks with per-chunk ECDH + AES-GCM-256 and rejects tampering', async () => {
    const alice = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveKey']
    );
    const bob = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveKey']
    );

    const aliceKey = await globalThis.crypto.subtle.deriveKey(
      { name: 'ECDH', public: bob.publicKey },
      alice.privateKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const bobKey = await globalThis.crypto.subtle.deriveKey(
      { name: 'ECDH', public: alice.publicKey },
      bob.privateKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    const chunk = new Uint8Array(STREAM_CHUNK_BYTES);
    for (let i = 0; i < chunk.length; i += 1) chunk[i] = i & 0xff;

    const { iv, ciphertext } = await encryptStreamChunk(aliceKey, chunk, 'sxfer_test_1', 3);
    const ivRoundTrip = base64ToBytesChunk(bytesToBase64Chunk(iv));
    const decrypted = await decryptStreamChunk(bobKey, ivRoundTrip, ciphertext, 'sxfer_test_1', 3);
    assert.deepEqual(decrypted, chunk);

    // Wrong chunk index must fail AAD check
    await assert.rejects(() =>
      decryptStreamChunk(bobKey, ivRoundTrip, ciphertext, 'sxfer_test_1', 4)
    );

    // Tampered byte must fail GCM authentication tag
    const tampered = ciphertext.slice();
    tampered[0] ^= 0xff;
    await assert.rejects(() =>
      decryptStreamChunk(bobKey, ivRoundTrip, tampered, 'sxfer_test_1', 3)
    );
  });

  it('sanitizes filenames safely and prevents path traversal', () => {
    assert.equal(sanitizeOfflineFilename('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeOfflineFilename('..\\..\\secret.pdf'), 'secret.pdf');
    assert.equal(sanitizeOfflineFilename('My Video: 2026*.mp4'), 'My Video_ 2026_.mp4');
    assert.ok(sanitizeOfflineFilename('...').startsWith('waqas_file_'));
  });

  it('calculates accurate transfer percentage, speed, and remaining ETA', () => {
    const rate = computeTransferRateAndEta(250 * 1024 * 1024, 1000 * 1024 * 1024, 10_000);
    assert.equal(rate.percent, 25);
    assert.equal(rate.speedBytesPerSec, 25 * 1024 * 1024);
    assert.equal(rate.etaSeconds, 30);
    assert.equal(formatTransferSpeed(rate.speedBytesPerSec), '25.0 MB/s');
    assert.equal(formatEtaSeconds(rate.etaSeconds), '30s');
    assert.equal(formatEtaSeconds(95), '1m 35s');
  });
});
