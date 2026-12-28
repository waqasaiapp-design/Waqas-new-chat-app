import {
  CallRecord,
  ChatMessage,
  ContactRecord,
  InboxEntry,
  MessageType,
  StatusUpdate,
  UserPrivateInfo,
  UserProfile,
} from '../types/chat';

// Genuine local IndexedDB cache & idempotent offline operation outbox for WAQAS CHAT.
// Completely independent of Firebase network availability so the app starts & renders immediately.

const DB_NAME = 'waqas-app-offline-db';
const DB_VERSION = 1;

const STORE_ACCOUNTS = 'accounts';
const STORE_INBOX = 'inbox';
const STORE_CONTACTS = 'contacts';
const STORE_MESSAGES = 'messages';
const STORE_PEERS = 'peer_profiles';
const STORE_STATUSES = 'statuses';
const STORE_CALLS = 'calls';
const STORE_OUTBOX = 'outbox';

const LAST_UID_KEY = 'waqas_last_signed_in_uid';
const LAST_VERIFIED_KEY = 'waqas_last_verified_uid';

export interface CachedAccountSnapshot {
  uid: string;
  profile: UserProfile | null;
  privateInfo: UserPrivateInfo | null;
  isVerified: boolean;
  updatedAtMs: number;
}

export type OfflineOutboxOperation =
  | {
      opId: string; // deterministic messageId (msg_...) to prevent duplicate messages on sync
      uid: string;
      kind: 'send_message';
      createdAtMs: number;
      attempts: number;
      lastError?: string;
      payload: {
        messageId: string;
        convId: string;
        convType: 'direct' | 'group';
        convTitle: string;
        convPhoto: string;
        memberUids: string[];
        type: MessageType;
        text: string;
        localPreviewText?: string;
        ciphertext?: string;
        iv?: string;
        senderPublicKeyJwk?: string;
        isEncrypted: boolean;
        replyToId?: string;
        replyPreview?: string;
      };
    }
  | {
      opId: string; // e.g. mark_read:${uid}:${convId}
      uid: string;
      kind: 'mark_read';
      createdAtMs: number;
      attempts: number;
      lastError?: string;
      payload: {
        convId: string;
      };
    }
  | {
      opId: string; // e.g. inbox_flag:${uid}:${convId}
      uid: string;
      kind: 'inbox_flag';
      createdAtMs: number;
      attempts: number;
      lastError?: string;
      payload: {
        convId: string;
        flags: Partial<Pick<InboxEntry, 'pinned' | 'archived' | 'locked' | 'mutedUntil'>>;
      };
    };

let dbPromise: Promise<IDBDatabase> | null = null;
const outboxListeners = new Set<() => void>();
const syncListeners = new Set<() => void>();

export type SyncConnectionMode = 'online-synced' | 'syncing' | 'offline' | 'sync-error';

export interface SyncStatusSnapshot {
  mode: SyncConnectionMode;
  isOnline: boolean;
  pendingCount: number;
  lastSyncedAtMs: number | null;
  lastError: string;
}

let currentSyncStatus: SyncStatusSnapshot = {
  mode: typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'syncing',
  isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  pendingCount: 0,
  lastSyncedAtMs: null,
  lastError: '',
};

export function getSyncStatusSnapshot(): SyncStatusSnapshot {
  return currentSyncStatus;
}

export function setSyncStatusPatch(patch: Partial<SyncStatusSnapshot>): void {
  const next: SyncStatusSnapshot = {
    ...currentSyncStatus,
    ...patch,
  };
  if (
    next.mode === currentSyncStatus.mode &&
    next.isOnline === currentSyncStatus.isOnline &&
    next.pendingCount === currentSyncStatus.pendingCount &&
    next.lastSyncedAtMs === currentSyncStatus.lastSyncedAtMs &&
    next.lastError === currentSyncStatus.lastError
  ) {
    return;
  }
  currentSyncStatus = next;
  syncListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore
    }
  });
}

export function subscribeSyncStatus(cb: () => void): () => void {
  syncListeners.add(cb);
  return () => {
    syncListeners.delete(cb);
  };
}

function notifyOutboxListeners(): void {
  outboxListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore
    }
  });
}

