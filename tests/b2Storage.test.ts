import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  B2_MIN_PART_BYTES,
  buildMediaUrl,
  buildObjectKey,
  canDeleteKey,
  chooseProvider,
  decodeSession,
  describeB2Error,
  diagnoseB2Env,
  encodeSession,
  parseMediaUrl,
  parseObjectKey,
  planParts,
  safeFileName,
} from '../server/b2Storage';

const good = {
  B2_KEY_ID: '005a1b2c3d4e5f60000000001',
  B2_APPLICATION_KEY: 'K005abcdefghijklmnopqrstuvwxyz01234',
  B2_BUCKET_NAME: 'waqas-chat-media',
  B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
  B2_REGION: 'us-west-004',
};

test('diagnoseB2Env accepts a complete valid config', () => {
  const d = diagnoseB2Env(good);
  assert.deepEqual(d.missing, []);
  assert.deepEqual(d.problems, []);
  assert.ok(d.config);
});

test('diagnoseB2Env lists exactly the missing variables (names only)', () => {
  const d = diagnoseB2Env({ B2_KEY_ID: good.B2_KEY_ID });
  assert.deepEqual(d.missing, ['B2_APPLICATION_KEY', 'B2_BUCKET_NAME', 'B2_ENDPOINT', 'B2_REGION']);
  assert.equal(d.config, null);
});

test('diagnoseB2Env flags a malformed key id and never echoes values', () => {
  const secretish = 'my-secret-value-xyz';
  const d = diagnoseB2Env({ ...good, B2_KEY_ID: secretish });
  assert.equal(d.problems.length, 1);
  assert.ok(!JSON.stringify(d).includes(secretish));
});

test('diagnoseB2Env validates endpoint shape and region match', () => {
  assert.ok(diagnoseB2Env({ ...good, B2_ENDPOINT: 'http://s3.us-west-004.backblazeb2.com' }).problems.length);
  assert.ok(diagnoseB2Env({ ...good, B2_ENDPOINT: 'https://waqas-chat-media.s3.us-west-004.backblazeb2.com' }).problems.length);
  assert.ok(diagnoseB2Env({ ...good, B2_REGION: 'eu-central-003' }).problems.length);
  assert.ok(diagnoseB2Env({ ...good, B2_ENDPOINT: 'https://evil.example.com' }).problems.length);
});

test('chooseProvider prefers B2, keeps Cloudinary available, honours overrides', () => {
  assert.equal(chooseProvider({ b2: true, cloudinary: true }), 'b2');
  assert.equal(chooseProvider({ b2: false, cloudinary: true }), 'cloudinary');
  assert.equal(chooseProvider({ pref: 'cloudinary', b2: true, cloudinary: true }), 'cloudinary');
  assert.equal(chooseProvider({ pref: 'b2', b2: false, cloudinary: true }), 'cloudinary');
  assert.equal(chooseProvider({ b2: false, cloudinary: false }), 'local');
});

test('object keys are per-user, sanitised and parseable', () => {
  const key = buildObjectKey('uid_1/../x', 'chat', '../../my photo (1).jpg');
  assert.ok(!key.includes('..'));
  const p = parseObjectKey(key);
  assert.deepEqual(p, { purpose: 'chat', uid: 'uid_1x' });
  assert.equal(parseObjectKey('waqas-chat/chat/u/../../etc/passwd'), null);
  assert.equal(safeFileName('///'), '___');
});

test('media URLs verify only with the right signature and secret', () => {
  const key = buildObjectKey('alice', 'status', 'clip.mp4');
  const url = buildMediaUrl('secret-A', key);
  assert.equal(parseMediaUrl('secret-A', url), key);
  assert.equal(parseMediaUrl('secret-B', url), null);
  assert.equal(parseMediaUrl('secret-A', url.replace(/sig=.{4}/, 'sig=0000')), null);
  const other = buildMediaUrl('secret-A', buildObjectKey('bob', 'chat', 'a.png'));
  assert.equal(parseMediaUrl('secret-A', other.replace(/\?sig=.*/, url.slice(url.indexOf('?')))), null);
});

test('delete policy mirrors Cloudinary rules', () => {
  const chat = buildObjectKey('alice', 'chat', 'a.png');
  const status = buildObjectKey('alice', 'status', 'a.png');
  const avatar = buildObjectKey('alice', 'avatar', 'a.png');
  assert.equal(canDeleteKey(chat, 'bob', false), true);
  assert.equal(canDeleteKey(chat, 'bob', true), false);
  assert.equal(canDeleteKey(status, 'bob', false), false);
  assert.equal(canDeleteKey(status, 'alice', true), true);
  assert.equal(canDeleteKey(avatar, 'bob', false), false);
  assert.equal(canDeleteKey(avatar, 'alice', false), true);
  assert.equal(canDeleteKey(chat, '', false), false);
});

test('upload session tokens are tamper-proof and expire', () => {
  const s = { key: 'k', uploadId: 'u', uid: 'a', mime: 'video/mp4', name: 'n', size: 1, partSize: 5, totalParts: 1, purpose: 'chat' as const, exp: Date.now() + 1000 };
  const t = encodeSession('s', s);
  assert.deepEqual(decodeSession('s', t), s);
  assert.equal(decodeSession('x', t), null);
  assert.equal(decodeSession('s', t.replace(/^./, 'A')), null);
  assert.equal(decodeSession('s', t, s.exp + 1), null);
});

test('planParts respects B2 limits (5 MB min part, 10,000 parts max)', () => {
  assert.equal(planParts(1).totalParts, 1);
  const big = planParts(2 * 1024 ** 3);
  assert.ok(big.partSize >= B2_MIN_PART_BYTES && big.totalParts <= 10_000);
  const huge = planParts(5 * 1024 ** 4);
  assert.ok(huge.totalParts <= 10_000);
});

test('describeB2Error gives safe user text', () => {
  assert.match(describeB2Error({ name: 'InvalidAccessKeyId', $metadata: { httpStatusCode: 403 } }), /credentials/);
  assert.match(describeB2Error({ name: 'NoSuchUpload' }), /expired/);
  assert.match(describeB2Error({ name: 'SlowDown', $metadata: { httpStatusCode: 503 } }), /busy/);
});
