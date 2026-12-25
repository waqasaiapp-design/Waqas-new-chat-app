import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { deleteUser, User } from 'firebase/auth';
import {
  CallRecord,
  ChatMessage,
  ContactRecord,
  Conversation,
  ConversationMember,
  FriendRecord,
  FriendRequestRecord,
  InboxEntry,
  Language,
  LinkedDeviceRecord,
  MessageType,
  StatusPrivacyMode,
  StatusUpdate,
  StatusViewer,
  ThemeMode,
  UserPrivateInfo,
  UserProfile,
} from '../types/chat';
import { friendPairId, normalizeExactEmail } from './friendUtils';
import { ensureIdentityKeyPair, sha256Hex } from './crypto';
import {
  auth,
  db,
  ensureFreshVerifiedToken,
  handleFirestoreError,
  isConnectivityOrOfflineError,
  isTransientFirestoreStreamError,
  OperationType,
} from './firebase';
import { deleteUploadedMediaFile } from './mediaUpload';
import { setSyncStatusPatch } from './offlineStore';
import {
  buildStatusAudience,
  getEffectiveStatusPrivacyMode,
  parseDirectPeerUid,
} from './statusVisibility';
import { isVideoNoteMessage } from './videoNoteUtils';

function handleSnapshotError(err: unknown, op: OperationType, path: string): void {
  if (isConnectivityOrOfflineError(err)) {
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
    setSyncStatusPatch({
      mode: isOnline ? 'sync-error' : 'offline',
      isOnline,
      lastError: isOnline ? 'Online sync unavailable right now.' : '',
    });
    return;
  }
  if (isTransientFirestoreStreamError(err)) {
    console.warn(`Transient Firestore watch stream conflict during ${op} on "${path}":`, err);
    setSyncStatusPatch({
      mode: 'sync-error',
      isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
      lastError: 'Realtime sync interrupted. Refresh if updates pause.',
    });
    return;
  }
  handleFirestoreError(err, op, path);
}

export function generateWaqasId(uid: string): string {
  const clean = uid.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const suffix = clean.slice(0, 8).padEnd(6, '0');
  return `WC-${suffix}`;
}

export function directConversationId(uidA: string, uidB: string): string {
  return [uidA, uidB].sort().join('__');
}

