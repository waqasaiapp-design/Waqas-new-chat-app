import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  extractAiFilenameFromUrl,
  sniffAiBufferMime,
  WaqasAiMediaStore,
} from '../server/waqasAiMediaStore';
import {
  buildStyledImagePrompt,
  heuristicIntentFallback,
  mapUpstreamAiError,
  normalizeImageAspectRatio,
  normalizeVideoAspectRatio,
  normalizeVideoDuration,
  normalizeVideoResolution,
  WaqasAiService,
} from '../server/waqasAiService';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'waqas-ai-test-'));
}

describe('WaqasAiMediaStore — security & owner isolation', () => {
  it('sniffs real magic bytes and rejects disguised or invalid files', () => {
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const jpgBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
    const pdfBuf = Buffer.from('%PDF-1.7\n%test');
    const txtBuf = Buffer.from('Hello WAQAS AI', 'utf-8');
    const fakePng = Buffer.from('#!/bin/sh\necho pwned', 'utf-8');

    assert.equal(sniffAiBufferMime(pngBuf, 'image/png'), 'image/png');
    assert.equal(sniffAiBufferMime(jpgBuf, 'image/jpg'), 'image/jpeg');
    assert.equal(sniffAiBufferMime(pdfBuf, 'application/pdf'), 'application/pdf');
    assert.equal(sniffAiBufferMime(txtBuf, 'text/plain'), 'text/plain');
    assert.equal(sniffAiBufferMime(fakePng, 'image/png'), null);
    assert.equal(sniffAiBufferMime(Buffer.from([0x41, 0x00, 0x42]), 'text/plain'), null);
    assert.equal(sniffAiBufferMime(txtBuf, 'application/x-msdownload'), null);
  });

  it('blocks path traversal attempts cleanly', () => {
    const tmp = makeTempDir();
    const store = new WaqasAiMediaStore(tmp, 'test-hmac-secret-1234567890abcdef');
    assert.equal(store.resolveSafePath('../secret.txt'), null);
    assert.equal(store.resolveSafePath('foo/bar.png'), null);
    assert.equal(store.resolveSafePath('..\\secret.png'), null);
    assert.equal(store.resolveSafePath('x'), null);
    assert.ok(store.resolveSafePath('ai_123456_abcdef12.png'));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('strictly isolates media reads, tokens, and deletion by owner UID', () => {
    const tmp = makeTempDir();
    const store = new WaqasAiMediaStore(tmp, 'test-hmac-secret-1234567890abcdef');
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const saved = store.saveBuffer({
      ownerUid: 'userA',
      conversationId: 'conv1',
      buffer: pngBuf,
      mimeType: 'image/png',
      originalName: 'mountain.png',
      source: 'generated_image',
    });

    assert.equal(extractAiFilenameFromUrl(`/api/ai/media/${saved.filename}?token=abc`), saved.filename);
    assert.ok(store.getOwnedRecord(saved.filename, 'userA'));
    assert.equal(store.getOwnedRecord(saved.filename, 'userB'), null);
    assert.equal(store.mintMediaToken(saved.filename, 'userB'), null);

    const token = store.mintMediaToken(saved.filename, 'userA', 60_000);
    assert.ok(token);
    assert.equal(store.verifyMediaToken(saved.filename, token!.token).ok, true);
    assert.equal(store.verifyMediaToken('other_file_name.png', token!.token).ok, false);
    assert.equal(store.verifyMediaToken(saved.filename, `${token!.token}x`).ok, false);

    // User B cannot delete User A's file
    assert.equal(store.deleteOwned(saved.filename, 'userB'), false);
    assert.ok(store.getOwnedRecord(saved.filename, 'userA'));

    // User A deletes -> token is immediately revoked
    assert.equal(store.deleteOwned(saved.filename, 'userA'), true);
    assert.equal(store.verifyMediaToken(saved.filename, token!.token).ok, false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('WaqasAiService — intent routing, normalization, errors & quotas', () => {
  it('routes English, Roman Urdu, and Urdu script prompts accurately', () => {
    assert.equal(
      heuristicIntentFallback({
        text: 'What is artificial intelligence?',
        explicitMode: 'auto',
        hasUploadedImage: false,
        hasPreviousImage: false,
      }),
      'chat'
    );
    assert.equal(
      heuristicIntentFallback({
        text: 'WAQAS AI, create a beautiful realistic picture of a mountain landscape.',
        explicitMode: 'auto',
        hasUploadedImage: false,
        hasPreviousImage: false,
      }),
      'image_generate'
    );
    assert.equal(
      heuristicIntentFallback({
        text: 'Ek khoobsurat Pakistani village ki tasveer banao',
        explicitMode: 'auto',
        hasUploadedImage: false,
        hasPreviousImage: false,
      }),
      'image_generate'
    );
    assert.equal(
      heuristicIntentFallback({
        text: 'خوبصورت پہاڑوں کی تصویر بنائیں',
        explicitMode: 'auto',
        hasUploadedImage: false,
        hasPreviousImage: false,
      }),
      'image_generate'
    );
    assert.equal(
      heuristicIntentFallback({
        text: 'Make a cinematic video of a person walking in a beautiful park.',
        explicitMode: 'auto',
        hasUploadedImage: false,
        hasPreviousImage: false,
      }),
      'video_generate'
    );
    assert.equal(
      heuristicIntentFallback({
        text: 'What is in this picture?',
        explicitMode: 'auto',
        hasUploadedImage: true,
        hasPreviousImage: true,
      }),
      'chat'
    );
    assert.equal(
      heuristicIntentFallback({
        text: 'Make it brighter',
        explicitMode: 'auto',
        hasUploadedImage: false,
        hasPreviousImage: true,
      }),
      'image_edit'
    );
  });

  it('normalizes image/video options and builds styled/identity-aware prompts', () => {
    assert.equal(normalizeVideoAspectRatio('9:16'), '9:16');
    assert.equal(normalizeVideoAspectRatio('1:1'), '1:1');
    assert.equal(normalizeVideoAspectRatio('invalid'), '16:9');
    assert.equal(normalizeImageAspectRatio('4:3'), '4:3');
    assert.equal(normalizeImageAspectRatio('bad'), '1:1');
    assert.equal(normalizeVideoDuration('8s'), '8s');
    assert.equal(normalizeVideoDuration('99s'), '15s');
    assert.equal(normalizeVideoDuration('1s'), '3s');
    assert.equal(normalizeVideoResolution('1080p'), '1080p');
    assert.equal(normalizeVideoResolution('bogus'), '720p');

    const editPrompt = buildStyledImagePrompt('Make the sky warmer', 'cinematic', true);
    assert.match(editPrompt, /cinematic/i);
    assert.match(editPrompt, /facial identity/i);
  });

  it('maps upstream provider errors honestly without masking failures', () => {
    assert.equal(mapUpstreamAiError({ status: 403, message: 'PERMISSION_DENIED' }, 'video').code, 'billing_or_permission');
    assert.equal(mapUpstreamAiError({ status: 429, message: 'RESOURCE_EXHAUSTED' }, 'video').code, 'quota_exceeded');
    assert.equal(mapUpstreamAiError({ status: 404, message: 'NOT_FOUND' }, 'image').code, 'model_unavailable');
    assert.equal(mapUpstreamAiError(new Error('API_KEY_INVALID'), 'text').code, 'api_key_invalid');
    assert.equal(mapUpstreamAiError(new Error('PROHIBITED_CONTENT safety block'), 'image').code, 'safety_blocked');
  });

  it('enforces daily usage limits and tracks failures per user', () => {
    const tmp = makeTempDir();
    const store = new WaqasAiMediaStore(tmp, 'test-hmac-secret-1234567890abcdef');
    const svc = new WaqasAiService(tmp, store);

    const before = svc.getUsageReport('userA', true);
    assert.equal(before.used.text, 0);
    svc.recordUsage('userA', 'text', true);
    svc.recordUsage('userA', 'image', true);
    svc.recordUsage('userA', 'video', false);

    const after = svc.getUsageReport('userA', true);
    assert.equal(after.used.text, 1);
    assert.equal(after.used.image, 1);
    assert.equal(after.used.video, 0);
    assert.equal(after.used.failed, 1);
    assert.equal(after.ownerSummary?.totalRequests, 3);
    assert.equal(after.ownerSummary?.totalFailed, 1);

    // User B is completely isolated
    const other = svc.getUsageReport('userB', false);
    assert.equal(other.used.text, 0);
    assert.equal(other.ownerSummary, undefined);

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
