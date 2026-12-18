import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunk, computeStatusAudience, isStatusVisibleToViewer } from '../src/lib/statusAudience.ts';
import { EXPIRY_GRACE_MS, sweepExpiredStatusDocs, type StatusStore } from '../server/statusExpiry.ts';

const NOW = 1_800_000_000_000;

test('audience: contacts mode shares with everyone known except blocked and self', () => {
  const a = computeStatusAudience({ mode: 'contacts', ownerUid: 'me', candidateUids: ['a', 'b', 'me', 'c'], blockedUids: ['c'] });
  assert.deepEqual(a, ['a', 'b']);
});

test('audience: except mode removes excluded contacts', () => {
  const a = computeStatusAudience({ mode: 'except', ownerUid: 'me', candidateUids: ['a', 'b', 'c'], excludedUids: ['b'] });
  assert.deepEqual(a, ['a', 'c']);
});

test('audience: only mode is exactly the selection (minus blocked), never other contacts', () => {
  const a = computeStatusAudience({ mode: 'only', ownerUid: 'me', candidateUids: ['a', 'b', 'c'], includedUids: ['b', 'x'], blockedUids: ['x'] });
  assert.deepEqual(a, ['b']);
});

test('audience: everyone mode still lists friends so they are found by targeted queries', () => {
  const a = computeStatusAudience({ mode: 'everyone', ownerUid: 'me', candidateUids: ['a', 'b'] });
  assert.deepEqual(a, ['a', 'b']);
});

test('audience is capped at 500 uids', () => {
  const many = Array.from({ length: 800 }, (_, i) => `u${i}`);
  assert.equal(computeStatusAudience({ mode: 'contacts', ownerUid: 'me', candidateUids: many }).length, 500);
});

test('visibility: shared, public, own, expired and blocked cases', () => {
  const shared = { uid: 'a', visibleTo: ['me'], expiresAtMs: NOW + 1000 };
  const other = { uid: 'a', visibleTo: ['zed'], expiresAtMs: NOW + 1000 };
  const pub = { uid: 'a', visibleTo: [], everyoneExpiresAtMs: NOW + 1000, expiresAtMs: NOW + 1000 };
  assert.equal(isStatusVisibleToViewer(shared, 'me', NOW), true);
  assert.equal(isStatusVisibleToViewer(other, 'me', NOW), false);
  assert.equal(isStatusVisibleToViewer(pub, 'me', NOW), true);
  assert.equal(isStatusVisibleToViewer({ uid: 'me', expiresAtMs: NOW + 1 }, 'me', NOW), true);
  assert.equal(isStatusVisibleToViewer({ ...shared, expiresAtMs: NOW - 1 }, 'me', NOW), false);
  assert.equal(isStatusVisibleToViewer(shared, 'me', NOW, new Set(['a'])), false);
  assert.equal(isStatusVisibleToViewer({ uid: 'a', expiresAtMs: NOW + 1 }, 'me', NOW), false, 'legacy docs without visibleTo stay private');
});

test('friend batches stay within the Firestore "in" limit of 30', () => {
  const groups = chunk(Array.from({ length: 65 }, (_, i) => `f${i}`), 30);
  assert.deepEqual(groups.map((g) => g.length), [30, 30, 5]);
});

function fakeStore(docs: { id: string; mediaUrl: string; expiresAtMs: number }[]) {
  const deleted: string[] = [];
  const store: StatusStore = {
    async listExpired(cutoff, limit) {
      return docs.filter((d) => d.expiresAtMs < cutoff && !deleted.includes(d.id)).slice(0, limit);
    },
    async deleteStatus(id) {
      deleted.push(id);
    },
  };
  return { store, deleted };
}

test('expiry sweep: removes expired docs and media, keeps live and in-grace statuses', async () => {
  const { store, deleted } = fakeStore([
    { id: 'old', mediaUrl: 'https://res.cloudinary.com/c/image/upload/v1/waqas-chat/status/u/a.jpg', expiresAtMs: NOW - EXPIRY_GRACE_MS - 1 },
    { id: 'text', mediaUrl: '', expiresAtMs: NOW - EXPIRY_GRACE_MS - 5 },
    { id: 'grace', mediaUrl: 'x', expiresAtMs: NOW - 1000 },
    { id: 'live', mediaUrl: 'y', expiresAtMs: NOW + 1000 },
  ]);
  const media: string[] = [];
  const r = await sweepExpiredStatusDocs(store, async (u) => (media.push(u), true), NOW);
  assert.deepEqual(deleted.sort(), ['old', 'text']);
  assert.equal(media.length, 1);
  assert.deepEqual(r, { scanned: 2, deletedDocs: 2, deletedMedia: 1, failed: 0 });
});

test('expiry sweep: a failed media delete keeps the document so the next run retries', async () => {
  const { store, deleted } = fakeStore([{ id: 's1', mediaUrl: 'm', expiresAtMs: NOW - EXPIRY_GRACE_MS - 1 }]);
  const r = await sweepExpiredStatusDocs(store, async () => { throw new Error('cloudinary down'); }, NOW);
  assert.equal(deleted.length, 0);
  assert.equal(r.failed, 1);
  const r2 = await sweepExpiredStatusDocs(store, async () => true, NOW);
  assert.deepEqual(deleted, ['s1']);
  assert.equal(r2.deletedDocs, 1);
});

test('buildStatusAudience clears stale includedUids/excludedUids and keeps friends in visibleTo for everyone', async () => {
  const { buildStatusAudience } = await import('../src/lib/statusVisibility.ts');

  const contactsOut = buildStatusAudience({
    ownerUid: 'me',
    privacyMode: 'contacts',
    contactUids: ['b', 'a'],
    allowedViewerUids: ['c'],
    directPeerUids: ['d'],
    blockedUids: ['d'],
    excludedUids: ['a'],
    includedUids: ['z'],
  });
  assert.deepEqual(contactsOut, {
    excludedUids: [],
    includedUids: [],
    visibleTo: ['a', 'b', 'c'],
  });

  const exceptOut = buildStatusAudience({
    ownerUid: 'me',
    privacyMode: 'except',
    contactUids: ['a', 'b', 'c'],
    allowedViewerUids: [],
    directPeerUids: [],
    blockedUids: [],
    excludedUids: ['b'],
    includedUids: ['z'],
  });
  assert.deepEqual(exceptOut, {
    excludedUids: ['b'],
    includedUids: [],
    visibleTo: ['a', 'c'],
  });

  const onlyOut = buildStatusAudience({
    ownerUid: 'me',
    privacyMode: 'only',
    contactUids: ['a', 'b'],
    allowedViewerUids: [],
    directPeerUids: [],
    blockedUids: ['x'],
    excludedUids: ['a'],
    includedUids: ['b', 'x'],
  });
  assert.deepEqual(onlyOut, {
    excludedUids: [],
    includedUids: ['b'],
    visibleTo: ['b'],
  });

  const everyoneOut = buildStatusAudience({
    ownerUid: 'me',
    privacyMode: 'everyone',
    contactUids: ['b', 'a'],
    allowedViewerUids: [],
    directPeerUids: ['c'],
    blockedUids: ['c'],
    excludedUids: ['a'],
    includedUids: ['b'],
  });
  assert.deepEqual(everyoneOut, {
    excludedUids: [],
    includedUids: [],
    visibleTo: ['a', 'b'],
  });
});