export async function getMyProfile(uid: string): Promise<UserProfile | null> {
  const path = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    return snap.exists() ? (snap.data() as UserProfile) : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function getMyPrivateInfo(uid: string): Promise<UserPrivateInfo | null> {
  const path = `users/${uid}/private/info`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'private', 'info'));
    return snap.exists() ? (snap.data() as UserPrivateInfo) : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function isUsernameAvailable(username: string, myUid?: string): Promise<boolean> {
  const clean = username.trim().toLowerCase();
  if (!/^[a-z0-9_.]{3,32}$/.test(clean)) return false;
  const path = `usernames/${clean}`;
  try {
    const snap = await getDoc(doc(db, 'usernames', clean));
    if (!snap.exists()) return true;
    return Boolean(myUid && snap.data()?.uid === myUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function createInitialUserProfile(params: {
  user: User;
  fullName: string;
  username: string;
  about: string;
  photoUrl: string;
  authMethod: 'email' | 'phone' | 'google';
  language: Language;
  theme: ThemeMode;
}): Promise<{ profile: UserProfile; privateInfo: UserPrivateInfo }> {
  const { user, fullName, username, about, photoUrl, authMethod, language, theme } = params;
  const currentUser = auth.currentUser;
  if (!currentUser || currentUser.uid !== user.uid) {
    throw new Error('Authentication session mismatch. Please sign in again.');
  }
  await ensureFreshVerifiedToken(currentUser);

  const uid = currentUser.uid;
  const trimmedFullName = fullName.trim().slice(0, 80);
  if (!trimmedFullName) {
    throw new Error('Full name is required.');
  }

  const usernameTrimmed = username.trim();
  const usernameLower = usernameTrimmed.toLowerCase();
  if (!/^[a-z0-9_.]{3,32}$/.test(usernameLower)) {
    throw new Error('Username must be 3–32 characters (letters, numbers, underscore, or dot).');
  }

  const waqasId = generateWaqasId(uid);

  const available = await isUsernameAvailable(usernameLower, uid);
  if (!available) {
    throw new Error('This username is already taken. Please choose another.');
  }

  const publicKeyJwk = (await ensureIdentityKeyPair(uid)).slice(0, 1024);
  const batch = writeBatch(db);

  const profileData: UserProfile = {
    uid,
    waqasId,
    fullName: trimmedFullName,
    username: usernameTrimmed.slice(0, 32),
    usernameLower,
    about: about.trim().slice(0, 200) || 'Available on WAQAS CHAT',
    photoUrl: (photoUrl || '').slice(0, 1000),
    publicKeyJwk,
    isOnline: true,
    lastSeen: serverTimestamp(),
    privacyProfilePhoto: 'everyone',
    privacyAbout: 'everyone',
    privacyLastSeen: 'everyone',
    privacyOnline: 'everyone',
    privacyReadReceipts: true,
    privacyStatus: 'contacts',
    allowEmailLookup: true,
    allowPhoneLookup: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  const emailLower = currentUser.email ? currentUser.email.trim().toLowerCase() : '';
  const phoneNumber = currentUser.phoneNumber || '';

  const privateData: UserPrivateInfo = {
    uid,
    ...(currentUser.email ? { email: currentUser.email.slice(0, 254), emailLower: emailLower.slice(0, 254) } : {}),
    ...(phoneNumber ? { phoneNumber: phoneNumber.slice(0, 32) } : {}),
    authMethod,
    biometricEnabled: false,
    notifyMessages: true,
    notifyCalls: true,
    notifyGroups: true,
    notifyStatus: true,
    language,
    theme,
    updatedAt: serverTimestamp(),
  };

  const existingUsernameSnap = await (async () => {
    const path = `usernames/${usernameLower}`;
    try {
      return await getDoc(doc(db, 'usernames', usernameLower));
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, path);
    }
  })();

  if (!existingUsernameSnap.exists()) {
    batch.set(doc(db, 'usernames', usernameLower), {
      uid,
      usernameLower,
      createdAt: serverTimestamp(),
    });
  } else if (existingUsernameSnap.data()?.uid !== uid) {
    throw new Error('This username is already taken. Please choose another.');
  }

  batch.set(doc(db, 'users', uid), profileData);
  batch.set(doc(db, 'users', uid, 'private', 'info'), privateData);

  if (emailLower) {
    const emailHash = await sha256Hex(emailLower);
    const emailPath = `emailRegistry/${emailHash}`;
    try {
      const existingEmailSnap = await getDoc(doc(db, 'emailRegistry', emailHash));
      if (!existingEmailSnap.exists()) {
        batch.set(doc(db, 'emailRegistry', emailHash), {
          uid,
          identityHash: emailHash,
          allowDiscovery: true,
          createdAt: serverTimestamp(),
        });
      } else if (existingEmailSnap.data()?.uid !== uid) {
        throw new Error('This email address is already linked to another WAQAS CHAT account.');
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('already linked')) {
        throw err;
      }
      handleFirestoreError(err, OperationType.GET, emailPath);
    }
  }

  if (phoneNumber) {
    const phoneHash = await sha256Hex(phoneNumber);
    const phonePath = `phoneRegistry/${phoneHash}`;
    try {
      const existingPhoneSnap = await getDoc(doc(db, 'phoneRegistry', phoneHash));
      if (!existingPhoneSnap.exists()) {
        batch.set(doc(db, 'phoneRegistry', phoneHash), {
          uid,
          identityHash: phoneHash,
          allowDiscovery: true,
          createdAt: serverTimestamp(),
        });
      } else if (existingPhoneSnap.data()?.uid !== uid) {
        throw new Error('This mobile number is already linked to another WAQAS CHAT account.');
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('already linked')) {
        throw err;
      }
      handleFirestoreError(err, OperationType.GET, phonePath);
    }
  }

  try {
    await batch.commit();
    return { profile: profileData, privateInfo: privateData };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${uid}`);
  }
}

export async function updateUserProfile(
  current: UserProfile,
  updates: Partial<
    Pick<
      UserProfile,
      | 'fullName'
      | 'username'
      | 'about'
      | 'photoUrl'
      | 'publicKeyJwk'
      | 'isOnline'
      | 'privacyProfilePhoto'
      | 'privacyAbout'
      | 'privacyLastSeen'
      | 'privacyOnline'
      | 'privacyReadReceipts'
      | 'privacyStatus'
      | 'statusPrivacyMode'
      | 'statusExcludedUids'
      | 'statusIncludedUids'
      | 'statusCloseFriendsUids'
      | 'statusAllowSharing'
      | 'allowEmailLookup'
      | 'allowPhoneLookup'
    >
  >,
  privateInfo?: UserPrivateInfo | null
): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser || currentUser.uid !== current.uid) {
    throw new Error('Authentication session mismatch. You can only update your own profile.');
  }
  await ensureFreshVerifiedToken(currentUser);

  const uid = current.uid;
  const sanitizedUpdates: Record<string, unknown> = { ...updates };

  if (typeof updates.fullName === 'string') {
    const trimmed = updates.fullName.trim().slice(0, 80);
    if (!trimmed) {
      throw new Error('Full name cannot be empty.');
    }
    sanitizedUpdates.fullName = trimmed;
  }
  if (typeof updates.about === 'string') {
    sanitizedUpdates.about = updates.about.trim().slice(0, 200);
  }
  if (typeof updates.photoUrl === 'string') {
    sanitizedUpdates.photoUrl = updates.photoUrl.slice(0, 1000);
  }
  if (typeof updates.publicKeyJwk === 'string') {
    sanitizedUpdates.publicKeyJwk = updates.publicKeyJwk.slice(0, 1024);
  }

  const nextUsername = (updates.username ?? current.username).trim().slice(0, 32);
  const nextUsernameLower = nextUsername.toLowerCase();
  if (!/^[a-z0-9_.]{3,32}$/.test(nextUsernameLower)) {
    throw new Error('Username must be 3–32 characters (letters, numbers, underscore, or dot).');
  }

  const batch = writeBatch(db);
  if (nextUsernameLower !== current.usernameLower) {
    const ok = await isUsernameAvailable(nextUsernameLower, uid);
    if (!ok) {
      throw new Error('This username is already taken.');
    }
    const nextSnap = await (async () => {
      try {
        return await getDoc(doc(db, 'usernames', nextUsernameLower));
      } catch (err) {
        handleFirestoreError(err, OperationType.GET, `usernames/${nextUsernameLower}`);
      }
    })();
    if (!nextSnap.exists()) {
      batch.set(doc(db, 'usernames', nextUsernameLower), {
        uid,
        usernameLower: nextUsernameLower,
        createdAt: serverTimestamp(),
      });
    }
    try {
      const oldSnap = await getDoc(doc(db, 'usernames', current.usernameLower));
      if (oldSnap.exists() && oldSnap.data()?.uid === uid) {
        batch.delete(doc(db, 'usernames', current.usernameLower));
      }
    } catch {
      // Non-critical if legacy username reservation didn't exist
    }
  }

  batch.update(doc(db, 'users', uid), {
    ...sanitizedUpdates,
    username: nextUsername,
    usernameLower: nextUsernameLower,
    lastSeen: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  if (typeof updates.allowEmailLookup === 'boolean' && privateInfo?.emailLower) {
    const emailHash = await sha256Hex(privateInfo.emailLower);
    try {
      const snap = await getDoc(doc(db, 'emailRegistry', emailHash));
      if (!snap.exists()) {
        batch.set(doc(db, 'emailRegistry', emailHash), {
          uid,
          identityHash: emailHash,
          allowDiscovery: updates.allowEmailLookup,
          createdAt: serverTimestamp(),
        });
      } else if (snap.data()?.uid === uid) {
        batch.update(doc(db, 'emailRegistry', emailHash), {
          allowDiscovery: updates.allowEmailLookup,
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `emailRegistry/${emailHash}`);
    }
  }

  if (typeof updates.allowPhoneLookup === 'boolean' && privateInfo?.phoneNumber) {
    const phoneHash = await sha256Hex(privateInfo.phoneNumber);
    try {
      const snap = await getDoc(doc(db, 'phoneRegistry', phoneHash));
      if (!snap.exists()) {
        batch.set(doc(db, 'phoneRegistry', phoneHash), {
          uid,
          identityHash: phoneHash,
          allowDiscovery: updates.allowPhoneLookup,
          createdAt: serverTimestamp(),
        });
      } else if (snap.data()?.uid === uid) {
        batch.update(doc(db, 'phoneRegistry', phoneHash), {
          allowDiscovery: updates.allowPhoneLookup,
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `phoneRegistry/${phoneHash}`);
    }
  }

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
  }
}

export async function updatePrivatePreferences(
  uid: string,
  updates: Partial<
    Pick<
      UserPrivateInfo,
      | 'pinHash'
      | 'biometricEnabled'
      | 'biometricCredentialId'
      | 'autoLockTimeoutMs'
      | 'notifyMessages'
      | 'notifyCalls'
      | 'notifyGroups'
      | 'notifyStatus'
      | 'notifySound'
      | 'notifyVibrate'
      | 'hideLockedPreviews'
      | 'fcmToken'
      | 'fcmUpdatedAtMs'
      | 'language'
      | 'theme'
      | 'email'
      | 'emailLower'
      | 'phoneNumber'
    >
  >
): Promise<void> {
  const path = `users/${uid}/private/info`;
  try {
    await updateDoc(doc(db, 'users', uid, 'private', 'info'), {
      ...updates,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export interface ExactGmailLookupResult {
  found: boolean;
  profile: UserProfile | null;
  invalidEmail?: boolean;
  isSelf?: boolean;
  discoveryDisabled?: boolean;
  error?: string;
}

/**
 * Private exact Gmail lookup using SHA-256 hashed emailRegistry/{hash}.
 * Never lists or dumps the users collection.
 */
export async function findUserByExactGmail(
  rawEmail: string,
  myUid: string
): Promise<ExactGmailLookupResult> {
  const normalized = normalizeExactEmail(rawEmail);
  if (!normalized) {
    return { found: false, profile: null, invalidEmail: true };
  }
  const hash = await sha256Hex(normalized);
  try {
    const snap = await getDoc(doc(db, 'emailRegistry', hash));
    if (!snap.exists()) {
      return { found: false, profile: null };
    }
    const data = snap.data() as { uid?: string; allowDiscovery?: boolean };
    if (!data.uid) {
      return { found: false, profile: null };
    }
    if (data.uid === myUid) {
      return { found: false, profile: null, isSelf: true };
    }
    if (data.allowDiscovery === false) {
      return { found: false, profile: null, discoveryDisabled: true };
    }
    const prof = await getMyProfile(data.uid);
    if (!prof || prof.allowEmailLookup === false) {
      return { found: false, profile: null, discoveryDisabled: true };
    }
    return { found: true, profile: prof };
  } catch (err) {
    const code = (err as { code?: string })?.code || '';
    if (code === 'permission-denied') {
      return { found: false, profile: null, discoveryDisabled: true };
    }
    return {
      found: false,
      profile: null,
      error: err instanceof Error ? err.message : 'Lookup failed.',
    };
  }
}

/**
 * Privacy-safe exact identity lookup ONLY (exact Gmail hash or exact phone hash).
 * Public listing of the users collection is permanently removed.
 */
export async function searchRegisteredUsers(
  rawQuery: string,
  myUid: string
): Promise<UserProfile[]> {
  const q = rawQuery.trim();
  if (!q) return [];
  const results = new Map<string, UserProfile>();

  // 1. Exact email lookup
  if (q.includes('@')) {
    const lookup = await findUserByExactGmail(q, myUid);
    if (lookup.found && lookup.profile) {
      results.set(lookup.profile.uid, lookup.profile);
    }
    return Array.from(results.values());
  }

  // 2. Exact phone lookup
  if (/^\+?[0-9\s-]{7,18}$/.test(q)) {
    const normalizedPhone = q.replace(/[\s-]/g, '');
    const hash = await sha256Hex(normalizedPhone);
    try {
      const snap = await getDoc(doc(db, 'phoneRegistry', hash));
      if (snap.exists()) {
        const uid = snap.data().uid as string;
        if (uid && uid !== myUid) {
          const prof = await getMyProfile(uid);
          if (prof && prof.allowPhoneLookup) results.set(uid, prof);
        }
      }
    } catch {
      // ignore if discovery disabled or denied
    }
  }

  return Array.from(results.values());
}

// --- Mutual Two-Way Friend Request System ---

export function subscribeFriends(
  myUid: string,
  cb: (friends: FriendRecord[]) => void,
  onError?: (message: string) => void
): () => void {
  const path = `users/${myUid}/friends`;
  const q = query(collection(db, 'users', myUid, 'friends'), limit(200));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => ({ ...(d.data() as FriendRecord), friendUid: d.id }))
        .sort((a, b) => a.displayName.localeCompare(b.displayName));
      cb(list);
    },
    (err) => {
      if (onError) {
        onError(err instanceof Error ? err.message : 'Could not load friends.');
      }
      handleSnapshotError(err, OperationType.LIST, path);
    }
  );
}

export function subscribeFriendRequests(
  myUid: string,
  cb: (requests: FriendRequestRecord[]) => void,
  onError?: (message: string) => void
): () => void {
  const path = 'friendRequests';
  const q = query(
    collection(db, 'friendRequests'),
    where('participantIds', 'array-contains', myUid),
    limit(100)
  );
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => ({ ...(d.data() as FriendRequestRecord), requestId: d.id }))
        .sort((a, b) => {
          const ta =
            typeof (a.updatedAt as { toMillis?: () => number })?.toMillis === 'function'
              ? (a.updatedAt as { toMillis: () => number }).toMillis()
              : 0;
          const tb =
            typeof (b.updatedAt as { toMillis?: () => number })?.toMillis === 'function'
              ? (b.updatedAt as { toMillis: () => number }).toMillis()
              : 0;
          return tb - ta;
        });
      cb(list);
    },
    (err) => {
      if (onError) {
        onError(err instanceof Error ? err.message : 'Could not load friend requests.');
      }
      handleSnapshotError(err, OperationType.LIST, path);
    }
  );
}

export async function getFriendRelationshipSnapshot(
  myUid: string,
  targetUid: string
): Promise<{
  isFriend: boolean;
  blockedByMe: boolean;
  blockedByThem: boolean;
  request: FriendRequestRecord | null;
}> {
  if (!myUid || !targetUid || myUid === targetUid) {
    return { isFriend: false, blockedByMe: false, blockedByThem: false, request: null };
  }
  const pairId = friendPairId(myUid, targetUid);
  const [friendRes, myBlockRes, theirBlockRes, reqRes] = await Promise.allSettled([
    getDoc(doc(db, 'users', myUid, 'friends', targetUid)),
    getDoc(doc(db, 'users', myUid, 'blockedUsers', targetUid)),
    getDoc(doc(db, 'users', targetUid, 'blockedUsers', myUid)),
    getDoc(doc(db, 'friendRequests', pairId)),
  ]);
  return {
    isFriend: friendRes.status === 'fulfilled' && friendRes.value.exists(),
    blockedByMe:
      myBlockRes.status === 'fulfilled' &&
      myBlockRes.value.exists() &&
      myBlockRes.value.data()?.blocked !== false,
    blockedByThem:
      theirBlockRes.status === 'fulfilled' &&
      theirBlockRes.value.exists() &&
      theirBlockRes.value.data()?.blocked !== false,
    request:
      reqRes.status === 'fulfilled' && reqRes.value.exists()
        ? (reqRes.value.data() as FriendRequestRecord)
        : null,
  };
}

export async function sendFriendRequest(
  myProfile: UserProfile,
  peerProfile: UserProfile
): Promise<FriendRequestRecord> {
  const currentUser = auth.currentUser;
  if (!currentUser || currentUser.uid !== myProfile.uid) {
    throw new Error('Authentication session mismatch. Please sign in again.');
  }
  await ensureFreshVerifiedToken(currentUser);
  if (myProfile.uid === peerProfile.uid) {
    throw new Error('You cannot send a friend request to yourself.');
  }

  const blocked = await isBlockedBetweenUsers(myProfile.uid, peerProfile.uid);
  if (blocked) {
    throw new Error('Unable to send a friend request because one of you has blocked the other.');
  }

  const pairId = friendPairId(myProfile.uid, peerProfile.uid);
  const friendSnap = await getDoc(doc(db, 'users', myProfile.uid, 'friends', peerProfile.uid));
  if (friendSnap.exists()) {
    throw new Error('You are already friends with this user.');
  }

  const reqRef = doc(db, 'friendRequests', pairId);
  const existing = await getDoc(reqRef);
  const senderName = (myProfile.fullName || myProfile.username || 'User').slice(0, 80);
  const senderUsername = (myProfile.username || 'user').slice(0, 32);
  const senderPhoto = (myProfile.photoUrl || '').slice(0, 1000);
  const recipientName = (peerProfile.fullName || peerProfile.username || 'User').slice(0, 80);
  const recipientUsername = (peerProfile.username || 'user').slice(0, 32);
  const recipientPhoto = (peerProfile.photoUrl || '').slice(0, 1000);

  if (existing.exists()) {
    const data = existing.data() as FriendRequestRecord;
    if (data.status === 'pending') {
      throw new Error(
        data.fromUid === myProfile.uid
          ? 'Friend request already sent.'
          : 'This user already sent you a friend request. Check Incoming Requests to accept.'
      );
    }
    if (data.status === 'accepted') {
      // Stale accepted doc without mutual friend doc — clean up and recreate cleanly
      await deleteDoc(reqRef);
    } else {
      await updateDoc(reqRef, {
        fromUid: myProfile.uid,
        toUid: peerProfile.uid,
        status: 'pending',
        senderName,
        senderUsername,
        senderPhoto,
        recipientName,
        recipientUsername,
        recipientPhoto,
        updatedAt: serverTimestamp(),
      });
      return {
        ...data,
        fromUid: myProfile.uid,
        toUid: peerProfile.uid,
        status: 'pending',
        senderName,
        senderUsername,
        senderPhoto,
        recipientName,
        recipientUsername,
        recipientPhoto,
      };
    }
  }

  const payload = {
    requestId: pairId,
    fromUid: myProfile.uid,
    toUid: peerProfile.uid,
    participantIds: [myProfile.uid, peerProfile.uid].sort(),
    status: 'pending' as const,
    senderName,
    senderUsername,
    senderPhoto,
    recipientName,
    recipientUsername,
    recipientPhoto,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(reqRef, payload);
    return payload as FriendRequestRecord;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `friendRequests/${pairId}`);
  }
}

export async function acceptFriendRequest(
  request: FriendRequestRecord,
  myProfile: UserProfile
): Promise<void> {
  const currentUser = auth.currentUser;
  if (!currentUser || currentUser.uid !== myProfile.uid) {
    throw new Error('Authentication session mismatch.');
  }
  if (request.toUid !== myProfile.uid || request.status !== 'pending') {
    throw new Error('Only the recipient can accept a pending friend request.');
  }
  await ensureFreshVerifiedToken(currentUser);

  const pairId = request.requestId;
  const senderUid = request.fromUid;
  const recipientUid = request.toUid;
  const blocked = await isBlockedBetweenUsers(senderUid, recipientUid);
  if (blocked) {
    throw new Error('Cannot accept a friend request while a block is active.');
  }

  const batch = writeBatch(db);
  batch.update(doc(db, 'friendRequests', pairId), {
    status: 'accepted',
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'users', senderUid, 'friends', recipientUid), {
    friendUid: recipientUid,
    requestId: pairId,
    displayName: (myProfile.fullName || request.recipientName || 'User').slice(0, 80),
    username: (myProfile.username || request.recipientUsername || 'user').slice(0, 32),
    photoUrl: (myProfile.photoUrl || request.recipientPhoto || '').slice(0, 1000),
    isCloseFriend: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'users', recipientUid, 'friends', senderUid), {
    friendUid: senderUid,
    requestId: pairId,
    displayName: (request.senderName || 'User').slice(0, 80),
    username: (request.senderUsername || 'user').slice(0, 32),
    photoUrl: (request.senderPhoto || '').slice(0, 1000),
    isCloseFriend: false,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'users', recipientUid, 'contacts', senderUid), {
    contactUid: senderUid,
    displayName: (request.senderName || 'User').slice(0, 80),
    blocked: false,
    createdAt: serverTimestamp(),
  });
  batch.set(doc(db, 'users', recipientUid, 'allowedViewers', senderUid), {
    viewerUid: senderUid,
    allowed: true,
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
    syncMyActiveStatusesAudience(recipientUid).catch(() => {});
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `friendRequests/${pairId}`);
  }
}

export async function rejectFriendRequest(
  request: FriendRequestRecord,
  myUid: string
): Promise<void> {
  if (request.toUid !== myUid || request.status !== 'pending') {
    throw new Error('Only the recipient can reject a pending request.');
  }
  const path = `friendRequests/${request.requestId}`;
  try {
    await updateDoc(doc(db, 'friendRequests', request.requestId), {
      status: 'rejected',
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function cancelFriendRequest(
  request: FriendRequestRecord,
  myUid: string
): Promise<void> {
  if (request.fromUid !== myUid || request.status !== 'pending') {
    throw new Error('Only the sender can cancel a sent request.');
  }
  const path = `friendRequests/${request.requestId}`;
  try {
    await updateDoc(doc(db, 'friendRequests', request.requestId), {
      status: 'cancelled',
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function removeFriend(
  myProfile: UserProfile,
  friendUid: string
): Promise<void> {
  const myUid = myProfile.uid;
  const pairId = friendPairId(myUid, friendUid);
  const batch = writeBatch(db);
  batch.delete(doc(db, 'users', myUid, 'friends', friendUid));
  batch.delete(doc(db, 'users', friendUid, 'friends', myUid));
  batch.delete(doc(db, 'friendRequests', pairId));
  batch.delete(doc(db, 'users', myUid, 'allowedViewers', friendUid));

  const nextExcluded = (myProfile.statusExcludedUids || []).filter((id) => id !== friendUid);
  const nextIncluded = (myProfile.statusIncludedUids || []).filter((id) => id !== friendUid);
  const nextClose = (myProfile.statusCloseFriendsUids || []).filter((id) => id !== friendUid);
  batch.update(doc(db, 'users', myUid), {
    statusExcludedUids: nextExcluded,
    statusIncludedUids: nextIncluded,
    statusCloseFriendsUids: nextClose,
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
    await syncMyActiveStatusesAudience(myUid, [], [friendUid]);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${myUid}/friends/${friendUid}`);
  }
}

export async function blockUserStrict(
  myProfile: UserProfile,
  target: { uid: string; fullName: string }
): Promise<void> {
  const myUid = myProfile.uid;
  const targetUid = target.uid;
  const pairId = friendPairId(myUid, targetUid);
  const batch = writeBatch(db);
  batch.set(doc(db, 'users', myUid, 'blockedUsers', targetUid), {
    blockedUid: targetUid,
    blocked: true,
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, 'users', myUid, 'contacts', targetUid), {
    contactUid: targetUid,
    displayName: (target.fullName || 'Blocked User').slice(0, 80),
    blocked: true,
    createdAt: serverTimestamp(),
  });
  batch.set(doc(db, 'users', myUid, 'allowedViewers', targetUid), {
    viewerUid: targetUid,
    allowed: false,
    updatedAt: serverTimestamp(),
  });
  batch.delete(doc(db, 'users', myUid, 'friends', targetUid));
  batch.delete(doc(db, 'users', targetUid, 'friends', myUid));
  batch.delete(doc(db, 'friendRequests', pairId));

  const nextExcluded = (myProfile.statusExcludedUids || []).filter((id) => id !== targetUid);
  const nextIncluded = (myProfile.statusIncludedUids || []).filter((id) => id !== targetUid);
  const nextClose = (myProfile.statusCloseFriendsUids || []).filter((id) => id !== targetUid);
  batch.update(doc(db, 'users', myUid), {
    statusExcludedUids: nextExcluded,
    statusIncludedUids: nextIncluded,
    statusCloseFriendsUids: nextClose,
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
    await syncMyActiveStatusesAudience(myUid, [], [targetUid]);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${myUid}/blockedUsers/${targetUid}`);
  }
}

export async function unblockUserStrict(
  myUid: string,
  targetUid: string
): Promise<void> {
  const batch = writeBatch(db);
  batch.delete(doc(db, 'users', myUid, 'blockedUsers', targetUid));
  const contactRef = doc(db, 'users', myUid, 'contacts', targetUid);
  const contactSnap = await getDoc(contactRef);
  if (contactSnap.exists()) {
    batch.update(contactRef, { blocked: false });
  }
  try {
    await batch.commit();
    syncMyActiveStatusesAudience(myUid).catch(() => {});
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${myUid}/blockedUsers/${targetUid}`);
  }
}

export async function setFriendCloseFriend(
  myProfile: UserProfile,
  friendUid: string,
  isCloseFriend: boolean
): Promise<void> {
  const myUid = myProfile.uid;
  const currentClose = new Set(myProfile.statusCloseFriendsUids || []);
  if (isCloseFriend) currentClose.add(friendUid);
  else currentClose.delete(friendUid);
  const nextClose = Array.from(currentClose).sort().slice(0, 200);

  const batch = writeBatch(db);
  batch.update(doc(db, 'users', myUid, 'friends', friendUid), {
    isCloseFriend,
    updatedAt: serverTimestamp(),
  });
  batch.update(doc(db, 'users', myUid), {
    statusCloseFriendsUids: nextClose,
    updatedAt: serverTimestamp(),
  });
  try {
    await batch.commit();
    await syncMyActiveStatusesAudience(myUid);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${myUid}/friends/${friendUid}`);
  }
}

export async function saveStatusPrivacySettings(
  myProfile: UserProfile,
  settings: {
    privacyMode: StatusPrivacyMode;
    excludedUids: string[];
    includedUids: string[];
    closeFriendUids: string[];
    allowSharing: boolean;
  },
  acceptedFriendUids: string[]
): Promise<void> {
  const myUid = myProfile.uid;
  const friendSet = new Set(acceptedFriendUids);
  const cleanExcluded = Array.from(new Set(settings.excludedUids.filter((u) => friendSet.has(u)))).sort().slice(0, 200);
  const cleanIncluded = Array.from(new Set(settings.includedUids.filter((u) => friendSet.has(u)))).sort().slice(0, 200);
  const cleanClose = Array.from(new Set(settings.closeFriendUids.filter((u) => friendSet.has(u)))).sort().slice(0, 200);

  await updateUserProfile(myProfile, {
    privacyStatus: settings.privacyMode === 'everyone' ? 'everyone' : 'contacts',
    statusPrivacyMode: settings.privacyMode,
    statusExcludedUids: cleanExcluded,
    statusIncludedUids: cleanIncluded,
    statusCloseFriendsUids: cleanClose,
    statusAllowSharing: settings.allowSharing,
  });

  // Mirror isCloseFriend flag onto mutual friend records (best effort)
  const closeSet = new Set(cleanClose);
  const batch = writeBatch(db);
  let pending = 0;
  for (const fUid of acceptedFriendUids.slice(0, 200)) {
    batch.update(doc(db, 'users', myUid, 'friends', fUid), {
      isCloseFriend: closeSet.has(fUid),
      updatedAt: serverTimestamp(),
    });
    pending += 1;
  }
  if (pending > 0) {
    await batch.commit().catch(() => {});
  }

  await syncMyActiveStatusesAudience(myUid);
}

export async function addOrUpdateContact(
  myUid: string,
  contactUid: string,
  displayName: string,
  blocked: boolean
): Promise<void> {
  const path = `users/${myUid}/contacts/${contactUid}`;
  try {
    const ref = doc(db, 'users', myUid, 'contacts', contactUid);
    const viewerRef = doc(db, 'users', myUid, 'allowedViewers', contactUid);
    const blockedRef = doc(db, 'users', myUid, 'blockedUsers', contactUid);
    const snap = await getDoc(ref);
    const batch = writeBatch(db);
    if (snap.exists()) {
      batch.update(ref, { displayName: displayName.slice(0, 80), blocked });
    } else {
      batch.set(ref, {
        contactUid,
        displayName: displayName.slice(0, 80),
        blocked,
        createdAt: serverTimestamp(),
      });
    }
    batch.set(viewerRef, {
      viewerUid: contactUid,
      allowed: !blocked,
      updatedAt: serverTimestamp(),
    });
    if (blocked) {
      batch.set(blockedRef, {
        blockedUid: contactUid,
        blocked: true,
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.delete(blockedRef);
    }
    await batch.commit();
    syncMyActiveStatusesAudience(myUid).catch(() => {});
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function syncBlockedUsersFromContacts(
  myUid: string,
  contacts: ContactRecord[]
): Promise<void> {
  if (!myUid) return;
  try {
    const existingSnap = await getDocs(
      query(collection(db, 'users', myUid, 'blockedUsers'), limit(200))
    );
    const existingBlocked = new Set<string>(existingSnap.docs.map((d) => d.id));
    const desiredBlocked = new Set<string>(
      contacts.filter((c) => c.blocked).map((c) => c.contactUid)
    );

    const batch = writeBatch(db);
    let pending = 0;

    for (const uid of desiredBlocked) {
      if (!existingBlocked.has(uid)) {
        batch.set(doc(db, 'users', myUid, 'blockedUsers', uid), {
          blockedUid: uid,
          blocked: true,
          updatedAt: serverTimestamp(),
        });
        pending += 1;
      }
    }
    for (const uid of existingBlocked) {
      if (!desiredBlocked.has(uid)) {
        batch.delete(doc(db, 'users', myUid, 'blockedUsers', uid));
        pending += 1;
      }
    }

    if (pending > 0) {
      await batch.commit();
      syncMyActiveStatusesAudience(myUid).catch(() => {});
    }
  } catch {
    // Non-critical background sync
  }
}

export function subscribeDidPeerBlockMe(
  peerUid: string,
  myUid: string,
  cb: (blocked: boolean) => void
): () => void {
  if (!peerUid || !myUid || peerUid === myUid) {
    cb(false);
    return () => {};
  }
  return onSnapshot(
    doc(db, 'users', peerUid, 'blockedUsers', myUid),
    (snap) => {
      cb(snap.exists() && snap.data()?.blocked === true);
    },
    () => {
      cb(false);
    }
  );
}

export async function isBlockedBetweenUsers(myUid: string, peerUid: string): Promise<boolean> {
  if (!myUid || !peerUid || myUid === peerUid) return false;
  try {
    const [mine, theirs] = await Promise.all([
      getDoc(doc(db, 'users', myUid, 'blockedUsers', peerUid)),
      getDoc(doc(db, 'users', peerUid, 'blockedUsers', myUid)),
    ]);
    return (
      (mine.exists() && mine.data()?.blocked === true) ||
      (theirs.exists() && theirs.data()?.blocked === true)
    );
  } catch {
    return false;
  }
}

export async function syncAllowedViewersFromContacts(
  myUid: string,
  contacts: ContactRecord[],
  extraAllowedUids: string[] = []
): Promise<void> {
  if (!myUid) return;
  const blockedSet = new Set(contacts.filter((c) => c.blocked).map((c) => c.contactUid));
  const desiredMap = new Map<string, boolean>();
  for (const c of contacts) {
    if (c.contactUid && c.contactUid !== myUid) {
      desiredMap.set(c.contactUid, !c.blocked);
    }
  }
  for (const peerUid of extraAllowedUids) {
    if (peerUid && peerUid !== myUid && !blockedSet.has(peerUid) && !desiredMap.has(peerUid)) {
      desiredMap.set(peerUid, true);
    }
  }
  if (desiredMap.size === 0) return;

  try {
    const existingSnap = await getDocs(
      query(collection(db, 'users', myUid, 'allowedViewers'), limit(200))
    );
    const existingMap = new Map<string, boolean>();
    existingSnap.docs.forEach((d) => {
      existingMap.set(d.id, Boolean(d.data()?.allowed));
    });

    const batch = writeBatch(db);
    let pendingWrites = 0;
    for (const [viewerUid, desired] of desiredMap.entries()) {
      if (existingMap.get(viewerUid) !== desired) {
        batch.set(doc(db, 'users', myUid, 'allowedViewers', viewerUid), {
          viewerUid,
          allowed: desired,
          updatedAt: serverTimestamp(),
        });
        pendingWrites += 1;
        if (pendingWrites >= 450) break;
      }
    }
    if (pendingWrites > 0) {
      await batch.commit();
    }
  } catch {
    // Non-critical background sync
  }
}

export async function fetchAllowedContactViewerMap(
  viewerUid: string,
  targetUids: string[]
): Promise<Record<string, boolean>> {
  const unique = Array.from(new Set(targetUids.filter((u) => u && u !== viewerUid)));
  const result: Record<string, boolean> = {};
  if (unique.length === 0) return result;

  await Promise.all(
    unique.map(async (targetUid) => {
      try {
        const snap = await getDoc(doc(db, 'users', targetUid, 'allowedViewers', viewerUid));
        result[targetUid] = snap.exists() && snap.data()?.allowed === true;
      } catch {
        result[targetUid] = false;
      }
    })
  );
  return result;
}

export async function fetchBlockedByAuthorsMap(
  viewerUid: string,
  authorUids: string[]
): Promise<Record<string, boolean>> {
  const unique = Array.from(new Set(authorUids.filter((u) => u && u !== viewerUid)));
  const result: Record<string, boolean> = {};
  if (unique.length === 0) return result;

  await Promise.all(
    unique.map(async (authorUid) => {
      try {
        const snap = await getDoc(doc(db, 'users', authorUid, 'blockedUsers', viewerUid));
        result[authorUid] = snap.exists() && snap.data()?.blocked === true;
      } catch {
        result[authorUid] = false;
      }
    })
  );
  return result;
}

export async function updateUserPresenceTimestamp(
  uid: string,
  isOnline: boolean
): Promise<void> {
  const user = auth.currentUser;
  if (!user || user.uid !== uid) return;
  try {
    await updateDoc(doc(db, 'users', uid), {
      isOnline,
      lastSeen: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Non-critical presence doc sync (realtime WS/RTDB handles live state)
  }
}

export function subscribeUserProfile(
  uid: string,
  cb: (profile: UserProfile | null) => void
): () => void {
  const path = `users/${uid}`;
  return onSnapshot(
    doc(db, 'users', uid),
    (snap) => {
      if (!snap.metadata.fromCache) {
        setSyncStatusPatch({ mode: 'online-synced', isOnline: true, lastSyncedAtMs: Date.now(), lastError: '' });
      }
      cb(snap.exists() ? (snap.data() as UserProfile) : null);
    },
    (err) => handleSnapshotError(err, OperationType.GET, path)
  );
}

// Public directory listing is permanently removed for user privacy.
// Only accepted mutual friends are loaded via subscribeFriends().

export function subscribeContacts(
  myUid: string,
  cb: (contacts: ContactRecord[]) => void
): () => void {
  const path = `users/${myUid}/contacts`;
  const q = query(collection(db, 'users', myUid, 'contacts'), limit(200));
  return onSnapshot(
    q,
    (snap) => {
      if (!snap.metadata.fromCache) {
        setSyncStatusPatch({ mode: 'online-synced', isOnline: true, lastSyncedAtMs: Date.now(), lastError: '' });
      }
      cb(snap.docs.map((d) => d.data() as ContactRecord));
    },
    (err) => handleSnapshotError(err, OperationType.LIST, path)
  );
}

export function subscribeInbox(
  myUid: string,
  cb: (entries: InboxEntry[]) => void
): () => void {
  const path = `users/${myUid}/inbox`;
  const q = query(
    collection(db, 'users', myUid, 'inbox'),
    orderBy('lastMessageAt', 'desc'),
    limit(100)
  );
  return onSnapshot(
    q,
    (snap) => {
      if (!snap.metadata.fromCache) {
        setSyncStatusPatch({ mode: 'online-synced', isOnline: true, lastSyncedAtMs: Date.now(), lastError: '' });
      }
      cb(snap.docs.map((d) => d.data() as InboxEntry));
    },
    (err) => handleSnapshotError(err, OperationType.LIST, path)
  );
}

export async function startDirectConversation(
  myProfile: UserProfile,
  peerProfile: UserProfile
): Promise<string> {
  const convId = directConversationId(myProfile.uid, peerProfile.uid);
  const myInboxRef = doc(db, 'users', myProfile.uid, 'inbox', convId);

  try {
    const existingInbox = await getDoc(myInboxRef);
    if (existingInbox.exists()) {
      return convId;
    }

    const batch = writeBatch(db);
    batch.set(doc(db, 'conversations', convId), {
      convId,
      type: 'direct',
      title: peerProfile.fullName,
      description: '',
      photoUrl: peerProfile.photoUrl || '',
      inviteEnabled: false,
      onlyAdminsPost: false,
      createdBy: myProfile.uid,
      memberCount: 2,
      lastMessagePreview: 'Conversation started',
      lastMessageSenderId: myProfile.uid,
      lastMessageAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'conversations', convId, 'members', myProfile.uid), {
      uid: myProfile.uid,
      role: 'admin',
      addedBy: myProfile.uid,
      canSend: true,
      joinedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'conversations', convId, 'members', peerProfile.uid), {
      uid: peerProfile.uid,
      role: 'member',
      addedBy: myProfile.uid,
      canSend: true,
      joinedAt: serverTimestamp(),
    });

    batch.set(myInboxRef, {
      convId,
      type: 'direct',
      peerUid: peerProfile.uid,
      title: peerProfile.fullName,
      photoUrl: peerProfile.photoUrl || '',
      lastMessagePreview: 'Conversation started',
      lastMessageSenderId: myProfile.uid,
      lastMessageAt: serverTimestamp(),
      unreadCount: 0,
      pinned: false,
      archived: false,
      mutedUntil: 0,
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'users', peerProfile.uid, 'inbox', convId), {
      convId,
      type: 'direct',
      peerUid: myProfile.uid,
      title: myProfile.fullName,
      photoUrl: myProfile.photoUrl || '',
      lastMessagePreview: 'Conversation started',
      lastMessageSenderId: myProfile.uid,
      lastMessageAt: serverTimestamp(),
      unreadCount: 0,
      pinned: false,
      archived: false,
      mutedUntil: 0,
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'users', myProfile.uid, 'allowedViewers', peerProfile.uid), {
      viewerUid: peerProfile.uid,
      allowed: true,
      updatedAt: serverTimestamp(),
    });

    await batch.commit();
    syncMyActiveStatusesAudience(myProfile.uid).catch(() => {});
    return convId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `conversations/${convId}`);
  }
}

export async function createGroupConversation(params: {
  myProfile: UserProfile;
  title: string;
  description: string;
  photoUrl: string;
  members: UserProfile[];
}): Promise<string> {
  const { myProfile, title, description, photoUrl, members } = params;
  const convId = `grp_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const inviteCode = `WCINV-${crypto.randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase()}`;

  const uniquePeers = members.filter((m) => m.uid !== myProfile.uid);
  const totalCount = uniquePeers.length + 1;

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'conversations', convId), {
      convId,
      type: 'group',
      title: title.trim().slice(0, 100),
      description: description.trim().slice(0, 400),
      photoUrl: photoUrl.slice(0, 1000),
      inviteCode,
      inviteEnabled: true,
      onlyAdminsPost: false,
      createdBy: myProfile.uid,
      memberCount: totalCount,
      lastMessagePreview: `${myProfile.fullName} created the group`,
      lastMessageSenderId: myProfile.uid,
      lastMessageAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'conversations', convId, 'members', myProfile.uid), {
      uid: myProfile.uid,
      role: 'admin',
      addedBy: myProfile.uid,
      canSend: true,
      joinedAt: serverTimestamp(),
    });

    batch.set(doc(db, 'users', myProfile.uid, 'inbox', convId), {
      convId,
      type: 'group',
      title: title.trim().slice(0, 100),
      photoUrl: photoUrl.slice(0, 1000),
      lastMessagePreview: `${myProfile.fullName} created the group`,
      lastMessageSenderId: myProfile.uid,
      lastMessageAt: serverTimestamp(),
      unreadCount: 0,
      pinned: false,
      archived: false,
      mutedUntil: 0,
      updatedAt: serverTimestamp(),
    });

    for (const member of uniquePeers) {
      batch.set(doc(db, 'conversations', convId, 'members', member.uid), {
        uid: member.uid,
        role: 'member',
        addedBy: myProfile.uid,
        canSend: true,
        joinedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'users', member.uid, 'inbox', convId), {
        convId,
        type: 'group',
        title: title.trim().slice(0, 100),
        photoUrl: photoUrl.slice(0, 1000),
        lastMessagePreview: `${myProfile.fullName} added you`,
        lastMessageSenderId: myProfile.uid,
        lastMessageAt: serverTimestamp(),
        unreadCount: 1,
        pinned: false,
        archived: false,
        mutedUntil: 0,
        updatedAt: serverTimestamp(),
      });
    }

    await batch.commit();

    // Register invite link document after conversation & admin member exist
    await setDoc(doc(db, 'groupInvites', inviteCode), {
      inviteCode,
      convId,
      title: title.trim().slice(0, 100),
      photoUrl: photoUrl.slice(0, 1000),
      createdBy: myProfile.uid,
      enabled: true,
      createdAt: serverTimestamp(),
    });

    return convId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `conversations/${convId}`);
  }
}

