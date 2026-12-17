import assert from 'node:assert/strict';
import {
  buildShareFingerprint,
  classifyFileItem,
  formatShareDuration,
  isDownloadShareItem,
  shouldSkipRestrictedFolder,
} from '../src/lib/waqasShareClassifier';
import { reconcileShareLibraryPartition } from '../src/lib/waqasShareStore';
import {
  computeShareItemSha256,
  readShareItemChunkBytes,
  sha256HexBytes,
  verifyReceivedBlobSha256,
} from '../src/lib/waqasShareTransfer';
import { encodeCompactInviteToken, MAX_COMPACT_QR_BYTES } from '../src/lib/nearbyProtocol';
import { ShareDiscoveredItem } from '../src/types/waqasShare';

async function runTests() {
  console.log('1) Testing full-phone file categorization, Downloads matching & duration formatting...');
  assert.equal(
    classifyFileItem({ fileName: 'IMG_001.jpg', folderPath: 'DCIM/Camera' }).subcategory,
    'camera-photos'
  );
  assert.equal(
    classifyFileItem({ fileName: 'Screenshot_2026.png', folderPath: 'Pictures/Screenshots' }).subcategory,
    'screenshots'
  );
  assert.equal(
    classifyFileItem({ fileName: 'IMG-WA01.jpg', folderPath: 'WhatsApp/Media/WhatsApp Images' }).subcategory,
    'whatsapp-images'
  );
  assert.equal(
    classifyFileItem({ fileName: 'screenrec.mp4', folderPath: 'Movies/ScreenRecordings' }).subcategory,
    'screen-recordings'
  );
  assert.equal(
    classifyFileItem({ fileName: 'VID-WA01.mp4', folderPath: 'WhatsApp/Media/WhatsApp Video' }).subcategory,
    'whatsapp-videos'
  );
  assert.equal(
    classifyFileItem({ fileName: 'PTT-202601.opus', folderPath: 'WhatsApp/Media/WhatsApp Voice Notes' }).subcategory,
    'voice-messages'
  );
  assert.equal(
    classifyFileItem({ fileName: 'Rec_01.m4a', folderPath: 'Recordings' }).subcategory,
    'voice-recordings'
  );
  assert.equal(
    classifyFileItem({ fileName: 'Invoice.pdf', folderPath: 'Download' }).subcategory,
    'pdf'
  );
  assert.equal(
    classifyFileItem({ fileName: 'Contract.docx', folderPath: 'Documents' }).subcategory,
    'word'
  );
  assert.equal(
    classifyFileItem({ fileName: 'Ledger.xlsx', folderPath: 'Documents' }).subcategory,
    'excel'
  );
  assert.equal(
    classifyFileItem({ fileName: 'Slides.pptx', folderPath: 'Documents' }).subcategory,
    'powerpoint'
  );
  assert.equal(
    classifyFileItem({ fileName: 'Archive.rar', folderPath: 'Download' }).subcategory,
    'archives'
  );
  assert.equal(
    classifyFileItem({ fileName: 'WAQAS_App.apk', folderPath: 'Download' }).subcategory,
    'downloaded-apks'
  );

  assert.equal(formatShareDuration(65), '1:05');
  assert.equal(formatShareDuration(3661), '1:01:01');
  assert.equal(formatShareDuration(undefined), '');

  assert.equal(shouldSkipRestrictedFolder('Android/data/com.whatsapp/cache'), true);
  assert.equal(shouldSkipRestrictedFolder('DCIM/.thumbnails'), true);
  assert.equal(shouldSkipRestrictedFolder('WhatsApp/Media/WhatsApp Images'), false);
  assert.equal(shouldSkipRestrictedFolder('DCIM/Camera'), false);

  console.log('2) Testing incremental scanner deduplication, metadata refresh, rename & deletion pruning...');
  const baseTime = 1700000000000;
  const itemA: ShareDiscoveredItem = {
    id: 'and_shr_pho_101',
    fingerprint: buildShareFingerprint({
      sourceOrigin: 'android-mediastore',
      androidMediaId: 'photo:101',
      fileName: 'pic1.jpg',
      sizeBytes: 4096,
    }),
    kind: 'photo',
    subcategory: 'camera-photos',
    name: 'pic1',
    fileName: 'pic1.jpg',
    folderName: 'Camera',
    folderPath: 'DCIM/Camera',
    sizeBytes: 4096,
    modifiedAtMs: baseTime,
    addedAtMs: baseTime,
    extension: 'jpg',
    mimeType: 'image/jpeg',
    thumbnailDataUrl: 'data:image/jpeg;base64,CACHEDTHUMB',
    canShareBinary: true,
    androidMediaId: '101',
    sourceOrigin: 'android-mediastore',
  };
  const itemB: ShareDiscoveredItem = {
    ...itemA,
    id: 'and_shr_pho_102',
    fingerprint: buildShareFingerprint({
      sourceOrigin: 'android-mediastore',
      androidMediaId: 'photo:102',
      fileName: 'pic2.jpg',
      sizeBytes: 8192,
    }),
    name: 'pic2',
    fileName: 'pic2.jpg',
    folderName: 'Download',
    folderPath: 'Download',
    sizeBytes: 8192,
    androidMediaId: '102',
  };

  assert.equal(isDownloadShareItem(itemA), false);
  assert.equal(isDownloadShareItem(itemB), true);

  // Rescan where itemA was renamed & gained durationSec, itemB deleted, and duplicate sent in batch
  const renamedA: ShareDiscoveredItem = {
    ...itemA,
    name: 'pic1_renamed',
    fileName: 'pic1_renamed.jpg',
    durationSec: 42,
    thumbnailDataUrl: '',
  };
  const rec = reconcileShareLibraryPartition({
    existingPartition: [itemA, itemB],
    incomingEntries: [renamedA, renamedA], // deliberate intra-batch duplicate
  });
  assert.equal(rec.toUpsert.length, 1);
  assert.equal(rec.toUpsert[0].id, 'and_shr_pho_101');
  assert.equal(rec.toUpsert[0].durationSec, 42);
  assert.equal(rec.toUpsert[0].thumbnailDataUrl, 'data:image/jpeg;base64,CACHEDTHUMB');
  assert.equal(rec.toDeleteIds.length, 1);
  assert.equal(rec.toDeleteIds[0], 'and_shr_pho_102');

  console.log('3) Testing chunked streaming slice read & SHA-256 verification (standard + >150MB sampled parity)...');
  const payload = new Uint8Array(70_000);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31) & 0xff;
  const blob = new Blob([payload], { type: 'application/octet-stream' });
  const c0 = await readShareItemChunkBytes(itemA, blob, 0, 24_576);
  const c1 = await readShareItemChunkBytes(itemA, blob, 24_576, 24_576);
  const c2 = await readShareItemChunkBytes(itemA, blob, 49_152, 70_000 - 49_152);
  const reassembled = new Uint8Array(c0.length + c1.length + c2.length);
  reassembled.set(c0, 0);
  reassembled.set(c1, c0.length);
  reassembled.set(c2, c0.length + c1.length);
  assert.equal(await sha256HexBytes(reassembled), await sha256HexBytes(payload));

  // Verify small blob hash parity
  const smallExpected = await computeShareItemSha256({ ...itemA, sizeBytes: blob.size }, blob);
  assert.equal(await verifyReceivedBlobSha256(blob, smallExpected), true);

  // Verify >150MB sampled hash parity using synthetic Blob slices without 155MB RAM spike
  const reusedPart = new Uint8Array(5 * 1024 * 1024).fill(7);
  const sparseLargeParts: BlobPart[] = [];
  for (let i = 0; i < 32; i += 1) sparseLargeParts.push(reusedPart); // 160 MB composed of 1 shared 5MB buffer
  const bigBlob = new Blob(sparseLargeParts, { type: 'video/mp4' });
  const bigExpected = await computeShareItemSha256({ ...itemA, sizeBytes: bigBlob.size }, bigBlob);
  assert.equal(await verifyReceivedBlobSha256(bigBlob, bigExpected), true);

  console.log('4) Testing compact QR token byte size limit...');
  const qr = encodeCompactInviteToken({
    v: 2,
    inviteId: 'shinv_abc123',
    pairingCode: '48291034',
    hostName: 'Waqas Ahmad Phone',
    hostOrigin: 'http://192.168.43.1:3000',
    expiresAt: Date.now() + 300_000,
  });
  assert.ok(qr.startsWith('WN2:'));
  assert.ok(qr.length <= MAX_COMPACT_QR_BYTES);

  console.log('ALL WAQAS SHARE CORE VERIFICATION CHECKS PASSED.');
}

runTests().catch((err) => {
  console.error('Verification failed:', err);
  process.exit(1);
});
