import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inferAiMimeFromName,
  sanitizeAiMimeType,
  sniffAiBufferMime,
} from '../server/waqasAiMediaStore.ts';
import { cloudinaryKindForMime, describeCloudinaryError } from '../server/cloudinaryMedia.ts';

test('sanitizeAiMimeType and inferAiMimeFromName normalize mobile MIME variants', () => {
  assert.equal(sanitizeAiMimeType('image/jpg; charset=utf-8'), 'image/jpeg');
  assert.equal(sanitizeAiMimeType('audio/mp3'), 'audio/mpeg');
  assert.equal(sanitizeAiMimeType('audio/x-wav'), 'audio/wav');
  assert.equal(sanitizeAiMimeType('audio/x-m4a'), 'audio/mp4');
  assert.equal(sanitizeAiMimeType('audio/m4a'), 'audio/mp4');

  assert.equal(inferAiMimeFromName('photo.jpeg'), 'image/jpeg');
  assert.equal(inferAiMimeFromName('clip.mp4'), 'video/mp4');
  assert.equal(inferAiMimeFromName('voice.m4a'), 'audio/mp4');
  assert.equal(inferAiMimeFromName('notes.txt'), 'text/plain');
  assert.equal(inferAiMimeFromName('report.pdf'), 'application/pdf');
  assert.equal(inferAiMimeFromName('track.flac'), 'audio/flac');
});

test('sniffAiBufferMime accepts real files even when mobile browsers send application/octet-stream', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  assert.equal(sniffAiBufferMime(jpeg, 'application/octet-stream', 'avatar.jpg'), 'image/jpeg');

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(sniffAiBufferMime(png, '', 'shot.png'), 'image/png');

  const pdf = Buffer.from('%PDF-1.7\n...');
  assert.equal(sniffAiBufferMime(pdf, 'application/octet-stream', 'doc.pdf'), 'application/pdf');

  const ogg = Buffer.from('OggS\x00\x02');
  assert.equal(sniffAiBufferMime(ogg, 'application/octet-stream', 'voice.ogg'), 'audio/ogg');

  const txt = Buffer.from('Hello WAQAS CHAT\n');
  assert.equal(sniffAiBufferMime(txt, 'application/octet-stream', 'notes.txt'), 'text/plain');

  const mp4 = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x69, 0x73, 0x6f, 0x6d, // isom
  ]);
  assert.equal(sniffAiBufferMime(mp4, 'application/octet-stream', 'video.mp4'), 'video/mp4');
  assert.equal(sniffAiBufferMime(mp4, 'audio/x-m4a', 'voice.m4a'), 'audio/mp4');

  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f]);
  assert.equal(sniffAiBufferMime(webm, 'video/webm', 'note.webm'), 'video/webm');
  assert.equal(sniffAiBufferMime(webm, 'audio/webm', 'voice.webm'), 'audio/webm');

  // Still rejects spoofed binary / null-byte payloads
  const fakeExe = Buffer.from([0x4d, 0x5a, 0x00, 0x00, 0x03]);
  assert.equal(sniffAiBufferMime(fakeExe, 'application/octet-stream', 'notes.txt'), null);
  assert.equal(sniffAiBufferMime(fakeExe, 'application/x-msdownload', 'evil.exe'), null);
});

test('cloudinaryMedia classifies all WAQAS CHAT upload types and scrubs credentials from errors', () => {
  assert.equal(cloudinaryKindForMime('image/jpeg'), 'image');
  assert.equal(cloudinaryKindForMime('image/webp'), 'image');
  assert.equal(cloudinaryKindForMime('video/mp4'), 'video');
  assert.equal(cloudinaryKindForMime('audio/webm'), 'video');
  assert.equal(cloudinaryKindForMime('audio/mp4'), 'video');
  assert.equal(cloudinaryKindForMime('application/pdf'), 'raw');

  assert.match(describeCloudinaryError({ http_code: 401, message: 'Invalid API Key' }), /credentials/i);
  assert.match(describeCloudinaryError({ http_code: 401, message: 'cloud_name is disabled' }), /account is disabled/i);
  assert.match(describeCloudinaryError({ message: 'File size too large' }), /too large/i);
  assert.match(describeCloudinaryError({ http_code: 429, message: 'rate limit' }), /busy/i);
});