export async function joinGroupByInviteCode(
  myProfile: UserProfile,
  inviteCode: string
): Promise<string> {
  const code = inviteCode.trim();
  try {
    const inviteSnap = await getDoc(doc(db, 'groupInvites', code));
    if (!inviteSnap.exists()) {
      throw new Error('Invite link is invalid or disabled.');
    }
    const { convId, title, photoUrl } = inviteSnap.data() as {
      convId: string;
      title: string;
      photoUrl: string;
    };

    const existingInbox = await getDoc(doc(db, 'users', myProfile.uid, 'inbox', convId));
    if (existingInbox.exists()) {
      return convId;
    }

    const batch = writeBatch(db);
    batch.set(doc(db, 'conversations', convId, 'members', myProfile.uid), {
      uid: myProfile.uid,
      role: 'member',
      addedBy: myProfile.uid,
      canSend: true,
      joinedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'users', myProfile.uid, 'inbox', convId), {
      convId,
      type: 'group',
      title,
      photoUrl: photoUrl || '',
      lastMessagePreview: 'Joined via invite link',
      lastMessageSenderId: myProfile.uid,
      lastMessageAt: serverTimestamp(),
      unreadCount: 0,
      pinned: false,
      archived: false,
      mutedUntil: 0,
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
    return convId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `groupInvites/${code}`);
  }
}

export function subscribeConversationMessages(
  convId: string,
  msgLimit: number,
  cb: (
    messages: ChatMessage[],
    meta?: { fromCache: boolean; hasPendingWrites: boolean }
  ) => void
): () => void {
  const path = `conversations/${convId}/messages`;
  const q = query(
    collection(db, 'conversations', convId, 'messages'),
    orderBy('createdAt', 'desc'),
    limit(msgLimit)
  );
  return onSnapshot(
    q,
    { includeMetadataChanges: true },
    (snap) => {
      if (!snap.metadata.fromCache) {
        setSyncStatusPatch({ mode: 'online-synced', isOnline: true, lastSyncedAtMs: Date.now(), lastError: '' });
      }
      const list = snap.docs
        .map((d) => ({
          id: d.id,
          ...(d.data() as Omit<ChatMessage, 'id'>),
          pendingSync: d.metadata.hasPendingWrites,
        }))
        .reverse();
      cb(list, {
        fromCache: snap.metadata.fromCache,
        hasPendingWrites: snap.metadata.hasPendingWrites,
      });
    },
    (err) => handleSnapshotError(err, OperationType.LIST, path)
  );
}

export function subscribeConversationMembers(
  convId: string,
  cb: (members: ConversationMember[]) => void
): () => void {
  const path = `conversations/${convId}/members`;
  const q = query(collection(db, 'conversations', convId, 'members'), limit(250));
  return onSnapshot(
    q,
    (snap) => cb(snap.docs.map((d) => d.data() as ConversationMember)),
    (err) => handleSnapshotError(err, OperationType.LIST, path)
  );
}

export async function sendChatMessage(params: {
  messageId?: string;
  convId: string;
  convType: 'direct' | 'group';
  convTitle: string;
  convPhoto: string;
  senderProfile: UserProfile;
  memberUids: string[];
  type: MessageType;
  text: string;
  ciphertext?: string;
  iv?: string;
  senderPublicKeyJwk?: string;
  isEncrypted: boolean;
  mediaUrl?: string;
  mediaName?: string;
  mediaSize?: number;
  mediaMime?: string;
  audioDuration?: number;
  replyToId?: string;
  replyPreview?: string;
  forwarded?: boolean;
  viewOnce?: boolean;
}): Promise<string> {
  const {
    messageId: customMessageId,
    convId,
    convType,
    convTitle,
    convPhoto,
    senderProfile,
    memberUids,
    type,
    text,
    ciphertext,
    iv,
    senderPublicKeyJwk,
    isEncrypted,
    mediaUrl,
    mediaName,
    mediaSize,
    mediaMime,
    audioDuration,
    replyToId,
    replyPreview,
    forwarded,
    viewOnce,
  } = params;

  const isViewOnce = Boolean(
    viewOnce && (type === 'image' || type === 'video' || type === 'voice' || type === 'audio')
  );
  const messageId = customMessageId || `msg_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const isVideoNote = isVideoNoteMessage({ type, mediaName });
  const previewText = isViewOnce
    ? type === 'image'
      ? 'View Once Photo'
      : type === 'video'
        ? isVideoNote
          ? 'View Once Video Note'
          : 'View Once Video'
        : 'View Once Voice'
    : type === 'text'
      ? isEncrypted
        ? 'Encrypted message'
        : text.slice(0, 120)
      : type === 'image'
        ? 'Photo'
        : type === 'video'
          ? isVideoNote
            ? 'Video note'
            : 'Video'
          : type === 'voice'
            ? 'Voice message'
            : mediaName || 'Attachment';

  try {
    const batch = writeBatch(db);
    const msgPayload: Record<string, unknown> = {
      senderId: senderProfile.uid,
      senderName: senderProfile.fullName,
      type,
      text: text.slice(0, 4000),
      isEncrypted,
      forwarded: Boolean(forwarded),
      edited: false,
      deletedForEveryone: false,
      deletedForIds: [],
      deliveredByIds: [senderProfile.uid],
      readByIds: [senderProfile.uid],
      reactionEntries: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (isViewOnce) {
      msgPayload.viewOnce = true;
      msgPayload.viewOnceConsumed = false;
    }
    if (ciphertext) msgPayload.ciphertext = ciphertext;
    if (iv) msgPayload.iv = iv;
    if (senderPublicKeyJwk) msgPayload.senderPublicKeyJwk = senderPublicKeyJwk;
    if (mediaUrl) msgPayload.mediaUrl = mediaUrl;
    if (mediaName) msgPayload.mediaName = mediaName;
    if (typeof mediaSize === 'number') msgPayload.mediaSize = mediaSize;
    if (mediaMime) msgPayload.mediaMime = mediaMime;
    if (typeof audioDuration === 'number') msgPayload.audioDuration = audioDuration;
    if (replyToId) msgPayload.replyToId = replyToId;
    if (replyPreview) msgPayload.replyPreview = replyPreview.slice(0, 200);

    batch.set(doc(db, 'conversations', convId, 'messages', messageId), msgPayload);

    batch.update(doc(db, 'conversations', convId), {
      lastMessagePreview: previewText,
      lastMessageSenderId: senderProfile.uid,
      lastMessageAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    for (const memberUid of memberUids) {
      const inboxRef = doc(db, 'users', memberUid, 'inbox', convId);
      if (memberUid === senderProfile.uid) {
        batch.update(inboxRef, {
          lastMessagePreview: previewText,
          lastMessageSenderId: senderProfile.uid,
          lastMessageAt: serverTimestamp(),
          unreadCount: 0,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.update(inboxRef, {
          lastMessagePreview: previewText,
          lastMessageSenderId: senderProfile.uid,
          lastMessageAt: serverTimestamp(),
          unreadCount: increment(1),
          ...(convType === 'direct'
            ? { title: senderProfile.fullName, photoUrl: senderProfile.photoUrl || '' }
            : { title: convTitle, photoUrl: convPhoto || '' }),
          updatedAt: serverTimestamp(),
        });
      }
    }

    await batch.commit();
    return messageId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `conversations/${convId}/messages`);
  }
}

export async function markInboxRead(myUid: string, convId: string): Promise<void> {
  const path = `users/${myUid}/inbox/${convId}`;
  try {
    await updateDoc(doc(db, 'users', myUid, 'inbox', convId), {
      unreadCount: 0,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateInboxFlags(
  myUid: string,
  convId: string,
  flags: Partial<Pick<InboxEntry, 'pinned' | 'archived' | 'locked' | 'mutedUntil'>>
): Promise<void> {
  const path = `users/${myUid}/inbox/${convId}`;
  try {
    await updateDoc(doc(db, 'users', myUid, 'inbox', convId), {
      ...flags,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function editChatMessage(
  convId: string,
  messageId: string,
  newText: string,
  encrypted?: { ciphertext: string; iv: string }
): Promise<void> {
  const path = `conversations/${convId}/messages/${messageId}`;
  try {
    await updateDoc(doc(db, 'conversations', convId, 'messages', messageId), {
      text: newText.slice(0, 4000),
      ...(encrypted ? { ciphertext: encrypted.ciphertext, iv: encrypted.iv } : {}),
      edited: true,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteMessageForEveryone(
  convId: string,
  messageId: string,
  mediaUrl?: string
): Promise<void> {
  const path = `conversations/${convId}/messages/${messageId}`;
  try {
    await updateDoc(doc(db, 'conversations', convId, 'messages', messageId), {
      text: '',
      ciphertext: '',
      iv: '',
      mediaUrl: '',
      deletedForEveryone: true,
      updatedAt: serverTimestamp(),
    });
    if (mediaUrl) {
      await deleteUploadedMediaFile(mediaUrl);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function consumeViewOnceMessage(
  convId: string,
  messageId: string,
  myUid: string,
  mediaUrl?: string
): Promise<void> {
  const path = `conversations/${convId}/messages/${messageId}`;
  try {
    await updateDoc(doc(db, 'conversations', convId, 'messages', messageId), {
      viewOnce: true,
      viewOnceConsumed: true,
      viewOnceOpenedAt: serverTimestamp(),
      viewOnceOpenedByUid: myUid,
      mediaUrl: '',
      updatedAt: serverTimestamp(),
    });
    if (mediaUrl) {
      await deleteUploadedMediaFile(mediaUrl);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteMessageForMe(
  convId: string,
  messageId: string,
  currentIds: string[],
  myUid: string
): Promise<void> {
  if (currentIds.includes(myUid)) return;
  const path = `conversations/${convId}/messages/${messageId}`;
  try {
    await updateDoc(doc(db, 'conversations', convId, 'messages', messageId), {
      deletedForIds: [...currentIds, myUid].slice(0, 250),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function clearAllMessagesForMe(
  myUid: string,
  convId: string,
  knownLatestMs?: number
): Promise<number> {
  const path = `users/${myUid}/inbox/${convId}`;
  try {
    let latestServerMs = knownLatestMs || 0;
    try {
      const latestSnap = await getDocs(
        query(
          collection(db, 'conversations', convId, 'messages'),
          orderBy('createdAt', 'desc'),
          limit(1)
        )
      );
      if (!latestSnap.empty) {
        const ts = latestSnap.docs[0].data()?.createdAt as
          | { toMillis?: () => number; toDate?: () => Date }
          | number
          | undefined;
        if (typeof ts === 'number') {
          latestServerMs = Math.max(latestServerMs, ts);
        } else if (typeof ts?.toMillis === 'function') {
          latestServerMs = Math.max(latestServerMs, ts.toMillis());
        } else if (typeof ts?.toDate === 'function') {
          latestServerMs = Math.max(latestServerMs, ts.toDate().getTime());
        }
      }
    } catch {
      // Fallback to local clock if newest message lookup fails
    }

    const clearedBeforeMs = Math.max(latestServerMs + 1, Date.now());
    await updateDoc(doc(db, 'users', myUid, 'inbox', convId), {
      clearedBeforeMs,
      lastMessagePreview: 'Messages cleared',
      unreadCount: 0,
      updatedAt: serverTimestamp(),
    });
    return clearedBeforeMs;
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteMyRecentMessagesForEveryone(
  convId: string,
  myUid: string
): Promise<number> {
  const path = `conversations/${convId}/messages`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'conversations', convId, 'messages'),
        orderBy('createdAt', 'desc'),
        limit(100)
      )
    );
    const nowMs = Date.now();
    const eligible = snap.docs.filter((d) => {
      const data = d.data() as ChatMessage;
      if (data.senderId !== myUid || data.deletedForEveryone) return false;
      const ts = data.createdAt as
        | { toMillis?: () => number; toDate?: () => Date }
        | number
        | undefined;
      const createdMs =
        typeof ts === 'number'
          ? ts
          : typeof ts?.toMillis === 'function'
            ? ts.toMillis()
            : typeof ts?.toDate === 'function'
              ? ts.toDate().getTime()
              : null;
      return createdMs !== null && nowMs - createdMs < 15 * 60 * 1000;
    });

    if (eligible.length === 0) return 0;

    const batch = writeBatch(db);
    const mediaToDelete: string[] = [];
    eligible.forEach((d) => {
      const data = d.data() as ChatMessage;
      if (data.mediaUrl) mediaToDelete.push(data.mediaUrl);
      batch.update(d.ref, {
        text: '',
        ciphertext: '',
        iv: '',
        mediaUrl: '',
        deletedForEveryone: true,
        updatedAt: serverTimestamp(),
      });
    });

    await batch.commit();
    await Promise.all(mediaToDelete.map((u) => deleteUploadedMediaFile(u).catch(() => {})));
    return eligible.length;
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function toggleMessageReaction(
  convId: string,
  messageId: string,
  currentEntries: string[],
  myUid: string,
  emoji: string
): Promise<void> {
  const filtered = currentEntries.filter((e) => !e.startsWith(`${myUid}:`));
  const existingSame = currentEntries.includes(`${myUid}:${emoji}`);
  const next = existingSame ? filtered : [...filtered, `${myUid}:${emoji}`].slice(0, 250);
  const path = `conversations/${convId}/messages/${messageId}`;
  try {
    await updateDoc(doc(db, 'conversations', convId, 'messages', messageId), {
      reactionEntries: next,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function markMessageRead(
  convId: string,
  messageId: string,
  deliveredByIds: string[],
  readByIds: string[],
  myUid: string,
  sendReadReceipt: boolean
): Promise<void> {
  const needsDelivered = !deliveredByIds.includes(myUid);
  const needsRead = sendReadReceipt && !readByIds.includes(myUid);
  if (!needsDelivered && !needsRead) return;
  const path = `conversations/${convId}/messages/${messageId}`;
  try {
    await updateDoc(doc(db, 'conversations', convId, 'messages', messageId), {
      ...(needsDelivered ? { deliveredByIds: [...deliveredByIds, myUid].slice(0, 250) } : {}),
      ...(needsRead ? { readByIds: [...readByIds, myUid].slice(0, 250) } : {}),
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Non-critical receipt sync
  }
}

export async function markConversationMessagesDelivered(
  convId: string,
  myUid: string
): Promise<void> {
  try {
    const q = query(
      collection(db, 'conversations', convId, 'messages'),
      orderBy('createdAt', 'desc'),
      limit(15)
    );
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      const data = d.data() as ChatMessage;
      if (data.senderId === myUid) continue;
      const delivered = data.deliveredByIds || [];
      if (!delivered.includes(myUid)) {
        await updateDoc(d.ref, {
          deliveredByIds: [...delivered, myUid].slice(0, 250),
          updatedAt: serverTimestamp(),
        }).catch(() => {});
      }
    }
  } catch {
    // Non-critical delivery sync
  }
}

async function registerStatusMediaWithServer(params: {
  mediaUrl: string;
  statusId: string;
  privacyMode: StatusPrivacyMode;
  visibleTo: string[];
  includedUids: string[];
  excludedUids: string[];
  blockedUids: string[];
  allowSharing: boolean;
  expiresAtMs: number;
}): Promise<void> {
  if (!params.mediaUrl || !params.mediaUrl.startsWith('/api/media/status/')) return;
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return;
    await fetch('/api/status/media/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(params),
    });
  } catch {
    // Best-effort sync; server denies access by default if asset isn't registered
  }
}

export async function fetchProtectedStatusMediaUrl(
  mediaUrl: string,
  statusId?: string
): Promise<string> {
  if (!mediaUrl || !mediaUrl.startsWith('/api/media/status/')) {
    return mediaUrl;
  }
  const token = await auth.currentUser?.getIdToken();
  if (!token) {
    throw new Error('Authentication required to view this status media.');
  }
  const res = await fetch('/api/status/media/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ mediaUrl, statusId }),
  });
  const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!res.ok || !data.url) {
    throw new Error(data.error || 'Access denied to this status media.');
  }
  return data.url;
}

export async function checkStatusReshareAllowed(status: StatusUpdate): Promise<{
  allowed: boolean;
  reason?: string;
}> {
  if (status.allowSharing === false) {
    return { allowed: false, reason: 'The author turned off resharing for this status.' };
  }
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return { allowed: false, reason: 'Sign in required.' };
    const res = await fetch('/api/status/reshare', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        statusId: status.id,
        ownerUid: status.uid,
        mediaUrl: status.mediaUrl || '',
        allowSharing: true,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      allowed?: boolean;
      error?: string;
    };
    if (!res.ok || data.allowed !== true) {
      return {
        allowed: false,
        reason: data.error || 'Resharing is not allowed for this status.',
      };
    }
    return { allowed: true };
  } catch {
    return { allowed: false, reason: 'Could not verify reshare permission right now.' };
  }
}

async function collectMyStatusAudienceInputs(myUid: string): Promise<{
  friendUids: string[];
  closeFriendUids: string[];
  contactUids: string[];
  allowedViewerUids: string[];
  directPeerUids: string[];
  blockedUids: string[];
}> {
  const [friendsRes, profileRes, blockedRes] = await Promise.allSettled([
    getDocs(query(collection(db, 'users', myUid, 'friends'), limit(200))),
    getDoc(doc(db, 'users', myUid)),
    getDocs(query(collection(db, 'users', myUid, 'blockedUsers'), limit(200))),
  ]);

  const blockedSet = new Set<string>();
  if (blockedRes.status === 'fulfilled') {
    blockedRes.value.docs.forEach((d) => {
      const data = d.data() as { blockedUid?: string; blocked?: boolean };
      const uid = data.blockedUid || d.id;
      if (uid && uid !== myUid && data.blocked !== false) {
        blockedSet.add(uid);
      }
    });
  }

  const friendUids: string[] = [];
  const closeFriendSet = new Set<string>();
  if (friendsRes.status === 'fulfilled') {
    friendsRes.value.docs.forEach((d) => {
      const data = d.data() as Partial<FriendRecord>;
      const uid = data.friendUid || d.id;
      if (!uid || uid === myUid || blockedSet.has(uid)) return;
      friendUids.push(uid);
      if (data.isCloseFriend) {
        closeFriendSet.add(uid);
      }
    });
  }

  if (profileRes.status === 'fulfilled' && profileRes.value.exists()) {
    const prof = profileRes.value.data() as UserProfile;
    const friendSet = new Set(friendUids);
    (prof.statusCloseFriendsUids || []).forEach((uid) => {
      if (uid && friendSet.has(uid) && !blockedSet.has(uid)) {
        closeFriendSet.add(uid);
      }
    });
  }

  return {
    friendUids,
    closeFriendUids: Array.from(closeFriendSet),
    contactUids: friendUids,
    allowedViewerUids: [],
    directPeerUids: [],
    blockedUids: Array.from(blockedSet),
  };
}

function sameStringArray(a?: string[], b?: string[]): boolean {
  const left = a || [];
  const right = b || [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export async function syncMyActiveStatusesAudience(
  myUid: string,
  _extraCandidateUids: string[] = [],
  extraBlockedUids: string[] = []
): Promise<void> {
  const user = auth.currentUser;
  if (!user || user.uid !== myUid) return;
  try {
    const [inputs, ownSnap] = await Promise.all([
      collectMyStatusAudienceInputs(myUid),
      getDocs(query(collection(db, 'statuses'), where('uid', '==', myUid), limit(50))),
    ]);
    const blockedSet = new Set([...inputs.blockedUids, ...extraBlockedUids]);
    const strictFriends = inputs.friendUids.filter((u) => !blockedSet.has(u));
    const closeFriends = inputs.closeFriendUids.filter((u) => !blockedSet.has(u));

    const now = Date.now();
    await Promise.all(
      ownSnap.docs.map(async (d) => {
        const st = { id: d.id, ...(d.data() as Omit<StatusUpdate, 'id'>) };
        if (typeof st.expiresAtMs !== 'number' || st.expiresAtMs <= now) return;
        const mode = getEffectiveStatusPrivacyMode(st);
        const nextAudience = buildStatusAudience({
          ownerUid: myUid,
          privacyMode: mode,
          contactUids: strictFriends,
          allowedViewerUids: [],
          directPeerUids: [],
          blockedUids: Array.from(blockedSet),
          excludedUids: st.excludedUids,
          includedUids: st.includedUids,
          closeFriendUids: mode === 'close_friends' ? closeFriends : undefined,
          strictFriendsOnly: true,
        });
        if (
          !sameStringArray(st.visibleTo, nextAudience.visibleTo) ||
          !sameStringArray(st.includedUids, nextAudience.includedUids) ||
          !sameStringArray(st.excludedUids, nextAudience.excludedUids)
        ) {
          await updateDoc(d.ref, {
            visibleTo: nextAudience.visibleTo,
            includedUids: nextAudience.includedUids,
            excludedUids: nextAudience.excludedUids,
          }).catch((err) => {
            console.warn(`Status audience sync failed for ${d.id}:`, err);
          });
        }
        if (st.mediaUrl && st.mediaUrl.startsWith('/api/media/status/')) {
          await registerStatusMediaWithServer({
            mediaUrl: st.mediaUrl,
            statusId: d.id,
            privacyMode: mode,
            visibleTo: nextAudience.visibleTo,
            includedUids: nextAudience.includedUids,
            excludedUids: nextAudience.excludedUids,
            blockedUids: Array.from(blockedSet),
            allowSharing: st.allowSharing !== false,
            expiresAtMs: st.expiresAtMs,
          });
        }
      })
    );
  } catch (err) {
    console.warn('Status audience background sync failed:', err);
  }
}

export async function publishStatusUpdate(params: {
  myProfile: UserProfile;
  /** Stable per composing attempt so a retry after a lost response cannot create a duplicate. */
  statusId?: string;
  type: 'text' | 'image' | 'video';
  text: string;
  bgColor: string;
  fontStyle?: 'sans' | 'serif' | 'mono';
  mediaUrl: string;
  caption: string;
  privacyMode: StatusPrivacyMode;
  excludedUids?: string[];
  includedUids?: string[];
  closeFriendUids?: string[];
  allowSharing?: boolean;
  extraCandidateUids?: string[];
  extraBlockedUids?: string[];
}): Promise<string> {
  const currentUser = auth.currentUser;
  if (!currentUser || currentUser.uid !== params.myProfile.uid) {
    throw new Error('Authentication session mismatch. Please sign in again to post a status.');
  }
  await ensureFreshVerifiedToken(currentUser);

  const cleanMediaUrl = (params.mediaUrl || '').trim();
  if (cleanMediaUrl.length > 1000) {
    throw new Error('Status media URL exceeds the maximum length (1000 characters).');
  }
  if (params.type !== 'text' && !cleanMediaUrl) {
    throw new Error('Uploaded status media URL is missing.');
  }

  const authorName =
    (params.myProfile.fullName || params.myProfile.username || 'User').trim().slice(0, 80) || 'User';
  const rawPhoto = typeof params.myProfile.photoUrl === 'string' ? params.myProfile.photoUrl.trim() : '';
  const authorPhoto = rawPhoto.length <= 1000 ? rawPhoto : '';

  const audienceInputs = await collectMyStatusAudienceInputs(currentUser.uid);
  const blockedUids = Array.from(
    new Set([...audienceInputs.blockedUids, ...(params.extraBlockedUids || [])])
  );
  const audience = buildStatusAudience({
    ownerUid: currentUser.uid,
    privacyMode: params.privacyMode,
    contactUids: audienceInputs.friendUids,
    allowedViewerUids: [],
    directPeerUids: [],
    blockedUids,
    excludedUids: params.excludedUids,
    includedUids: params.includedUids,
    closeFriendUids:
      params.privacyMode === 'close_friends'
        ? params.closeFriendUids || params.myProfile.statusCloseFriendsUids || audienceInputs.closeFriendUids
        : undefined,
    strictFriendsOnly: true,
  });

  const allowSharing =
    typeof params.allowSharing === 'boolean'
      ? params.allowSharing
      : params.myProfile.statusAllowSharing !== false;
  const expiresAtMs = Date.now() + 24 * 60 * 60 * 1000;

  const statusId = params.statusId || `st_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const path = `statuses/${statusId}`;
  const legacyPrivacy: 'contacts' | 'everyone' =
    params.privacyMode === 'everyone' ? 'everyone' : 'contacts';

  const payload = {
    uid: currentUser.uid,
    authorName,
    authorPhoto,
    type: params.type,
    text: params.text.slice(0, 700),
    bgColor: (params.bgColor || '#15803D').slice(0, 32),
    fontStyle: params.fontStyle || 'sans',
    mediaUrl: cleanMediaUrl,
    caption: params.caption.slice(0, 300),
    privacy: legacyPrivacy,
    privacyMode: params.privacyMode,
    excludedUids: audience.excludedUids,
    includedUids: audience.includedUids,
    visibleTo: audience.visibleTo,
    allowSharing,
    createdAt: serverTimestamp(),
    expiresAtMs,
  };

  try {
    await setDoc(doc(db, 'statuses', statusId), payload);
    if (cleanMediaUrl.startsWith('/api/media/status/')) {
      await registerStatusMediaWithServer({
        mediaUrl: cleanMediaUrl,
        statusId,
        privacyMode: params.privacyMode,
        visibleTo: audience.visibleTo,
        includedUids: audience.includedUids,
        excludedUids: audience.excludedUids,
        blockedUids,
        allowSharing,
        expiresAtMs,
      });
    }
    return statusId;
  } catch (err) {
    // A retry after a lost response: if our own document already exists the publish did succeed.
    try {
      const existing = await getDoc(doc(db, 'statuses', statusId));
      if (existing.exists() && (existing.data() as { uid?: string }).uid === params.myProfile.uid) {
        return statusId;
      }
    } catch {
      // fall through to the original error
    }
    handleFirestoreError(err, OperationType.CREATE, path);
  }
  return statusId;
}

export async function fetchActiveStatusesSnapshot(
  myUid: string,
  onError?: (message: string) => void
): Promise<StatusUpdate[]> {
  if (!myUid) return [];
  const queries: Array<[string, ReturnType<typeof query>]> = [
    ['own', query(collection(db, 'statuses'), where('uid', '==', myUid), limit(50))],
    ['visibleTo', query(collection(db, 'statuses'), where('visibleTo', 'array-contains', myUid), limit(100))],
    ['everyoneMode', query(collection(db, 'statuses'), where('privacyMode', '==', 'everyone'), limit(100))],
  ];

  const snaps = await Promise.allSettled(queries.map(([, q]) => getDocs(q)));
  const now = Date.now();
  const merged = new Map<string, StatusUpdate>();
  const errors: string[] = [];

  snaps.forEach((res, idx) => {
    const key = queries[idx][0];
    if (res.status !== 'fulfilled') {
      const reason = res.reason;
      const msg = reason instanceof Error ? reason.message : String(reason || 'Query failed');
      console.warn(`Status fetch [${key}] failed:`, reason);
      errors.push(`${key}: ${msg}`);
      return;
    }
    res.value.docs.forEach((d) => {
      const st = { id: d.id, ...(d.data() as Omit<StatusUpdate, 'id'>) };
      if (typeof st.expiresAtMs === 'number' && st.expiresAtMs > now) {
        merged.set(d.id, st);
      }
    });
  });

  if (errors.length > 0 && onError) {
    onError(errors[0]);
  }

  return Array.from(merged.values()).sort((a, b) => b.expiresAtMs - a.expiresAtMs);
}

export function subscribeActiveStatuses(
  myUid: string,
  cb: (statuses: StatusUpdate[]) => void,
  onError?: (message: string) => void
): () => void {
  const bucketMaps = {
    own: new Map<string, StatusUpdate>(),
    visibleTo: new Map<string, StatusUpdate>(),
    everyoneMode: new Map<string, StatusUpdate>(),
  };
  const readyBuckets = new Set<keyof typeof bucketMaps>();
  const prunedIds = new Set<string>();
  const failedBuckets = new Map<keyof typeof bucketMaps, string>();

  const emitCombined = () => {
    if (readyBuckets.size === 0) return;
    const now = Date.now();
    const merged = new Map<string, StatusUpdate>();

    const allBuckets: Array<[keyof typeof bucketMaps, Map<string, StatusUpdate>]> = [
      ['visibleTo', bucketMaps.visibleTo],
      ['everyoneMode', bucketMaps.everyoneMode],
      ['own', bucketMaps.own],
    ];

    for (const [key, map] of allBuckets) {
      for (const [id, st] of map.entries()) {
        if (typeof st.expiresAtMs === 'number' && st.expiresAtMs > now) {
          merged.set(id, st);
        } else if (key === 'own' && st.uid === myUid && !prunedIds.has(id)) {
          prunedIds.add(id);
          void purgeStatus(id, st.mediaUrl);
        }
      }
    }

    const fresh = Array.from(merged.values()).sort((a, b) => b.expiresAtMs - a.expiresAtMs);
    cb(fresh);
  };

  const attachBucket = (
    key: keyof typeof bucketMaps,
    qRef: ReturnType<typeof query>
  ): (() => void) => {
    let unsub: (() => void) | null = null;
    unsub = onSnapshot(
      qRef,
      (snap) => {
        failedBuckets.delete(key);
        if (failedBuckets.size === 0 && onError) {
          onError('');
        }
        const map = bucketMaps[key];
        map.clear();
        snap.docs.forEach((d) => {
          map.set(d.id, { id: d.id, ...(d.data() as Omit<StatusUpdate, 'id'>) });
        });
        readyBuckets.add(key);
        emitCombined();
      },
      (err) => {
        if (isConnectivityOrOfflineError(err)) {
          handleSnapshotError(err, OperationType.LIST, 'statuses');
          return;
        }
        const code = (err as { code?: string })?.code || '';
        const detail = err instanceof Error ? err.message : String(err || 'Permission denied');
        console.warn(`Status listener [${key}] error:`, err);
        failedBuckets.set(key, `${code || key}: ${detail}`);
        if (onError) {
          onError(
            code === 'permission-denied'
              ? 'Status sync blocked by Firestore security rules. Please deploy the latest rules.'
              : `Status sync error (${key}): ${detail}`
          );
        }
      }
    );
    return () => unsub?.();
  };

  const unsubs = [
    attachBucket('own', query(collection(db, 'statuses'), where('uid', '==', myUid), limit(50))),
    attachBucket(
      'visibleTo',
      query(collection(db, 'statuses'), where('visibleTo', 'array-contains', myUid), limit(100))
    ),
    attachBucket(
      'everyoneMode',
      query(collection(db, 'statuses'), where('privacyMode', '==', 'everyone'), limit(100))
    ),
  ];

  return () => {
    unsubs.forEach((u) => u());
  };
}

export async function recordStatusView(
  statusId: string,
  viewerProfile: UserProfile
): Promise<void> {
  const path = `statuses/${statusId}/viewers/${viewerProfile.uid}`;
  try {
    await setDoc(doc(db, 'statuses', statusId, 'viewers', viewerProfile.uid), {
      viewerUid: viewerProfile.uid,
      viewerName: viewerProfile.fullName,
      viewedAt: serverTimestamp(),
    });
  } catch {
    // Ignore duplicate view error
  }
}

export async function hasViewedStatus(statusId: string, viewerUid: string): Promise<boolean> {
  try {
    const snap = await getDoc(doc(db, 'statuses', statusId, 'viewers', viewerUid));
    return snap.exists();
  } catch {
    return false;
  }
}

export async function getStatusViewers(statusId: string): Promise<StatusViewer[]> {
  const path = `statuses/${statusId}/viewers`;
  try {
    const snap = await getDocs(query(collection(db, 'statuses', statusId, 'viewers'), limit(100)));
    return snap.docs.map((d) => d.data() as StatusViewer);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/**
 * Remove a status completely: its view records, the status document, then its Cloudinary media.
 * The media is only touched after the document is gone, so a failed delete never strands a
 * visible status without its media. Throws if the document itself cannot be deleted.
 */
async function purgeStatus(statusId: string, knownMediaUrl?: string, strict = false): Promise<void> {
  const path = `statuses/${statusId}`;
  let mediaUrl = knownMediaUrl || '';
  if (!mediaUrl) {
    try {
      const snap = await getDoc(doc(db, 'statuses', statusId));
      mediaUrl = snap.exists() ? String((snap.data() as { mediaUrl?: string }).mediaUrl || '') : '';
    } catch {
      // proceed with deletion even if the pre-read fails
    }
  }
  try {
    const viewers = await getDocs(query(collection(db, 'statuses', statusId, 'viewers'), limit(500)));
    await Promise.all(viewers.docs.map((v) => deleteDoc(v.ref).catch(() => {})));
  } catch {
    // view records are best-effort; orphaned ones become unreadable once the status is gone
  }
  try {
    await deleteDoc(doc(db, 'statuses', statusId));
  } catch (err) {
    if (strict) handleFirestoreError(err, OperationType.DELETE, path);
    return;
  }
  // Server enforces that the caller owns the status media; the hourly sweeper is the backstop.
  await deleteUploadedMediaFile(mediaUrl, 'status');
}

export async function deleteStatusUpdate(statusId: string): Promise<void> {
  await purgeStatus(statusId, undefined, true);
}

export async function createCallRecord(params: {
  callId: string;
  caller: UserProfile;
  callee: UserProfile;
  type: 'voice' | 'video';
}): Promise<void> {
  const { callId, caller, callee, type } = params;
  try {
    await setDoc(doc(db, 'calls', callId), {
      callId,
      callerId: caller.uid,
      callerName: caller.fullName,
      callerPhoto: caller.photoUrl || '',
      calleeId: callee.uid,
      calleeName: callee.fullName,
      calleePhoto: callee.photoUrl || '',
      participantIds: [caller.uid, callee.uid],
      type,
      status: 'ringing',
      durationSec: 0,
      startedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `calls/${callId}`);
  }
}

export async function updateCallRecordStatus(
  callId: string,
  status: CallRecord['status'],
  durationSec = 0
): Promise<void> {
  try {
    await updateDoc(doc(db, 'calls', callId), {
      status,
      durationSec,
      updatedAt: serverTimestamp(),
    });
  } catch {
    // Ignore if already in terminal state
  }
}

export function subscribeCallHistory(
  myUid: string,
  cb: (calls: CallRecord[]) => void
): () => void {
  const q = query(
    collection(db, 'calls'),
    where('participantIds', 'array-contains', myUid),
    limit(60)
  );
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => d.data() as CallRecord);
      list.sort((a, b) => {
        const ta =
          typeof (a.startedAt as { toMillis?: () => number })?.toMillis === 'function'
            ? (a.startedAt as { toMillis: () => number }).toMillis()
            : 0;
        const tb =
          typeof (b.startedAt as { toMillis?: () => number })?.toMillis === 'function'
            ? (b.startedAt as { toMillis: () => number }).toMillis()
            : 0;
        return tb - ta;
      });
      cb(list);
    },
    (err) => handleSnapshotError(err, OperationType.LIST, 'calls')
  );
}

export async function submitAbuseReport(params: {
  reporterId: string;
  targetType: 'user' | 'group' | 'message';
  targetId: string;
  reason: string;
  details: string;
}): Promise<void> {
  const reportId = `rep_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  try {
    await setDoc(doc(db, 'reports', reportId), {
      ...params,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `reports/${reportId}`);
  }
}

export async function getConversationDetails(convId: string): Promise<Conversation | null> {
  try {
    const snap = await getDoc(doc(db, 'conversations', convId));
    return snap.exists() ? (snap.data() as Conversation) : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `conversations/${convId}`);
  }
}

export async function updateGroupSettings(
  convId: string,
  updates: Partial<
    Pick<Conversation, 'title' | 'description' | 'photoUrl' | 'onlyAdminsPost' | 'inviteEnabled'>
  >
): Promise<void> {
  try {
    await updateDoc(doc(db, 'conversations', convId), {
      ...updates,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `conversations/${convId}`);
  }
}

export async function addMemberToGroup(
  convId: string,
  myUid: string,
  member: UserProfile,
  convTitle: string,
  convPhoto: string
): Promise<void> {
  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'conversations', convId, 'members', member.uid), {
      uid: member.uid,
      role: 'member',
      addedBy: myUid,
      canSend: true,
      joinedAt: serverTimestamp(),
    });
    batch.set(doc(db, 'users', member.uid, 'inbox', convId), {
      convId,
      type: 'group',
      title: convTitle,
      photoUrl: convPhoto || '',
      lastMessagePreview: 'Added to group',
      lastMessageSenderId: myUid,
      lastMessageAt: serverTimestamp(),
      unreadCount: 1,
      pinned: false,
      archived: false,
      mutedUntil: 0,
      updatedAt: serverTimestamp(),
    });
    batch.update(doc(db, 'conversations', convId), {
      memberCount: increment(1),
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `conversations/${convId}/members`);
  }
}

export async function removeOrLeaveGroup(
  convId: string,
  targetUid: string,
  isSelf: boolean
): Promise<void> {
  try {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'conversations', convId, 'members', targetUid));
    if (isSelf) {
      batch.delete(doc(db, 'users', targetUid, 'inbox', convId));
    }
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `conversations/${convId}/members/${targetUid}`);
  }
}

export async function updateMemberRole(
  convId: string,
  targetUid: string,
  role: 'admin' | 'member'
): Promise<void> {
  try {
    await updateDoc(doc(db, 'conversations', convId, 'members', targetUid), {
      role,
      canSend: true,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `conversations/${convId}/members/${targetUid}`);
  }
}

export async function deleteAccountPermanently(
  profile: UserProfile,
  privateInfo: UserPrivateInfo | null
): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error('No authenticated user.');

  const batch = writeBatch(db);
  batch.delete(doc(db, 'usernames', profile.usernameLower));
  if (privateInfo?.emailLower) {
    const eHash = await sha256Hex(privateInfo.emailLower);
    batch.delete(doc(db, 'emailRegistry', eHash));
  }
  if (privateInfo?.phoneNumber) {
    const pHash = await sha256Hex(privateInfo.phoneNumber);
    batch.delete(doc(db, 'phoneRegistry', pHash));
  }
  batch.delete(doc(db, 'users', profile.uid, 'private', 'info'));
  batch.delete(doc(db, 'users', profile.uid));

  try {
    await batch.commit();
    await deleteUser(user);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${profile.uid}`);
  }
}

