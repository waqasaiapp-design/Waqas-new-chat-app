import {
  collection,
  deleteDoc,
  doc,
  DocumentSnapshot,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  Channel,
  ChannelAdmin,
  ChannelCategory,
  ChannelFollower,
  ChannelInvite,
  ChannelPost,
  ChannelPostType,
  ChannelReactionEmoji,
  ChannelVisibility,
  FollowedChannelEntry,
} from '../types/channel';
import { UserProfile } from '../types/chat';
import {
  buildUpdatedPollCounts,
  CHANNEL_NAME_MAX,
  CHANNEL_DESC_MAX,
  CHANNEL_PAGE_SIZE,
  CHANNEL_POSTS_PAGE_SIZE,
  CHANNEL_POST_TEXT_MAX,
  computeUpdatedReactionMap,
  createEmptyReactionMap,
  formatChannelPostPreview,
  generateChannelId,
  generateChannelInviteCode,
  generateChannelPostId,
} from './channelUtils';
import { auth, db, handleFirestoreError, OperationType } from './firebase';

function asTimestampFallback(channelDoc?: Partial<Channel>): unknown {
  return channelDoc?.lastPostAt || serverTimestamp();
}

export async function createChannel(params: {
  owner: UserProfile;
  name: string;
  description: string;
  photoUrl?: string;
  category: ChannelCategory;
  visibility: ChannelVisibility;
}): Promise<Channel> {
  const cleanName = params.name.trim().slice(0, CHANNEL_NAME_MAX);
  if (!cleanName) throw new Error('Channel name is required.');
  const cleanDesc = params.description.trim().slice(0, CHANNEL_DESC_MAX);
  const cleanPhoto = (params.photoUrl || '').trim().slice(0, 1000);
  const channelId = generateChannelId();
  const inviteCode = generateChannelInviteCode();

  const batch = writeBatch(db);
  const channelRef = doc(db, 'channels', channelId);
  const adminRef = doc(db, 'channels', channelId, 'admins', params.owner.uid);
  const followerRef = doc(db, 'channels', channelId, 'followers', params.owner.uid);
  const followedRef = doc(db, 'users', params.owner.uid, 'followedChannels', channelId);
  const inviteRef = doc(db, 'channelInvites', inviteCode);

  const channelPayload = {
    channelId,
    name: cleanName,
    nameLower: cleanName.toLowerCase(),
    description: cleanDesc,
    photoUrl: cleanPhoto,
    category: params.category,
    visibility: params.visibility,
    inviteCode,
    inviteEnabled: true,
    ownerUid: params.owner.uid,
    followerCount: 1,
    postCount: 0,
    totalReactions: 0,
    totalPollVotes: 0,
    lastPostPreview: cleanDesc ? cleanDesc.slice(0, 120) : 'Channel created',
    lastPostAt: serverTimestamp(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  batch.set(channelRef, channelPayload);
  batch.set(adminRef, {
    uid: params.owner.uid,
    displayName: params.owner.fullName.slice(0, 80) || 'Owner',
    photoUrl: (params.owner.photoUrl || '').slice(0, 1000),
    role: 'owner',
    addedBy: params.owner.uid,
    addedAt: serverTimestamp(),
  });
  batch.set(followerRef, {
    uid: params.owner.uid,
    muted: false,
    joinedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(followedRef, {
    channelId,
    name: cleanName,
    photoUrl: cleanPhoto,
    category: params.category,
    visibility: params.visibility,
    inviteCode,
    role: 'owner',
    muted: false,
    lastPostPreview: channelPayload.lastPostPreview,
    lastPostAt: serverTimestamp(),
    unreadCount: 0,
    lastReadAtMs: Date.now(),
    followedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(inviteRef, {
    inviteCode,
    channelId,
    name: cleanName,
    description: cleanDesc,
    photoUrl: cleanPhoto,
    category: params.category,
    visibility: params.visibility,
    ownerUid: params.owner.uid,
    enabled: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `channels/${channelId}`);
  }

  return {
    ...channelPayload,
    lastPostAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

export async function updateChannelDetails(params: {
  channel: Channel;
  name: string;
  description: string;
  photoUrl: string;
  category: ChannelCategory;
  visibility: ChannelVisibility;
  inviteEnabled: boolean;
  regenerateInviteCode?: boolean;
}): Promise<{ inviteCode: string }> {
  const cleanName = params.name.trim().slice(0, CHANNEL_NAME_MAX);
  if (!cleanName) throw new Error('Channel name is required.');
  const cleanDesc = params.description.trim().slice(0, CHANNEL_DESC_MAX);
  const cleanPhoto = (params.photoUrl || '').trim().slice(0, 1000);
  const nextInviteCode = params.regenerateInviteCode
    ? generateChannelInviteCode()
    : params.channel.inviteCode;

  const batch = writeBatch(db);
  const channelRef = doc(db, 'channels', params.channel.channelId);
  batch.update(channelRef, {
    name: cleanName,
    nameLower: cleanName.toLowerCase(),
    description: cleanDesc,
    photoUrl: cleanPhoto,
    category: params.category,
    visibility: params.visibility,
    inviteCode: nextInviteCode,
    inviteEnabled: params.inviteEnabled,
    updatedAt: serverTimestamp(),
  });

  if (params.regenerateInviteCode && params.channel.inviteCode) {
    batch.delete(doc(db, 'channelInvites', params.channel.inviteCode));
  }

  batch.set(doc(db, 'channelInvites', nextInviteCode), {
    inviteCode: nextInviteCode,
    channelId: params.channel.channelId,
    name: cleanName,
    description: cleanDesc,
    photoUrl: cleanPhoto,
    category: params.category,
    visibility: params.visibility,
    ownerUid: params.channel.ownerUid,
    enabled: params.inviteEnabled,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const myFollowedRef = doc(
    db,
    'users',
    params.channel.ownerUid,
    'followedChannels',
    params.channel.channelId
  );
  batch.set(
    myFollowedRef,
    {
      name: cleanName,
      photoUrl: cleanPhoto,
      category: params.category,
      visibility: params.visibility,
      inviteCode: nextInviteCode,
      updatedAt: serverTimestamp(),
    },
    { merge: true }
  );

  try {
    await batch.commit();
    return { inviteCode: nextInviteCode };
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `channels/${params.channel.channelId}`);
  }
}

export async function deleteChannelCompletely(channel: Channel, ownerUid: string): Promise<void> {
  if (channel.ownerUid !== ownerUid) {
    throw new Error('Only the channel owner can delete this channel.');
  }
  const channelId = channel.channelId;

  // Delete posts + their reactions/pollVotes in bounded batches
  const postsSnap = await getDocs(query(collection(db, 'channels', channelId, 'posts'), limit(200)));
  for (const postDoc of postsSnap.docs) {
    const [reactSnap, voteSnap] = await Promise.all([
      getDocs(query(collection(db, 'channels', channelId, 'posts', postDoc.id, 'reactions'), limit(200))),
      getDocs(query(collection(db, 'channels', channelId, 'posts', postDoc.id, 'pollVotes'), limit(200))),
    ]);
    const batch = writeBatch(db);
    for (const r of reactSnap.docs) batch.delete(r.ref);
    for (const v of voteSnap.docs) batch.delete(v.ref);
    batch.delete(postDoc.ref);
    await batch.commit();
  }

  // Delete followers, admins, invite, owner index, and channel doc
  const [followersSnap, adminsSnap] = await Promise.all([
    getDocs(query(collection(db, 'channels', channelId, 'followers'), limit(400))),
    getDocs(query(collection(db, 'channels', channelId, 'admins'), limit(50))),
  ]);

  const finalBatch = writeBatch(db);
  for (const f of followersSnap.docs) finalBatch.delete(f.ref);
  for (const a of adminsSnap.docs) finalBatch.delete(a.ref);
  if (channel.inviteCode) {
    finalBatch.delete(doc(db, 'channelInvites', channel.inviteCode));
  }
  finalBatch.delete(doc(db, 'users', ownerUid, 'followedChannels', channelId));
  finalBatch.delete(doc(db, 'channels', channelId));

  try {
    await finalBatch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `channels/${channelId}`);
  }
}

export async function getChannelById(channelId: string): Promise<Channel | null> {
  try {
    const snap = await getDoc(doc(db, 'channels', channelId));
    return snap.exists() ? (snap.data() as Channel) : null;
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      String((err as { code?: unknown }).code) === 'permission-denied'
    ) {
      return null;
    }
    handleFirestoreError(err, OperationType.GET, `channels/${channelId}`);
  }
}

export async function getChannelInvite(inviteCode: string): Promise<ChannelInvite | null> {
  try {
    const snap = await getDoc(doc(db, 'channelInvites', inviteCode));
    if (!snap.exists()) return null;
    const data = snap.data() as ChannelInvite;
    if (!data.enabled && data.ownerUid !== auth.currentUser?.uid) return null;
    return data;
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      String((err as { code?: unknown }).code) === 'permission-denied'
    ) {
      return null;
    }
    handleFirestoreError(err, OperationType.GET, `channelInvites/${inviteCode}`);
  }
}

export async function fetchPublicChannelsPage(
  cursor?: DocumentSnapshot | null,
  pageSize = CHANNEL_PAGE_SIZE
): Promise<{ items: Channel[]; lastDoc: DocumentSnapshot | null; hasMore: boolean }> {
  const safeLimit = Math.min(50, Math.max(1, pageSize));
  const q = cursor
    ? query(
        collection(db, 'channels'),
        where('visibility', '==', 'public'),
        startAfter(cursor),
        limit(safeLimit)
      )
    : query(
        collection(db, 'channels'),
        where('visibility', '==', 'public'),
        limit(safeLimit)
      );
  try {
    const snap = await getDocs(q);
    const items = snap.docs.map((d) => d.data() as Channel);
    items.sort((a, b) => {
      const am =
        typeof (a.lastPostAt as { toMillis?: () => number })?.toMillis === 'function'
          ? (a.lastPostAt as { toMillis: () => number }).toMillis()
          : 0;
      const bm =
        typeof (b.lastPostAt as { toMillis?: () => number })?.toMillis === 'function'
          ? (b.lastPostAt as { toMillis: () => number }).toMillis()
          : 0;
      return bm - am;
    });
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return { items, lastDoc, hasMore: snap.docs.length === safeLimit };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'channels');
  }
}

export function subscribeFollowedChannels(
  uid: string,
  callback: (items: FollowedChannelEntry[]) => void,
  onError?: (err: unknown) => void
): () => void {
  const q = query(collection(db, 'users', uid, 'followedChannels'), limit(100));
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs.map((d) => d.data() as FollowedChannelEntry);
      items.sort((a, b) => {
        const am =
          typeof (a.lastPostAt as { toMillis?: () => number })?.toMillis === 'function'
            ? (a.lastPostAt as { toMillis: () => number }).toMillis()
            : 0;
        const bm =
          typeof (b.lastPostAt as { toMillis?: () => number })?.toMillis === 'function'
            ? (b.lastPostAt as { toMillis: () => number }).toMillis()
            : 0;
        return bm - am;
      });
      callback(items);
    },
    (err) => {
      if (onError) onError(err);
      else console.warn('Followed channels subscription error:', err);
    }
  );
}

export function subscribeChannelDoc(
  channelId: string,
  callback: (ch: Channel | null) => void,
  onError?: (err: unknown) => void
): () => void {
  return onSnapshot(
    doc(db, 'channels', channelId),
    (snap) => callback(snap.exists() ? (snap.data() as Channel) : null),
    (err) => {
      if (onError) onError(err);
      else console.warn('Channel doc subscription error:', err);
    }
  );
}

export async function getMyChannelMembership(
  channelId: string,
  uid: string
): Promise<{ isFollowing: boolean; muted: boolean; isAdmin: boolean; isOwner: boolean }> {
  const [followerSnap, adminSnap] = await Promise.all([
    getDoc(doc(db, 'channels', channelId, 'followers', uid)).catch(() => null),
    getDoc(doc(db, 'channels', channelId, 'admins', uid)).catch(() => null),
  ]);
  const follower = followerSnap?.exists() ? (followerSnap.data() as ChannelFollower) : null;
  const admin = adminSnap?.exists() ? (adminSnap.data() as ChannelAdmin) : null;
  return {
    isFollowing: Boolean(follower),
    muted: Boolean(follower?.muted),
    isAdmin: Boolean(admin),
    isOwner: admin?.role === 'owner',
  };
}

export async function followChannel(params: {
  channel: Pick<
    Channel,
    'channelId' | 'name' | 'photoUrl' | 'category' | 'visibility' | 'inviteCode' | 'ownerUid' | 'lastPostPreview' | 'lastPostAt'
  >;
  uid: string;
}): Promise<void> {
  const { channel, uid } = params;
  const channelRef = doc(db, 'channels', channel.channelId);
  const followerRef = doc(db, 'channels', channel.channelId, 'followers', uid);
  const followedRef = doc(db, 'users', uid, 'followedChannels', channel.channelId);
  const adminRef = doc(db, 'channels', channel.channelId, 'admins', uid);

  try {
    await runTransaction(db, async (tx) => {
      const [existingFollower, adminSnap, chSnap] = await Promise.all([
        tx.get(followerRef),
        tx.get(adminRef),
        tx.get(channelRef).catch(() => null),
      ]);
      // Prevent duplicate follow
      if (existingFollower.exists()) {
        return;
      }
      const role =
        channel.ownerUid === uid
          ? 'owner'
          : adminSnap.exists()
            ? 'admin'
            : 'follower';

      tx.set(followerRef, {
        uid,
        muted: false,
        joinedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      tx.set(followedRef, {
        channelId: channel.channelId,
        name: channel.name.slice(0, 80),
        photoUrl: (channel.photoUrl || '').slice(0, 1000),
        category: channel.category,
        visibility: channel.visibility,
        inviteCode: channel.inviteCode,
        role,
        muted: false,
        lastPostPreview: (channel.lastPostPreview || '').slice(0, 200),
        lastPostAt: asTimestampFallback(channel),
        unreadCount: 0,
        lastReadAtMs: Date.now(),
        followedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      if (chSnap && chSnap.exists()) {
        const cur = Number((chSnap.data() as Channel).followerCount || 0);
        tx.update(channelRef, {
          followerCount: cur + 1,
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `channels/${channel.channelId}/followers/${uid}`);
  }
}

export async function unfollowChannel(channelId: string, uid: string): Promise<void> {
  const channelRef = doc(db, 'channels', channelId);
  const followerRef = doc(db, 'channels', channelId, 'followers', uid);
  const followedRef = doc(db, 'users', uid, 'followedChannels', channelId);

  try {
    await runTransaction(db, async (tx) => {
      const [followerSnap, chSnap] = await Promise.all([
        tx.get(followerRef),
        tx.get(channelRef),
      ]);
      if (!followerSnap.exists()) {
        tx.delete(followedRef);
        return;
      }
      tx.delete(followerRef);
      tx.delete(followedRef);
      if (chSnap.exists()) {
        const cur = Number((chSnap.data() as Channel).followerCount || 0);
        tx.update(channelRef, {
          followerCount: Math.max(0, cur - 1),
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `channels/${channelId}/followers/${uid}`);
  }
}

export async function setChannelMuted(
  channelId: string,
  uid: string,
  muted: boolean
): Promise<void> {
  const batch = writeBatch(db);
  batch.update(doc(db, 'channels', channelId, 'followers', uid), {
    muted,
    updatedAt: serverTimestamp(),
  });
  batch.update(doc(db, 'users', uid, 'followedChannels', channelId), {
    muted,
    updatedAt: serverTimestamp(),
  });
  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `channels/${channelId}/followers/${uid}`);
  }
}

export async function syncMutedChannelsToServer(mutedChannelIds: string[]): Promise<void> {
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return;
    await fetch('/api/channels/mute-sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ mutedChannelIds }),
    });
  } catch {
    // non-critical sync
  }
}

export async function listChannelAdmins(channelId: string): Promise<ChannelAdmin[]> {
  try {
    const snap = await getDocs(query(collection(db, 'channels', channelId, 'admins'), limit(50)));
    return snap.docs.map((d) => d.data() as ChannelAdmin);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `channels/${channelId}/admins`);
  }
}

export async function findUserByUsernameOrWaqasId(input: string): Promise<UserProfile | null> {
  const clean = input.trim().replace(/^@/, '');
  if (!clean) return null;

  // Try exact username registry lookup first
  const lower = clean.toLowerCase();
  if (/^[a-z0-9_.]{3,32}$/.test(lower)) {
    try {
      const regSnap = await getDoc(doc(db, 'usernames', lower));
      if (regSnap.exists()) {
        const uid = String(regSnap.data().uid || '');
        if (uid) {
          const prof = await getDoc(doc(db, 'users', uid));
          if (prof.exists()) return prof.data() as UserProfile;
        }
      }
    } catch {
      // continue to waqasId fallback
    }
  }

  // Fallback to WAQAS ID query
  const upper = clean.toUpperCase();
  if (/^WC-[A-Z0-9]{6,12}$/.test(upper)) {
    const snap = await getDocs(
      query(collection(db, 'users'), where('waqasId', '==', upper), limit(1))
    );
    if (!snap.empty) return snap.docs[0].data() as UserProfile;
  }

  return null;
}

export async function addChannelAdmin(params: {
  channelId: string;
  ownerUid: string;
  targetUser: UserProfile;
}): Promise<void> {
  if (params.targetUser.uid === params.ownerUid) {
    throw new Error('Owner already has full control.');
  }
  const ref = doc(db, 'channels', params.channelId, 'admins', params.targetUser.uid);
  try {
    await setDoc(ref, {
      uid: params.targetUser.uid,
      displayName: params.targetUser.fullName.slice(0, 80) || 'Admin',
      photoUrl: (params.targetUser.photoUrl || '').slice(0, 1000),
      role: 'admin',
      addedBy: params.ownerUid,
      addedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `channels/${params.channelId}/admins/${params.targetUser.uid}`);
  }
}

export async function removeChannelAdmin(channelId: string, adminUid: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'channels', channelId, 'admins', adminUid));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `channels/${channelId}/admins/${adminUid}`);
  }
}

export async function fetchChannelPostsPage(
  channelId: string,
  cursor?: DocumentSnapshot | null,
  pageSize = CHANNEL_POSTS_PAGE_SIZE
): Promise<{ items: ChannelPost[]; lastDoc: DocumentSnapshot | null; hasMore: boolean }> {
  const safeLimit = Math.min(50, Math.max(1, pageSize));
  const q = cursor
    ? query(
        collection(db, 'channels', channelId, 'posts'),
        orderBy('createdAt', 'desc'),
        startAfter(cursor),
        limit(safeLimit)
      )
    : query(
        collection(db, 'channels', channelId, 'posts'),
        orderBy('createdAt', 'desc'),
        limit(safeLimit)
      );
  try {
    const snap = await getDocs(q);
    const items = snap.docs.map((d) => d.data() as ChannelPost);
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return { items, lastDoc, hasMore: snap.docs.length === safeLimit };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `channels/${channelId}/posts`);
  }
}

export function subscribeLatestChannelPosts(
  channelId: string,
  pageSize = CHANNEL_POSTS_PAGE_SIZE,
  callback: (items: ChannelPost[], lastDoc: DocumentSnapshot | null, hasMore: boolean) => void,
  onError?: (err: unknown) => void
): () => void {
  const safeLimit = Math.min(50, Math.max(1, pageSize));
  const q = query(
    collection(db, 'channels', channelId, 'posts'),
    orderBy('createdAt', 'desc'),
    limit(safeLimit)
  );
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs.map((d) => d.data() as ChannelPost);
      const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
      callback(items, lastDoc, snap.docs.length === safeLimit);
    },
    (err) => {
      if (onError) onError(err);
      else console.warn('Channel posts subscription error:', err);
    }
  );
}

export async function publishChannelPost(params: {
  channel: Channel;
  author: UserProfile;
  type: ChannelPostType;
  text?: string;
  mediaUrl?: string;
  mediaName?: string;
  mediaSize?: number;
  mediaMime?: string;
  audioDuration?: number;
  stickerEmoji?: string;
  pollQuestion?: string;
  pollOptions?: string[];
  pollMultiple?: boolean;
}): Promise<ChannelPost> {
  const postId = generateChannelPostId();
  const cleanText = (params.text || '').trim().slice(0, CHANNEL_POST_TEXT_MAX);
  const cleanOptions = (params.pollOptions || [])
    .map((o) => o.trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 10);

  const payload = {
    postId,
    channelId: params.channel.channelId,
    authorUid: params.author.uid,
    authorName: params.author.fullName.slice(0, 80) || 'Admin',
    type: params.type,
    text: cleanText,
    mediaUrl: (params.mediaUrl || '').trim().slice(0, 1000),
    mediaName: (params.mediaName || '').trim().slice(0, 255),
    mediaSize: Math.max(0, Math.floor(Number(params.mediaSize || 0))),
    mediaMime: (params.mediaMime || '').trim().slice(0, 120),
    audioDuration: Math.max(0, Number(params.audioDuration || 0)),
    stickerEmoji: (params.stickerEmoji || '').trim().slice(0, 32),
    pollQuestion: (params.pollQuestion || '').trim().slice(0, 300),
    pollOptions: params.type === 'poll' ? cleanOptions : [],
    pollMultiple: params.type === 'poll' ? Boolean(params.pollMultiple) : false,
    pollCounts: params.type === 'poll' ? cleanOptions.map(() => 0) : [],
    totalVotes: 0,
    reactionCounts: createEmptyReactionMap(),
    totalReactions: 0,
    edited: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const preview = formatChannelPostPreview({
    type: params.type,
    text: cleanText,
    pollQuestion: payload.pollQuestion,
    stickerEmoji: payload.stickerEmoji,
  });

  const batch = writeBatch(db);
  batch.set(doc(db, 'channels', params.channel.channelId, 'posts', postId), payload);
  batch.update(doc(db, 'channels', params.channel.channelId), {
    postCount: increment(1),
    lastPostPreview: preview.slice(0, 200),
    lastPostAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `channels/${params.channel.channelId}/posts/${postId}`);
  }

  // Best-effort deduplicated notification dispatch via backend (respects muted channels)
  notifyChannelFollowers({
    channelId: params.channel.channelId,
    channelName: params.channel.name,
    ownerUid: params.channel.ownerUid,
    authorUid: params.author.uid,
    postId,
    preview,
  }).catch(() => {});

  return {
    ...payload,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

async function notifyChannelFollowers(params: {
  channelId: string;
  channelName: string;
  ownerUid: string;
  authorUid: string;
  postId: string;
  preview: string;
}): Promise<void> {
  // Only channel owner can list follower UIDs (zero PII, just UIDs for server push targeting)
  let targetUids: string[] = [];
  if (params.authorUid === params.ownerUid) {
    const snap = await getDocs(
      query(collection(db, 'channels', params.channelId, 'followers'), limit(200))
    ).catch(() => null);
    if (snap) {
      targetUids = snap.docs
        .map((d) => d.data() as ChannelFollower)
        .filter((f) => f.uid !== params.authorUid && !f.muted)
        .map((f) => f.uid);
    }
  }
  if (targetUids.length === 0) return;
  const token = await auth.currentUser?.getIdToken();
  if (!token) return;
  await fetch('/api/channels/notify', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      channelId: params.channelId,
      postId: params.postId,
      channelName: params.channelName,
      preview: params.preview,
      targetUids,
    }),
  });
}

export async function editChannelPost(params: {
  channelId: string;
  postId: string;
  text: string;
  pollQuestion?: string;
}): Promise<void> {
  const updateData: Record<string, unknown> = {
    text: params.text.trim().slice(0, CHANNEL_POST_TEXT_MAX),
    edited: true,
    updatedAt: serverTimestamp(),
  };
  if (typeof params.pollQuestion === 'string') {
    updateData.pollQuestion = params.pollQuestion.trim().slice(0, 300);
  }
  try {
    await updateDoc(doc(db, 'channels', params.channelId, 'posts', params.postId), updateData);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `channels/${params.channelId}/posts/${params.postId}`);
  }
}

export async function deleteChannelPost(channelId: string, postId: string): Promise<void> {
  const chRef = doc(db, 'channels', channelId);
  const postRef = doc(db, 'channels', channelId, 'posts', postId);
  try {
    await runTransaction(db, async (tx) => {
      const [chSnap, postSnap] = await Promise.all([tx.get(chRef), tx.get(postRef)]);
      if (!postSnap.exists()) return;
      tx.delete(postRef);
      if (chSnap.exists()) {
        const curCount = Number((chSnap.data() as Channel).postCount || 0);
        tx.update(chRef, {
          postCount: Math.max(0, curCount - 1),
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `channels/${channelId}/posts/${postId}`);
  }
}

export async function getMyPostReaction(
  channelId: string,
  postId: string,
  uid: string
): Promise<ChannelReactionEmoji | null> {
  try {
    const snap = await getDoc(
      doc(db, 'channels', channelId, 'posts', postId, 'reactions', uid)
    );
    return snap.exists() ? ((snap.data().emoji as ChannelReactionEmoji) || null) : null;
  } catch {
    return null;
  }
}

export async function toggleChannelPostReaction(params: {
  channelId: string;
  postId: string;
  uid: string;
  emoji: ChannelReactionEmoji;
}): Promise<ChannelReactionEmoji | null> {
  const chRef = doc(db, 'channels', params.channelId);
  const postRef = doc(db, 'channels', params.channelId, 'posts', params.postId);
  const reactionRef = doc(
    db,
    'channels',
    params.channelId,
    'posts',
    params.postId,
    'reactions',
    params.uid
  );

  try {
    return await runTransaction(db, async (tx) => {
      const [chSnap, postSnap, reactSnap] = await Promise.all([
        tx.get(chRef),
        tx.get(postRef),
        tx.get(reactionRef),
      ]);
      if (!postSnap.exists()) return null;
      const post = postSnap.data() as ChannelPost;
      const prevEmoji = reactSnap.exists()
        ? ((reactSnap.data().emoji as ChannelReactionEmoji) || null)
        : null;
      const nextEmoji: ChannelReactionEmoji | null =
        prevEmoji === params.emoji ? null : params.emoji;

      const { map, delta } = computeUpdatedReactionMap(
        post.reactionCounts,
        prevEmoji,
        nextEmoji
      );
      const nextTotal = Math.max(0, Number(post.totalReactions || 0) + delta);

      if (nextEmoji) {
        tx.set(reactionRef, {
          uid: params.uid,
          emoji: nextEmoji,
          updatedAt: serverTimestamp(),
        });
      } else if (reactSnap.exists()) {
        tx.delete(reactionRef);
      }

      tx.update(postRef, {
        reactionCounts: map,
        totalReactions: nextTotal,
        updatedAt: serverTimestamp(),
      });

      if (chSnap.exists()) {
        const chTotal = Math.max(
          0,
          Number((chSnap.data() as Channel).totalReactions || 0) + delta
        );
        tx.update(chRef, {
          totalReactions: chTotal,
          updatedAt: serverTimestamp(),
        });
      }

      return nextEmoji;
    });
  } catch (err) {
    handleFirestoreError(
      err,
      OperationType.WRITE,
      `channels/${params.channelId}/posts/${params.postId}/reactions/${params.uid}`
    );
  }
}

export async function getMyPollVote(
  channelId: string,
  postId: string,
  uid: string
): Promise<number[] | null> {
  try {
    const snap = await getDoc(
      doc(db, 'channels', channelId, 'posts', postId, 'pollVotes', uid)
    );
    if (!snap.exists()) return null;
    const raw = snap.data().optionIndexes;
    return Array.isArray(raw) ? raw.map((n) => Number(n)) : null;
  } catch {
    return null;
  }
}

export async function submitChannelPollVote(params: {
  channelId: string;
  postId: string;
  uid: string;
  optionIndexes: number[];
}): Promise<number[]> {
  if (params.optionIndexes.length === 0) {
    throw new Error('Select at least one option to vote.');
  }
  const chRef = doc(db, 'channels', params.channelId);
  const postRef = doc(db, 'channels', params.channelId, 'posts', params.postId);
  const voteRef = doc(
    db,
    'channels',
    params.channelId,
    'posts',
    params.postId,
    'pollVotes',
    params.uid
  );

  try {
    return await runTransaction(db, async (tx) => {
      const [chSnap, postSnap, existingVote] = await Promise.all([
        tx.get(chRef),
        tx.get(postRef),
        tx.get(voteRef),
      ]);
      if (existingVote.exists()) {
        const already = existingVote.data().optionIndexes;
        return Array.isArray(already) ? already.map((n) => Number(n)) : params.optionIndexes;
      }
      if (!postSnap.exists()) {
        throw new Error('This poll is no longer available.');
      }
      const post = postSnap.data() as ChannelPost;
      if (post.type !== 'poll') {
        throw new Error('This post is not a poll.');
      }

      const validChoice = post.pollMultiple
        ? Array.from(
            new Set(
              params.optionIndexes.filter(
                (i) => Number.isInteger(i) && i >= 0 && i < post.pollOptions.length
              )
            )
          )
        : [params.optionIndexes[0]].filter(
            (i) => Number.isInteger(i) && i >= 0 && i < post.pollOptions.length
          );

      if (validChoice.length === 0) {
        throw new Error('Invalid poll selection.');
      }

      const nextCounts = buildUpdatedPollCounts(
        post.pollCounts,
        post.pollOptions.length,
        validChoice,
        post.pollMultiple
      );

      tx.set(voteRef, {
        uid: params.uid,
        optionIndexes: validChoice,
        createdAt: serverTimestamp(),
      });
      tx.update(postRef, {
        pollCounts: nextCounts,
        totalVotes: Number(post.totalVotes || 0) + 1,
        updatedAt: serverTimestamp(),
      });
      if (chSnap.exists()) {
        tx.update(chRef, {
          totalPollVotes: Number((chSnap.data() as Channel).totalPollVotes || 0) + 1,
          updatedAt: serverTimestamp(),
        });
      }
      return validChoice;
    });
  } catch (err) {
    handleFirestoreError(
      err,
      OperationType.WRITE,
      `channels/${params.channelId}/posts/${params.postId}/pollVotes/${params.uid}`
    );
  }
}

export async function markChannelRead(channelId: string, uid: string): Promise<void> {
  try {
    await updateDoc(doc(db, 'users', uid, 'followedChannels', channelId), {
      unreadCount: 0,
      lastReadAtMs: Date.now(),
      updatedAt: serverTimestamp(),
    });
  } catch {
    // ignore if user hasn't followed yet
  }
}
