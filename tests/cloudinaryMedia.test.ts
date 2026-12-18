// Backend tests for server/cloudinaryMedia.ts.
// NOTE: uploads here go to a LOCAL MOCK Cloudinary server, not a real Cloudinary account.
process.env.CLOUDINARY_URL = 'cloudinary://testkey:testsecret@democloud?upload_prefix=http://127.0.0.1:19999';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const m = await import('../server/cloudinaryMedia.ts');

const calls: { method: string; url: string; body: string }[] = [];
let server: http.Server;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-'));

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d.toString('latin1')));
    req.on('end', () => {
      calls.push({ method: req.method || '', url: req.url || '', body });
      res.setHeader('content-type', 'application/json');
      if (req.url?.includes('/resources/')) {
        res.end(
          JSON.stringify({
            resources: [
              { public_id: 'waqas-chat/status/u/old', created_at: new Date(Date.now() - 30 * 3600e3).toISOString() },
              { public_id: 'waqas-chat/status/u/new', created_at: new Date().toISOString() },
            ],
          })
        );
      } else if (req.method === 'DELETE') {
        res.end(JSON.stringify({ deleted: {} }));
      } else {
        res.end(JSON.stringify({ secure_url: 'https://res.cloudinary.com/democloud/video/upload/v1/waqas-chat/status/u1/y.mov', public_id: 'waqas-chat/status/u1/y', resource_type: 'video' }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(19999, '127.0.0.1', r));
});
after(() => server.close());

test('CLOUDINARY_URL is detected from the environment (with query string)', () => {
  assert.equal(m.CLOUDINARY_ENABLED, true);
  assert.equal(m.CLOUDINARY_CLOUD_NAME, 'democloud');
});

test('size limits follow the Cloudinary free plan and avatars cap at 5 MB', () => {
  assert.equal(m.maxBytesForMime('image/jpeg', 'chat'), 10 * 1048576);
  assert.equal(m.maxBytesForMime('video/mp4', 'status'), 100 * 1048576);
  assert.equal(m.maxBytesForMime('audio/webm', 'chat'), 100 * 1048576);
  assert.equal(m.maxBytesForMime('application/pdf', 'chat'), 10 * 1048576);
  assert.equal(m.maxBytesForMime('image/png', 'avatar'), 5 * 1048576);
});

test('magic byte sniffing', () => {
  const w = (name: string, bytes: number[]) => {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, Buffer.from([...bytes, ...new Array(16).fill(0)]));
    return p;
  };
  assert.equal(m.sniffMediaKind(w('a.jpg', [0xff, 0xd8, 0xff, 0xe0])), 'image');
  assert.equal(m.sniffMediaKind(w('a.png', [0x89, 0x50, 0x4e, 0x47])), 'image');
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(8)]);
  fs.writeFileSync(path.join(tmp, 'a.mp4'), mp4);
  assert.equal(m.sniffMediaKind(path.join(tmp, 'a.mp4')), 'video');
  fs.writeFileSync(path.join(tmp, 'a.txt'), 'just text, not media at all');
  assert.equal(m.sniffMediaKind(path.join(tmp, 'a.txt')), 'other');
});

test('parseCloudinaryUrl extracts asset ids and rejects foreign URLs', () => {
  assert.deepEqual(m.parseCloudinaryUrl('https://res.cloudinary.com/democloud/video/upload/f_mp4,vc_h264/v12/waqas-chat/status/u1/a.mp4'), {
    publicId: 'waqas-chat/status/u1/a',
    resourceType: 'video',
  });
  assert.deepEqual(m.parseCloudinaryUrl('https://res.cloudinary.com/democloud/raw/upload/v1/waqas-chat/chat/u1/doc.pdf'), {
    publicId: 'waqas-chat/chat/u1/doc.pdf',
    resourceType: 'raw',
  });
  assert.equal(m.parseCloudinaryUrl('https://res.cloudinary.com/other/image/upload/v1/a.jpg'), null);
  assert.equal(m.parseCloudinaryUrl('http://res.cloudinary.com/democloud/image/upload/v1/a.jpg'), null);
  assert.equal(m.parseCloudinaryUrl('https://evil.example/democloud/image/upload/v1/a.jpg'), null);
});