export async function registerOrTouchCurrentDevice(
  uid: string,
  meta: {
    deviceId: string;
    deviceName: string;
    osType: 'Android' | 'iPhone' | 'Web';
    browserName: string;
  },
  maxDevices = 5
): Promise<{ status: 'ok' | 'revoked' | 'limit_reached' | 'error'; error?: string }> {
  const ref = doc(db, 'users', uid, 'linkedDevices', meta.deviceId);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const data = snap.data() as LinkedDeviceRecord;
      if (data.status === 'revoked') {
        return { status: 'revoked' };
      }
      await updateDoc(ref, {
        deviceName: meta.deviceName.slice(0, 80),
        osType: meta.osType,
        browserName: meta.browserName.slice(0, 40),
        status: 'active',
        lastActiveAt: serverTimestamp(),
      });
      return { status: 'ok' };
    }

    const listSnap = await getDocs(query(collection(db, 'users', uid, 'linkedDevices'), limit(20)));
    const activeCount = listSnap.docs.filter((d) => d.data()?.status === 'active').length;
    if (activeCount >= maxDevices) {
      return { status: 'limit_reached' };
    }

    await setDoc(ref, {
      deviceId: meta.deviceId,
      deviceName: meta.deviceName.slice(0, 80),
      osType: meta.osType,
      browserName: meta.browserName.slice(0, 40),
      status: 'active',
      isPrimary: activeCount === 0,
      linkedAt: serverTimestamp(),
      lastActiveAt: serverTimestamp(),
    });
    return { status: 'ok' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn('[WAQAS DEVICES] Failed to register/touch current device in Firestore:', message);
    return { status: 'error', error: message };
  }
}

