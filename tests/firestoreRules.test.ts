// Firestore security-rule tests for statuses. They run against the Firebase Firestore EMULATOR
// (not the production database). Run with: npm run test:rules
// Skipped automatically when the emulator is not running.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
const pkg = '@firebase/rules-unit-testing';
const fb = 'firebase/firestore';

describe('status Firestore rules', { skip: !emulatorHost }, async () => {
  const rut: any = emulatorHost ? await import(pkg) : null;
  const fs_: any = emulatorHost ? await import(fb) : null;
  let env: any;
  const NOW = Date.now();
  const mediaOf = (uid: string) => `https://res.cloudinary.com/demo/video/upload/f_mp4,vc_h264/v1/waqas-chat/status/${uid}/clip.mp4`;

  const ctx = (uid: string, verified = true) =>
    env.authenticatedContext(uid, { email_verified: verified }).firestore();

  function status(over: Record<string, unknown> = {}) {
    return {
      uid: 'alice', authorName: 'Alice', authorPhoto: '', type: 'text', text: 'hi', bgColor: '#15803D',
      fontStyle: 'sans', mediaUrl: '', caption: '', privacy: 'contacts', privacyMode: 'contacts',
      excludedUids: [], includedUids: [], visibleTo: ['bob'],
      createdAt: fs_.serverTimestamp(), expiresAtMs: NOW + 24 * 3600e3,
      ...over,
    };
  }
  const seed = async (id: string, data: Record<string, unknown>) =>
    env.withSecurityRulesDisabled(async (c: any) => {
      await fs_.setDoc(fs_.doc(c.firestore(), 'statuses', id), { ...status(), createdAt: new Date(), ...data });
    });

  before(async () => {
    env = await rut.initializeTestEnvironment({
      projectId: 'demo-status-rules',
      firestore: { rules: fs.readFileSync(path.resolve('firestore.rules'), 'utf8') },
    });
  });
  after(async () => env?.cleanup());

  const statuses = (db: any) => fs_.collection(db, 'statuses');
  const q = fs_.query, w = fs_.where;

  test('author can publish; spoofed uid, foreign media owner and unverified accounts are rejected', async () => {
    await rut.assertSucceeds(fs_.setDoc(fs_.doc(ctx('alice'), 'statuses', 's_ok'), status()));
    await rut.assertSucceeds(fs_.setDoc(fs_.doc(ctx('alice'), 'statuses', 's_vid'), status({ type: 'video', mediaUrl: mediaOf('alice') })));
    await rut.assertFails(fs_.setDoc(fs_.doc(ctx('mallory'), 'statuses', 's_spoof'), status()));
    await rut.assertFails(fs_.setDoc(fs_.doc(ctx('mallory'), 'statuses', 's_steal'), status({ uid: 'mallory', type: 'video', mediaUrl: mediaOf('alice') })));
    await rut.assertFails(fs_.setDoc(fs_.doc(ctx('mallory'), 'statuses', 's_chat'), status({ uid: 'mallory', type: 'image', mediaUrl: 'https://res.cloudinary.com/demo/image/upload/v1/waqas-chat/chat/alice/x.jpg' })));
    // Statuses written by older app versions have no visibleTo; they must still be accepted (not owner-visible only).
    const { visibleTo, ...legacy } = status();
    await rut.assertSucceeds(fs_.setDoc(fs_.doc(ctx('alice'), 'statuses', 's_legacy'), legacy));
    await rut.assertFails(fs_.setDoc(fs_.doc(ctx('alice', false), 'statuses', 's_unv'), status()));
  });

  test('24h expiry cannot be stretched and non-owner media URLs are rejected', async () => {
    await rut.assertSucceeds(fs_.setDoc(fs_.doc(ctx('alice'), 'statuses', 's_e3'), status({ privacy: 'everyone', privacyMode: 'everyone' })));
    await rut.assertFails(fs_.setDoc(fs_.doc(ctx('alice'), 'statuses', 's_long'), status({ expiresAtMs: NOW + 30 * 24 * 3600e3 })));
    await rut.assertFails(fs_.setDoc(fs_.doc(ctx('alice'), 'statuses', 's_evil'), status({ type: 'image', mediaUrl: 'https://evil.example/x.jpg' })));
    await rut.assertSucceeds(fs_.setDoc(fs_.doc(ctx('alice'), 'statuses', 's_local'), status({ type: 'image', mediaUrl: '/api/media/123-abc.jpg' })));
  });

  test('privacy: only people in visibleTo can read a contacts-only status', async () => {
    await seed('p1', { visibleTo: ['bob'] });
    await rut.assertSucceeds(fs_.getDoc(fs_.doc(ctx('bob'), 'statuses', 'p1')));
    await rut.assertSucceeds(fs_.getDoc(fs_.doc(ctx('alice'), 'statuses', 'p1')));
    await rut.assertFails(fs_.getDoc(fs_.doc(ctx('carol'), 'statuses', 'p1')));
    await rut.assertFails(fs_.getDoc(fs_.doc(ctx('carol', false), 'statuses', 'p1')));
  });

  test('privacy: list queries only work when constrained to what the viewer may read', async () => {
    await rut.assertFails(fs_.getDocs(q(statuses(ctx('carol')), fs_.limit(50))), 'unfiltered list');
    await rut.assertFails(fs_.getDocs(q(statuses(ctx('carol')), w('visibleTo', 'array-contains', 'bob'), fs_.limit(50))), 'asking as someone else');
    await rut.assertFails(fs_.getDocs(q(statuses(ctx('carol')), w('uid', '==', 'alice'), fs_.limit(50))), 'by author only');
    await rut.assertFails(fs_.getDocs(q(statuses(ctx('bob')), w('expiresAtMs', '>', 0), fs_.limit(50))), 'old open expiry query');
    const own = await rut.assertSucceeds(fs_.getDocs(q(statuses(ctx('alice')), w('uid', '==', 'alice'), fs_.limit(50))));
    assert.ok(own.size >= 1);
    const shared = await rut.assertSucceeds(fs_.getDocs(q(statuses(ctx('bob')), w('visibleTo', 'array-contains', 'bob'), fs_.limit(100))));
    assert.ok(shared.docs.some((d: any) => d.id === 'p1'));
    const carol = await rut.assertSucceeds(fs_.getDocs(q(statuses(ctx('carol')), w('visibleTo', 'array-contains', 'carol'), fs_.limit(100))));
    assert.equal(carol.docs.filter((d: any) => d.data().uid === 'alice' && d.data().privacy === 'contacts').length, 0);
  });

  test('friend-batch query (uid in [...] + visibleTo contains me) works and excludes non-friends', async () => {
    const res = await rut.assertSucceeds(
      fs_.getDocs(q(statuses(ctx('bob')), w('uid', 'in', ['alice', 'zed']), w('visibleTo', 'array-contains', 'bob'), fs_.limit(100)))
    );
    assert.ok(res.size >= 1 && res.docs.every((d: any) => d.data().visibleTo.includes('bob')));
  });

  test('public "everyone" statuses are listable by anyone via the everyone query only', async () => {
    const pub = q(statuses(ctx('carol')), w('privacyMode', '==', 'everyone'), fs_.limit(100));
    const res = await rut.assertSucceeds(fs_.getDocs(pub));
    assert.ok(res.size >= 1);
    assert.ok(res.docs.every((d: any) => d.data().privacy === 'everyone'));
  });

  test('blocked users cannot read or view a status, in either direction', async () => {
    await seed('b1', { privacy: 'everyone', privacyMode: 'everyone', visibleTo: [] });
    await rut.assertSucceeds(fs_.getDoc(fs_.doc(ctx('erin'), 'statuses', 'b1')));
    await env.withSecurityRulesDisabled(async (c: any) => {
      await fs_.setDoc(fs_.doc(c.firestore(), 'users', 'alice', 'blockedUsers', 'erin'), { blockedUid: 'erin', blocked: true });
    });
    await rut.assertFails(fs_.getDoc(fs_.doc(ctx('erin'), 'statuses', 'b1')));
    await rut.assertSucceeds(fs_.getDoc(fs_.doc(ctx('alice'), 'statuses', 'b1')));
  });

  test('"only share with" status is invisible to other contacts', async () => {
    await seed('only1', { privacyMode: 'only', includedUids: ['bob'], visibleTo: ['bob'] });
    await rut.assertSucceeds(fs_.getDoc(fs_.doc(ctx('bob'), 'statuses', 'only1')));
    await rut.assertFails(fs_.getDoc(fs_.doc(ctx('dave'), 'statuses', 'only1')));
  });

  test('viewed state: a viewer writes and reads only their own record', async () => {
    await seed('v1', { visibleTo: ['bob'] });
    const view = (uid: string) => ({ viewerUid: uid, viewerName: uid, viewedAt: fs_.serverTimestamp() });
    const vdoc = (db: any, uid: string) => fs_.doc(db, 'statuses', 'v1', 'viewers', uid);
    await rut.assertSucceeds(fs_.setDoc(vdoc(ctx('bob'), 'bob'), view('bob')));
    await rut.assertFails(fs_.setDoc(vdoc(ctx('bob'), 'carol'), view('carol')), 'forge a view for someone else');
    await rut.assertFails(fs_.setDoc(vdoc(ctx('carol'), 'carol'), view('carol')), 'not allowed to see status');
    await rut.assertFails(fs_.setDoc(vdoc(ctx('bob'), 'bob'), view('bob')), 'update existing view');
    await rut.assertSucceeds(fs_.getDoc(vdoc(ctx('bob'), 'bob')), 'own record');
    await rut.assertFails(fs_.getDoc(vdoc(ctx('carol'), 'bob')), 'someone elses record');
    await rut.assertFails(fs_.getDocs(fs_.collection(ctx('bob'), 'statuses', 'v1', 'viewers')), 'viewer cannot list');
    const list = await rut.assertSucceeds(fs_.getDocs(fs_.collection(ctx('alice'), 'statuses', 'v1', 'viewers')));
    assert.equal(list.size, 1);
    await rut.assertFails(fs_.deleteDoc(vdoc(ctx('bob'), 'bob')), 'viewer cannot delete');
  });

  test('viewed state: cannot view an expired status', async () => {
    await seed('v_exp', { visibleTo: ['bob'], expiresAtMs: NOW - 1000 });
    await rut.assertFails(
      fs_.setDoc(fs_.doc(ctx('bob'), 'statuses', 'v_exp', 'viewers', 'bob'), { viewerUid: 'bob', viewerName: 'bob', viewedAt: fs_.serverTimestamp() })
    );
  });

  test('delete: only the author, who clears view records first', async () => {
    await seed('d1', { visibleTo: ['bob'] });
    await rut.assertSucceeds(fs_.setDoc(fs_.doc(ctx('bob'), 'statuses', 'd1', 'viewers', 'bob'), { viewerUid: 'bob', viewerName: 'bob', viewedAt: fs_.serverTimestamp() }));
    await rut.assertFails(fs_.deleteDoc(fs_.doc(ctx('bob'), 'statuses', 'd1')), 'friend cannot delete');
    await rut.assertFails(fs_.deleteDoc(fs_.doc(ctx('carol'), 'statuses', 'd1')), 'stranger cannot delete');
    await rut.assertSucceeds(fs_.deleteDoc(fs_.doc(ctx('alice'), 'statuses', 'd1', 'viewers', 'bob')));
    await rut.assertSucceeds(fs_.deleteDoc(fs_.doc(ctx('alice'), 'statuses', 'd1')));
    await rut.assertFails(fs_.updateDoc(fs_.doc(ctx('alice'), 'statuses', 'p1'), { text: 'edit' }), 'statuses are immutable');
  });
});