export function subscribeOutboxChanges(cb: () => void): () => void {
  outboxListeners.add(cb);
  return () => {
    outboxListeners.delete(cb);
  };
}

function normalizeTimestampLike(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === 'number' || typeof val === 'string' || typeof val === 'boolean') return val;
  if (typeof (val as { toMillis?: () => number }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  if (typeof (val as { toDate?: () => Date }).toDate === 'function') {
    return (val as { toDate: () => Date }).toDate().getTime();
  }
  if (val instanceof Date) return val.getTime();
  if (Array.isArray(val)) return val.map(normalizeTimestampLike);
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if (typeof obj.seconds === 'number') {
      return obj.seconds * 1000 + Math.round((typeof obj.nanoseconds === 'number' ? obj.nanoseconds : 0) / 1e6);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== 'function') {
        out[k] = normalizeTimestampLike(v);
      }
    }
    return out;
  }
  return undefined;
}

function openOfflineDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable'));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      dbPromise = null;
      reject(new Error('IndexedDB open timed out'));
    }, 3000);
    const finishResolve = (db: IDBDatabase) => {
      if (settled) {
        try {
          db.close();
        } catch {
          // ignore
        }
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(db);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      dbPromise = null;
      reject(err);
    };
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_ACCOUNTS)) {
          db.createObjectStore(STORE_ACCOUNTS, { keyPath: 'uid' });
        }
        if (!db.objectStoreNames.contains(STORE_INBOX)) {
          db.createObjectStore(STORE_INBOX, { keyPath: 'uid' });
        }
        if (!db.objectStoreNames.contains(STORE_CONTACTS)) {
          db.createObjectStore(STORE_CONTACTS, { keyPath: 'uid' });
        }
        if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
          db.createObjectStore(STORE_MESSAGES, { keyPath: 'convId' });
        }
        if (!db.objectStoreNames.contains(STORE_PEERS)) {
          db.createObjectStore(STORE_PEERS, { keyPath: 'uid' });
        }
        if (!db.objectStoreNames.contains(STORE_STATUSES)) {
          db.createObjectStore(STORE_STATUSES, { keyPath: 'uid' });
        }
        if (!db.objectStoreNames.contains(STORE_CALLS)) {
          db.createObjectStore(STORE_CALLS, { keyPath: 'uid' });
        }
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          const outboxStore = db.createObjectStore(STORE_OUTBOX, { keyPath: 'opId' });
          outboxStore.createIndex('uid', 'uid', { unique: false });
          outboxStore.createIndex('createdAtMs', 'createdAtMs', { unique: false });
        }
      };
      req.onblocked = () => finishReject(new Error('IndexedDB open blocked by another tab'));
      req.onsuccess = () => finishResolve(req.result);
      req.onerror = () => finishReject(req.error || new Error('IndexedDB open failed'));
    } catch (err) {
      finishReject(err);
    }
  });
  return dbPromise;
}

export function getLastSignedInUidHint(): string | null {
  try {
    return localStorage.getItem(LAST_UID_KEY) || null;
  } catch {
    return null;
  }
}

export function setLastSignedInUidHint(uid: string | null, verified = false): void {
  try {
    if (uid) {
      localStorage.setItem(LAST_UID_KEY, uid);
      if (verified) {
        localStorage.setItem(LAST_VERIFIED_KEY, uid);
      }
    } else {
      localStorage.removeItem(LAST_UID_KEY);
      localStorage.removeItem(LAST_VERIFIED_KEY);
    }
  } catch {
    // ignore
  }
}

export function clearCachedSessionOnSignOut(uid?: string | null): void {
  setLastSignedInUidHint(null);
  if (!uid) return;
  try {
    localStorage.removeItem(`waqas_cached_profile_${uid}`);
    localStorage.removeItem(`waqas_unlocked_at_${uid}`);
    sessionStorage.removeItem(`waqas_tab_unlocked_${uid}`);
  } catch {
    // ignore
  }
  openOfflineDb()
    .then((db) => {
      const tx = db.transaction([STORE_ACCOUNTS, STORE_INBOX, STORE_CONTACTS], 'readwrite');
      tx.objectStore(STORE_ACCOUNTS).delete(uid);
      tx.objectStore(STORE_INBOX).delete(uid);
      tx.objectStore(STORE_CONTACTS).delete(uid);
    })
    .catch(() => {});
}