export async function registerApprovedLinkedDevice(
  uid: string,
  meta: {
    deviceId: string;
    deviceName: string;
    osType: 'Android' | 'iPhone' | 'Web';
    browserName: string;
  },
  maxDevices = 5
): Promise<void> {
  const listSnap = await getDocs(query(collection(db, 'users', uid, 'linkedDevices'), limit(20)));
  const existingDoc = listSnap.docs.find((d) => d.id === meta.deviceId);
  const otherActiveCount = listSnap.docs.filter(
    (d) => d.id !== meta.deviceId && d.data()?.status === 'active'
  ).length;
  if (otherActiveCount >= maxDevices) {
    throw new Error(`Device limit reached (${maxDevices} linked devices max). Remove an existing device first.`);
  }

  if (existingDoc) {
    await updateDoc(doc(db, 'users', uid, 'linkedDevices', meta.deviceId), {
      deviceName: meta.deviceName.slice(0, 80),
      osType: meta.osType,
      browserName: meta.browserName.slice(0, 40),
      status: 'active',
      lastActiveAt: serverTimestamp(),
    });
    return;
  }

  await setDoc(doc(db, 'users', uid, 'linkedDevices', meta.deviceId), {
    deviceId: meta.deviceId,
    deviceName: meta.deviceName.slice(0, 80),
    osType: meta.osType,
    browserName: meta.browserName.slice(0, 40),
    status: 'active',
    isPrimary: false,
    linkedAt: serverTimestamp(),
    lastActiveAt: serverTimestamp(),
  });
}

