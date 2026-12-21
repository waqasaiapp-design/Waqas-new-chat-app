import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canTransitionFriendRequest,
  friendPairId,
  normalizeExactEmail,
  resolveRelationshipState,
} from '../src/lib/friendUtils';
import { buildStatusAudience, canViewerSeeStatus } from '../src/lib/statusVisibility';
import {
  extractStatusFilenameFromUrl,
  getShareAcrossAppsConfigStatus,
  STATUS_MEDIA_TOKEN_TTL_MS,
  StatusPrivacyService,
} from '../server/statusPrivacyService';
import type { StatusUpdate } from '../src/types/chat';

function makeStatus(overrides: Partial<StatusUpdate>): StatusUpdate {
  return {
    id: 'st_1',
    uid: 'userA',
    authorName: 'Account A',
    authorPhoto: '',
    type: 'text',
    text: 'Hello',
    bgColor: '#15803D',
    mediaUrl: '',
    caption: '',
    privacy: 'contacts',
    privacyMode: 'contacts',
    excludedUids: [],
    includedUids: [],
    visibleTo: [],
    allowSharing: true,
    createdAt: Date.now(),
    expiresAtMs: Date.now() + 24 * 60 * 60 * 1000,
    ...overrides,
  };
}

test('normalizeExactEmail validates and normalizes Gmail addresses', () => {
  assert.equal(normalizeExactEmail('  Friend@Gmail.COM '), 'friend@gmail.com');
  assert.equal(normalizeExactEmail(''), null);
  assert.equal(normalizeExactEmail('partial'), null);
  assert.equal(normalizeExactEmail('bad email@gmail.com'), null);
  assert.equal(normalizeExactEmail('user@domain'), null);
});

test('friendPairId is deterministic regardless of argument order', () => {
  assert.equal(friendPairId('userA', 'userB'), friendPairId('userB', 'userA'));
  assert.equal(friendPairId('userB', 'userA'), 'userA__userB');
  assert.throws(() => friendPairId('userA', 'userA'));
});

test('two-way friend request lifecycle for Accounts A, B, C, D', () => {
  // Send A -> B
  assert.equal(
    canTransitionFriendRequest({
      action: 'send',
      actorUid: 'userA',
      fromUid: 'userA',
      toUid: 'userB',
      currentStatus: null,
      isBlocked: false,
      isAlreadyFriend: false,
    }).ok,
    true
  );

  // Duplicate pending request blocked
  assert.equal(
    canTransitionFriendRequest({
      action: 'send',
      actorUid: 'userA',
      fromUid: 'userA',
      toUid: 'userB',
      currentStatus: 'pending',
      isBlocked: false,
      isAlreadyFriend: false,
    }).ok,
    false
  );

  // Sender cannot accept own request
  assert.equal(
    canTransitionFriendRequest({
      action: 'accept',
      actorUid: 'userA',
      fromUid: 'userA',
      toUid: 'userB',
      currentStatus: 'pending',
      isBlocked: false,
      isAlreadyFriend: false,
    }).ok,
    false
  );

  // Recipient B can accept
  assert.equal(
    canTransitionFriendRequest({
      action: 'accept',
      actorUid: 'userB',
      fromUid: 'userA',
      toUid: 'userB',
      currentStatus: 'pending',
      isBlocked: false,
      isAlreadyFriend: false,
    }).ok,
    true
  );

  // Recipient B can reject; sender A can cancel
  assert.equal(
    canTransitionFriendRequest({
      action: 'reject',
      actorUid: 'userB',
      fromUid: 'userA',
      toUid: 'userB',
      currentStatus: 'pending',
      isBlocked: false,
      isAlreadyFriend: false,
    }).ok,
    true
  );
  assert.equal(
    canTransitionFriendRequest({
      action: 'cancel',
      actorUid: 'userA',
      fromUid: 'userA',
      toUid: 'userB',
      currentStatus: 'pending',
      isBlocked: false,
      isAlreadyFriend: false,
    }).ok,
    true
  );

  // Blocked users cannot send or accept
  assert.equal(
    canTransitionFriendRequest({
      action: 'send',
      actorUid: 'userA',
      fromUid: 'userA',
      toUid: 'userD',
      currentStatus: null,
      isBlocked: true,
      isAlreadyFriend: false,
    }).ok,
    false
  );

  // Relationship states resolve cleanly
  assert.equal(
    resolveRelationshipState({
      myUid: 'userA',
      targetUid: 'userB',
      isFriend: false,
      blockedByMe: false,
      blockedByThem: false,
      request: { fromUid: 'userA', toUid: 'userB', status: 'pending' },
    }),
    'request_sent'
  );
  assert.equal(
    resolveRelationshipState({
      myUid: 'userB',
      targetUid: 'userA',
      isFriend: false,
      blockedByMe: false,
      blockedByThem: false,
      request: { fromUid: 'userA', toUid: 'userB', status: 'pending' },
    }),
    'request_received'
  );
  assert.equal(
    resolveRelationshipState({
      myUid: 'userA',
      targetUid: 'userC',
      isFriend: false,
      blockedByMe: false,
      blockedByThem: false,
      request: { fromUid: 'userA', toUid: 'userC', status: 'rejected' },
    }),
    'none'
  );
  assert.equal(
    resolveRelationshipState({
      myUid: 'userA',
      targetUid: 'userB',
      isFriend: true,
      blockedByMe: false,
      blockedByThem: false,
      request: null,
    }),
    'friends'
  );
  assert.equal(
    resolveRelationshipState({
      myUid: 'userA',
      targetUid: 'userD',
      isFriend: false,
      blockedByMe: true,
      blockedByThem: false,
      request: null,
    }),
    'blocked_by_me'
  );
});

