// Pure helpers for the private Gmail Friend System & relationship state machine.
// Zero browser/Firebase dependencies so both frontend and node:test suites reuse them.

export type FriendRequestStatus = 'pending' | 'accepted' | 'rejected' | 'cancelled';

export type RelationshipState =
  | 'none'
  | 'request_sent'
  | 'request_received'
  | 'friends'
  | 'blocked_by_me'
  | 'blocked_by_them';

export const MAX_FRIEND_REQUESTS = 100;
export const MAX_FRIENDS = 500;
export const MAX_CLOSE_FRIENDS = 200;

/** Returns normalized lowercase email if input is a syntactically valid email address, else null. */
export function normalizeExactEmail(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned.length > 254) return null;
  if (cleaned.includes(' ')) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleaned)) return null;
  return cleaned;
}

/** Deterministic ID guaranteeing at most one friend-request record between any two UIDs. */
export function friendPairId(uidA: string, uidB: string): string {
  const a = String(uidA || '').trim();
  const b = String(uidB || '').trim();
  if (!a || !b || a === b) {
    throw new Error('Two distinct user IDs are required for a friend pair.');
  }
  return [a, b].sort().join('__');
}

/** Resolves the exact relationship button/state between viewer and a target user. */
export function resolveRelationshipState(params: {
  myUid: string;
  targetUid: string;
  isFriend: boolean;
  blockedByMe: boolean;
  blockedByThem: boolean;
  request?: {
    fromUid: string;
    toUid: string;
    status: FriendRequestStatus;
  } | null;
}): RelationshipState {
  const { myUid, targetUid, isFriend, blockedByMe, blockedByThem, request } = params;
  if (!myUid || !targetUid || myUid === targetUid) return 'none';
  if (blockedByMe) return 'blocked_by_me';
  if (blockedByThem) return 'blocked_by_them';
  if (isFriend) return 'friends';
  if (request && request.status === 'pending') {
    if (request.fromUid === myUid) return 'request_sent';
    if (request.toUid === myUid) return 'request_received';
  }
  return 'none';
}

/** Determines whether a friend request transition is valid and authorized. */
export function canTransitionFriendRequest(params: {
  action: 'send' | 'accept' | 'reject' | 'cancel';
  actorUid: string;
  fromUid: string;
  toUid: string;
  currentStatus: FriendRequestStatus | null;
  isBlocked: boolean;
  isAlreadyFriend: boolean;
}): { ok: boolean; reason?: string } {
  const { action, actorUid, fromUid, toUid, currentStatus, isBlocked, isAlreadyFriend } = params;
  if (!actorUid || !fromUid || !toUid || fromUid === toUid) {
    return { ok: false, reason: 'Invalid user IDs.' };
  }
  if (action === 'send') {
    if (isBlocked) return { ok: false, reason: 'Cannot send a request while blocked.' };
    if (isAlreadyFriend) return { ok: false, reason: 'You are already friends.' };
    if (actorUid !== fromUid) return { ok: false, reason: 'Only the sender can send a request.' };
    if (currentStatus === 'pending') {
      return { ok: false, reason: 'A pending friend request already exists.' };
    }
    if (currentStatus === 'accepted') {
      return { ok: false, reason: 'You are already friends.' };
    }
    return { ok: true };
  }
  if (currentStatus !== 'pending') {
    return { ok: false, reason: 'Only pending friend requests can be updated.' };
  }
  if (action === 'cancel') {
    return actorUid === fromUid
      ? { ok: true }
      : { ok: false, reason: 'Only the sender can cancel a sent request.' };
  }
  if (action === 'reject') {
    return actorUid === toUid
      ? { ok: true }
      : { ok: false, reason: 'Only the recipient can reject a request.' };
  }
  if (action === 'accept') {
    if (isBlocked) return { ok: false, reason: 'Cannot accept a request while blocked.' };
    return actorUid === toUid
      ? { ok: true }
      : { ok: false, reason: 'Only the recipient can accept a request.' };
  }
  return { ok: false, reason: 'Unsupported action.' };
}