export function subscribeLinkedDevices(
  uid: string,
  cb: (devices: LinkedDeviceRecord[], meta?: { fromCache: boolean }) => void
): () => void {
  const path = `users/${uid}/linkedDevices`;
  const q = query(collection(db, 'users', uid, 'linkedDevices'), limit(20));
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) => d.data() as LinkedDeviceRecord);
      list.sort((a, b) => {
        const ta =
          typeof (a.lastActiveAt as { toMillis?: () => number })?.toMillis === 'function'
            ? (a.lastActiveAt as { toMillis: () => number }).toMillis()
            : 0;
        const tb =
          typeof (b.lastActiveAt as { toMillis?: () => number })?.toMillis === 'function'
            ? (b.lastActiveAt as { toMillis: () => number }).toMillis()
            : 0;
        return tb - ta;
      });
      cb(list, { fromCache: snap.metadata.fromCache });
    },
    (err) => handleSnapshotError(err, OperationType.LIST, path)
  );
}

export async function revokeLinkedDeviceRecord(uid: string, deviceId: string): Promise<void> {
  const path = `users/${uid}/linkedDevices/${deviceId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'linkedDevices', deviceId), {
      status: 'revoked',
      lastActiveAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function revokeAllOtherLinkedDevices(
  uid: string,
  keepDeviceId: string
): Promise<string[]> {
  const listPath = `users/${uid}/linkedDevices`;
  try {
    const snap = await getDocs(query(collection(db, 'users', uid, 'linkedDevices'), limit(20)));
    const targets = snap.docs.filter(
      (d) => d.id !== keepDeviceId && d.data()?.status === 'active'
    );
    await Promise.all(
      targets.map((d) =>
        updateDoc(doc(db, 'users', uid, 'linkedDevices', d.id), {
          status: 'revoked',
          lastActiveAt: serverTimestamp(),
        })
      )
    );
    return targets.map((d) => d.id);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, listPath);
    return [];
  }
}

export async function removeLinkedDeviceRecord(uid: string, deviceId: string): Promise<void> {
  const path = `users/${uid}/linkedDevices/${deviceId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'linkedDevices', deviceId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}