test('All 4 Status Privacy modes strictly enforce accepted friends for A, B, C, D', () => {
  const now = Date.now();
  // Account A has accepted friends: B and C. D is NOT a friend (pending/stranger).
  const friendsOfA = ['userB', 'userC'];

  const check = (st: StatusUpdate, viewerUid: string, viewerFriends: string[]) =>
    canViewerSeeStatus({
      status: st,
      viewerUid,
      nowMs: now,
      myBlockedUids: new Set(),
      blockedByAuthorMap: {},
      contactUids: new Set(viewerFriends),
      allowedByAuthorMap: {},
      directPeerUids: new Set(),
      friendUids: new Set(viewerFriends),
    });

  // 1. My contacts (default)
  const contactsAud = buildStatusAudience({
    ownerUid: 'userA',
    privacyMode: 'contacts',
    contactUids: friendsOfA,
    allowedViewerUids: ['userD'], // unilateral allowedViewer MUST be ignored in strict mode
    directPeerUids: ['userD'],
    blockedUids: [],
    strictFriendsOnly: true,
  });
  const contactsSt = makeStatus({ privacyMode: 'contacts', ...contactsAud });
  assert.equal(check(contactsSt, 'userB', ['userA']), true);
  assert.equal(check(contactsSt, 'userC', ['userA']), true);
  assert.equal(check(contactsSt, 'userD', []), false); // non-friend / pending excluded

  // 2. My contacts except... (exclude C)
  const exceptAud = buildStatusAudience({
    ownerUid: 'userA',
    privacyMode: 'except',
    contactUids: friendsOfA,
    allowedViewerUids: [],
    directPeerUids: [],
    blockedUids: [],
    excludedUids: ['userC'],
    strictFriendsOnly: true,
  });
  const exceptSt = makeStatus({ privacyMode: 'except', ...exceptAud });
  assert.equal(check(exceptSt, 'userB', ['userA']), true);
  assert.equal(check(exceptSt, 'userC', ['userA']), false);
  assert.equal(check(exceptSt, 'userD', []), false);

  // 3. Only share with... (only C; stranger D injected must be dropped)
  const onlyAud = buildStatusAudience({
    ownerUid: 'userA',
    privacyMode: 'only',
    contactUids: friendsOfA,
    allowedViewerUids: [],
    directPeerUids: [],
    blockedUids: [],
    includedUids: ['userC', 'userD'],
    strictFriendsOnly: true,
  });
  const onlySt = makeStatus({ privacyMode: 'only', ...onlyAud });
  assert.equal(onlyAud.includedUids.includes('userD'), false);
  assert.equal(check(onlySt, 'userB', ['userA']), false);
  assert.equal(check(onlySt, 'userC', ['userA']), true);
  assert.equal(check(onlySt, 'userD', []), false);

  // 4. Close friends (only B)
  const closeAud = buildStatusAudience({
    ownerUid: 'userA',
    privacyMode: 'close_friends',
    contactUids: friendsOfA,
    allowedViewerUids: [],
    directPeerUids: [],
    blockedUids: [],
    closeFriendUids: ['userB', 'userD'],
    strictFriendsOnly: true,
  });
  const closeSt = makeStatus({ privacyMode: 'close_friends', ...closeAud });
  assert.equal(closeAud.includedUids.includes('userD'), false);
  assert.equal(check(closeSt, 'userB', ['userA']), true);
  assert.equal(check(closeSt, 'userC', ['userA']), false);
  assert.equal(check(closeSt, 'userD', []), false);

  // Expired status hidden from everyone
  const expiredSt = makeStatus({
    privacyMode: 'contacts',
    ...contactsAud,
    expiresAtMs: now - 1000,
  });
  assert.equal(check(expiredSt, 'userB', ['userA']), false);
});