export async function saveCachedAccount(snapshot: CachedAccountSnapshot): Promise<void> {
  try {
    const db = await openOfflineDb();
    const sanitized = normalizeTimestampLike(snapshot) as CachedAccountSnapshot;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_ACCOUNTS, 'readwrite');
      const req = tx.objectStore(STORE_ACCOUNTS).put(sanitized);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // fallback already handled by localStorage
  }
}

export async function loadCachedAccount(uid: string): Promise<CachedAccountSnapshot | null> {
  try {
    const db = await openOfflineDb();
    return await new Promise<CachedAccountSnapshot | null>((resolve) => {
      const tx = db.transaction(STORE_ACCOUNTS, 'readonly');
      const req = tx.objectStore(STORE_ACCOUNTS).get(uid);
      req.onsuccess = () => resolve((req.result as CachedAccountSnapshot | undefined) || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function saveCachedInbox(uid: string, entries: InboxEntry[]): Promise<void> {
  try {
    const db = await openOfflineDb();
    const sanitized = normalizeTimestampLike(entries) as InboxEntry[];
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_INBOX, 'readwrite');
      const req = tx.objectStore(STORE_INBOX).put({
        uid,
        entries: sanitized.slice(0, 120),
        updatedAtMs: Date.now(),
      });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // ignore cache failure
  }
}

export async function loadCachedInbox(uid: string): Promise<InboxEntry[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise<InboxEntry[]>((resolve) => {
      const tx = db.transaction(STORE_INBOX, 'readonly');
      const req = tx.objectStore(STORE_INBOX).get(uid);
      req.onsuccess = () => {
        const res = req.result as { entries?: InboxEntry[] } | undefined;
        resolve(Array.isArray(res?.entries) ? res.entries : []);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveCachedContacts(uid: string, contacts: ContactRecord[]): Promise<void> {
  try {
    const db = await openOfflineDb();
    const sanitized = normalizeTimestampLike(contacts) as ContactRecord[];
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CONTACTS, 'readwrite');
      const req = tx.objectStore(STORE_CONTACTS).put({
        uid,
        contacts: sanitized.slice(0, 250),
        updatedAtMs: Date.now(),
      });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // ignore
  }
}

export async function loadCachedContacts(uid: string): Promise<ContactRecord[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise<ContactRecord[]>((resolve) => {
      const tx = db.transaction(STORE_CONTACTS, 'readonly');
      const req = tx.objectStore(STORE_CONTACTS).get(uid);
      req.onsuccess = () => {
        const res = req.result as { contacts?: ContactRecord[] } | undefined;
        resolve(Array.isArray(res?.contacts) ? res.contacts : []);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveCachedMessages(convId: string, messages: ChatMessage[]): Promise<void> {
  try {
    const db = await openOfflineDb();
    const trimmed = messages.slice(-120);
    const sanitized = normalizeTimestampLike(trimmed) as ChatMessage[];
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_MESSAGES, 'readwrite');
      const req = tx.objectStore(STORE_MESSAGES).put({
        convId,
        messages: sanitized,
        updatedAtMs: Date.now(),
      });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // ignore
  }
}

export async function loadCachedMessages(convId: string): Promise<ChatMessage[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise<ChatMessage[]>((resolve) => {
      const tx = db.transaction(STORE_MESSAGES, 'readonly');
      const req = tx.objectStore(STORE_MESSAGES).get(convId);
      req.onsuccess = () => {
        const res = req.result as { messages?: ChatMessage[] } | undefined;
        resolve(Array.isArray(res?.messages) ? res.messages : []);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveCachedPeerProfiles(profiles: UserProfile[]): Promise<void> {
  if (profiles.length === 0) return;
  try {
    const db = await openOfflineDb();
    const sanitized = normalizeTimestampLike(profiles) as UserProfile[];
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_PEERS, 'readwrite');
      const store = tx.objectStore(STORE_PEERS);
      sanitized.forEach((p) => {
        if (p?.uid) store.put(p);
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore
  }
}

export async function loadCachedPeerProfiles(): Promise<Record<string, UserProfile>> {
  try {
    const db = await openOfflineDb();
    return await new Promise<Record<string, UserProfile>>((resolve) => {
      const tx = db.transaction(STORE_PEERS, 'readonly');
      const req = tx.objectStore(STORE_PEERS).getAll();
      req.onsuccess = () => {
        const map: Record<string, UserProfile> = {};
        const list = (req.result as UserProfile[]) || [];
        list.forEach((p) => {
          if (p?.uid) map[p.uid] = p;
        });
        resolve(map);
      };
      req.onerror = () => resolve({});
    });
  } catch {
    return {};
  }
}

export async function saveCachedStatuses(uid: string, statuses: StatusUpdate[]): Promise<void> {
  try {
    const db = await openOfflineDb();
    const now = Date.now();
    const activeOnly = statuses.filter((s) => typeof s.expiresAtMs === 'number' && s.expiresAtMs > now);
    const sanitized = normalizeTimestampLike(activeOnly) as StatusUpdate[];
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_STATUSES, 'readwrite');
      const req = tx.objectStore(STORE_STATUSES).put({
        uid,
        statuses: sanitized.slice(0, 120),
        updatedAtMs: now,
      });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // ignore
  }
}

export async function loadCachedStatuses(uid: string): Promise<StatusUpdate[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise<StatusUpdate[]>((resolve) => {
      const tx = db.transaction(STORE_STATUSES, 'readonly');
      const req = tx.objectStore(STORE_STATUSES).get(uid);
      req.onsuccess = () => {
        const res = req.result as { statuses?: StatusUpdate[] } | undefined;
        const now = Date.now();
        resolve(
          Array.isArray(res?.statuses)
            ? res.statuses.filter((s) => typeof s.expiresAtMs === 'number' && s.expiresAtMs > now)
            : []
        );
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveCachedCalls(uid: string, calls: CallRecord[]): Promise<void> {
  try {
    const db = await openOfflineDb();
    const sanitized = normalizeTimestampLike(calls.slice(0, 80)) as CallRecord[];
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_CALLS, 'readwrite');
      const req = tx.objectStore(STORE_CALLS).put({
        uid,
        calls: sanitized,
        updatedAtMs: Date.now(),
      });
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // ignore
  }
}

export async function loadCachedCalls(uid: string): Promise<CallRecord[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise<CallRecord[]>((resolve) => {
      const tx = db.transaction(STORE_CALLS, 'readonly');
      const req = tx.objectStore(STORE_CALLS).get(uid);
      req.onsuccess = () => {
        const res = req.result as { calls?: CallRecord[] } | undefined;
        resolve(Array.isArray(res?.calls) ? res.calls : []);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function enqueueOfflineOperation(op: OfflineOutboxOperation): Promise<void> {
  const db = await openOfflineDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_OUTBOX, 'readwrite');
    const req = tx.objectStore(STORE_OUTBOX).put(op);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
  notifyOutboxListeners();
}

export async function listPendingOutboxOperations(uid: string): Promise<OfflineOutboxOperation[]> {
  try {
    const db = await openOfflineDb();
    return await new Promise<OfflineOutboxOperation[]>((resolve) => {
      const tx = db.transaction(STORE_OUTBOX, 'readonly');
      const req = tx.objectStore(STORE_OUTBOX).index('uid').getAll(uid);
      req.onsuccess = () => {
        const list = ((req.result as OfflineOutboxOperation[]) || []).sort(
          (a, b) => a.createdAtMs - b.createdAtMs
        );
        resolve(list);
      };
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function removeOutboxOperation(opId: string): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      const req = tx.objectStore(STORE_OUTBOX).delete(opId);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    notifyOutboxListeners();
  } catch {
    // ignore
  }
}

export async function updateOutboxOperationError(opId: string, lastError: string): Promise<void> {
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      const store = tx.objectStore(STORE_OUTBOX);
      const getReq = store.get(opId);
      getReq.onsuccess = () => {
        const existing = getReq.result as OfflineOutboxOperation | undefined;
        if (!existing) {
          resolve();
          return;
        }
        const putReq = store.put({
          ...existing,
          attempts: (existing.attempts || 0) + 1,
          lastError,
        });
        putReq.onsuccess = () => resolve();
        putReq.onerror = () => reject(putReq.error);
      };
      getReq.onerror = () => reject(getReq.error);
    });
    notifyOutboxListeners();
  } catch {
    // ignore
  }
}