test('uploads use the right folder/resource type per purpose, and return a URL', async () => {
  calls.length = 0;
  const f = path.join(tmp, 'f.bin');
  fs.writeFileSync(f, 'hello');
  const vid = await m.pushFileToCloudinary(f, { uid: 'u1', purpose: 'status', mime: 'video/quicktime', originalName: 'a.mov', size: 5 });
  assert.ok(vid.mediaUrl?.endsWith('.mp4') && vid.mediaUrl.includes('f_mp4'), 'mov is delivered as mp4');
  assert.equal(vid.mediaPublicId, 'waqas-chat/status/u1/y');
  await m.pushFileToCloudinary(f, { uid: 'u1', purpose: 'avatar', mime: 'image/heic', originalName: 'p.heic', size: 5 });
  await m.pushFileToCloudinary(f, { uid: 'u2', purpose: 'chat', mime: 'application/pdf', originalName: 'my doc.pdf', size: 5 });
  await m.pushFileToCloudinary(f, { uid: 'u2', purpose: 'chat', mime: 'audio/webm', originalName: 'v.webm', size: 5 });
  const summary = calls.map((c) => `${c.url.split('/').slice(3, 5).join('/')}|${(c.body.match(/name="folder"\r\n\r\n([^\r]*)/) || [])[1]}`);
  assert.deepEqual(summary, [
    'video/upload|waqas-chat/status/u1',
    'image/upload|waqas-chat/avatar/u1',
    'raw/upload|waqas-chat/chat/u2',
    'video/upload|waqas-chat/chat/u2',
  ]);
  assert.match(calls[1].body, /name="format"\r\n\r\njpg/, 'HEIC is converted to JPEG');
});

test('status sweeper deletes only assets older than 25 hours', async () => {
  calls.length = 0;
  await m.sweepExpiredStatusMedia();
  const del = calls.filter((c) => c.method === 'DELETE');
  assert.ok(del.length >= 1);
  assert.ok(del.every((c) => c.body.includes('waqas-chat%2Fstatus%2Fu%2Fold') || c.url.includes('old')));
  assert.ok(del.every((c) => !c.body.includes('/new') && !c.url.includes('%2Fnew')));
});

test('iPhone .mov files that start with a non-ftyp atom are recognised as video', () => {
  for (const atom of ['moov', 'mdat', 'wide', 'free']) {
    const f = path.join(tmp, `clip-${atom}.mov`);
    const head = Buffer.alloc(16);
    head.writeUInt32BE(0x100, 0);
    head.write(atom, 4, 'latin1');
    fs.writeFileSync(f, head);
    assert.equal(m.sniffMediaKind(f), 'video', atom);
  }
});

test('Cloudinary failures map to actionable messages without leaking secrets', () => {
  assert.match(m.describeCloudinaryError({ http_code: 401, message: 'Invalid api_key abc' }), /credentials/);
  assert.match(m.describeCloudinaryError({ message: 'File size too large. Got 20000000. Maximum is 10485760' }), /too large/);
  assert.match(m.describeCloudinaryError({ message: 'Invalid image file' }), /format/);
  assert.match(m.describeCloudinaryError({ http_code: 420, message: 'Rate Limit Exceeded' }), /busy/);
  assert.match(m.describeCloudinaryError(new Error('boom')), /try again/i);
});

test('deleteStatusAssetByUrl only deletes status assets, never chat or avatar media', async () => {
  calls.length = 0;
  const base = 'https://res.cloudinary.com/democloud';
  assert.equal(await m.deleteStatusAssetByUrl(`${base}/image/upload/v1/waqas-chat/chat/u1/a.jpg`), false);
  assert.equal(await m.deleteStatusAssetByUrl(`${base}/image/upload/v1/waqas-chat/avatar/u1/a.jpg`), false);
  assert.equal(await m.deleteStatusAssetByUrl('https://evil.example/image/upload/v1/waqas-chat/status/u1/a.jpg'), false);
  assert.equal(calls.length, 0, 'no Cloudinary call for foreign or non-status URLs');
  assert.equal(await m.deleteStatusAssetByUrl(`${base}/video/upload/f_mp4,vc_h264/v1/waqas-chat/status/u1/a.mp4`), true);
  assert.ok(calls.some((c) => /destroy/.test(c.url) && /waqas-chat%2Fstatus%2Fu1%2Fa|waqas-chat\/status\/u1\/a/.test(c.body + c.url)));
});

test('deleteStatusAssetByUrl enforces ownerUid when supplied', async () => {
  calls.length = 0;
  const base = 'https://res.cloudinary.com/democloud';
  assert.equal(
    await m.deleteStatusAssetByUrl(`${base}/image/upload/v1/waqas-chat/status/u1/a.jpg`, 'u2'),
    false
  );
  assert.equal(calls.length, 0, 'cross-user status delete must not call Cloudinary');
  assert.equal(
    await m.deleteStatusAssetByUrl(`${base}/image/upload/v1/waqas-chat/status/u1/a.jpg`, 'u1'),
    true
  );
  assert.equal(calls.length, 1);
});

test('getCloudinaryDiagnostic returns only non-secret status fields', () => {
  const diag = m.getCloudinaryDiagnostic();
  assert.equal(diag.enabled, true);
  assert.equal(diag.reason, 'configured_url');
  assert.equal(diag.cloudNameConfigured, true);
  const serialized = JSON.stringify(diag);
  assert.ok(!serialized.includes('testsecret'), 'secret must never appear in diagnostic');
  assert.ok(!serialized.includes('testkey'), 'api key must never appear in diagnostic');
});

