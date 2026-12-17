import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { initCleanupDb, parseServiceAccount, CREDENTIAL_FAILURE_MESSAGE } from '../server/adminCredentials.ts';
import { sweepExpiredStatusDocs, type StatusStore } from '../server/statusExpiry.ts';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const SECRET_MARK = privateKey.split('\n')[1];
const key = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'service_account', project_id: 'proj-1', client_email: 'cleanup@proj-1.iam.gserviceaccount.com', private_key: privateKey, ...over });

test('valid key parses; base64 and escaped-newline forms are accepted', () => {
  assert.equal(parseServiceAccount(key(), 'proj-1').ok, true);
  assert.equal(parseServiceAccount(Buffer.from(key()).toString('base64'), 'proj-1').ok, true);
  const escaped = key({ private_key: privateKey.replace(/\n/g, '\\n') });
  const r = parseServiceAccount(escaped, 'proj-1');
  assert.ok(r.ok && r.account.privateKey.includes('\n'));
});

test('missing, garbage, incomplete and wrong-project keys are rejected with a fixed reason', () => {
  assert.deepEqual(parseServiceAccount(undefined), { ok: false, reason: 'missing' });
  assert.deepEqual(parseServiceAccount('   '), { ok: false, reason: 'missing' });
  assert.deepEqual(parseServiceAccount('not json {'), { ok: false, reason: 'unreadable' });
  assert.deepEqual(parseServiceAccount(key({ private_key: 'nope' })), { ok: false, reason: 'incomplete' });
  assert.deepEqual(parseServiceAccount(key({ type: 'authorized_user' })), { ok: false, reason: 'incomplete' });
  assert.deepEqual(parseServiceAccount(key({ client_email: 'x' })), { ok: false, reason: 'incomplete' });
  assert.deepEqual(parseServiceAccount(key(), 'other-project'), { ok: false, reason: 'wrong_project' });
});

test('failure messages never contain key material', () => {
  for (const raw of [undefined, 'junk', key({ private_key: SECRET_MARK }), key()]) {
    const r = initCleanupDb(raw, 'other', { createDb: () => ({}) });
    if (!r.enabled) {
      assert.ok(!r.message.includes(SECRET_MARK));
      assert.ok(!r.message.includes('proj-1.iam'));
      assert.match(r.message, /cleanup disabled/i);
    }
  }
  assert.ok(Object.values(CREDENTIAL_FAILURE_MESSAGE).every((m) => !m.includes('BEGIN')));
});

test('init fails safely (no throw, no key in message) when Firebase Admin rejects the key', () => {
  const r = initCleanupDb(key(), 'proj-1', {
    createDb() {
      throw new Error(`bad key ${privateKey}`);
    },
  });
  assert.equal(r.enabled, false);
  if (!r.enabled) {
    assert.ok(!r.message.includes(SECRET_MARK));
    assert.match(r.message, /disabled/);
  }
});

test('init passes the parsed account to an isolated app factory only when valid', () => {
  let received: unknown;
  const r = initCleanupDb(key(), 'proj-1', { createDb: (a) => ((received = a), { db: true }) });
  assert.equal(r.enabled, true);
  assert.equal((received as { clientEmail: string }).clientEmail, 'cleanup@proj-1.iam.gserviceaccount.com');
  let called = false;
  initCleanupDb(undefined, 'proj-1', { createDb: () => ((called = true), {}) });
  assert.equal(called, false, 'no Admin app is created without a key');
});

test('cleanup with an enabled db deletes only expired statuses (end to end with a fake Firestore)', async () => {
  const NOW = 2_000_000_000_000;
  const docs = new Map([
    ['expired', { mediaUrl: '', expiresAtMs: NOW - 2 * 3600e3 }],
    ['live', { mediaUrl: '', expiresAtMs: NOW + 3600e3 }],
  ]);
  const store: StatusStore = {
    async listExpired(cutoff) {
      return [...docs].filter(([, d]) => d.expiresAtMs < cutoff).map(([id, d]) => ({ id, mediaUrl: d.mediaUrl }));
    },
    async deleteStatus(id) {
      docs.delete(id);
    },
  };
  const r = await sweepExpiredStatusDocs(store, async () => false, NOW);
  assert.equal(r.deletedDocs, 1);
  assert.deepEqual([...docs.keys()], ['live']);
});