test('StatusPrivacyService enforces protected media tokens, revocation, expiry, and allowSharing', () => {
  const svc = new StatusPrivacyService('test-secret-key-123456', null);
  const now = 1_700_000_000_000;
  const filename = 'status_sample_1.jpg';

  assert.equal(extractStatusFilenameFromUrl(`/api/media/status/${filename}`), filename);
  assert.equal(extractStatusFilenameFromUrl('/api/media/other.jpg'), null);

  const reg = svc.registerStatusAsset({
    filename,
    ownerUid: 'userA',
    mediaMime: 'image/jpeg',
    privacyMode: 'only',
    allowedUids: ['userB'],
    blockedUids: ['userD'],
    allowSharing: false,
    expiresAtMs: now + 60 * 60 * 1000,
    nowMs: now,
  });
  assert.equal(reg.ok, true);

  // Owner & allowed friend B can access; C & blocked D cannot
  assert.equal(svc.canViewerAccess(filename, 'userA', now).ok, true);
  assert.equal(svc.canViewerAccess(filename, 'userB', now).ok, true);
  assert.equal(svc.canViewerAccess(filename, 'userC', now).ok, false);
  assert.equal(svc.canViewerAccess(filename, 'userD', now).ok, false);

  // Allow Sharing OFF blocks reshare by B (owner A still OK)
  assert.equal(svc.canViewerReshare(filename, 'userB', now).ok, false);
  assert.equal(svc.canViewerReshare(filename, 'userA', now).ok, true);

  // Token issued for B works for B before expiry, fails after TTL
  const issued = svc.issueViewerToken(filename, 'userB', now);
  assert.equal(svc.verifyViewerToken(filename, issued.token, now + 1000).ok, true);
  assert.equal(svc.verifyViewerToken(filename, issued.token, now + STATUS_MEDIA_TOKEN_TTL_MS + 1).ok, false);

  // Revoking B immediately invalidates B's already-issued token
  svc.registerStatusAsset({
    filename,
    ownerUid: 'userA',
    privacyMode: 'only',
    allowedUids: [],
    blockedUids: ['userD'],
    allowSharing: false,
    expiresAtMs: now + 60 * 60 * 1000,
    nowMs: now + 5000,
  });
  assert.equal(svc.verifyViewerToken(filename, issued.token, now + 5000).ok, false);

  // Expired status media returns 410
  assert.equal(svc.canViewerAccess(filename, 'userA', now + 2 * 60 * 60 * 1000).status, 410);
});

test('getShareAcrossAppsConfigStatus honestly reports unconfigured Meta credentials', () => {
  const unconfigured = getShareAcrossAppsConfigStatus({});
  assert.equal(unconfigured.facebookStory.configured, false);
  assert.equal(unconfigured.instagramStory.configured, false);
});
