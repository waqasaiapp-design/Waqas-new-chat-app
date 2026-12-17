import {
  NearbyGroup,
  NearbyHistoryEntry,
  NearbyMessage,
  NearbyPeer,
  NearbySettings,
} from '../types/nearby';

// Completely independent local IndexedDB database for WAQAS NEARBY CHAT.
// Never uses Firebase Firestore or any online server.

const DB_NAME = 'waqas-nearby-offline-db';
const DB_VERSION = 1;
const STORE_PEERS = 'peers';
const STORE_MESSAGES = 'messages';
const STORE_GROUPS = 'groups';
const STORE_HISTORY = 'history';
const STORE_SETTINGS = 'settings';

let dbPromise: Promise<IDBDatabase> | null = null;

function openNearbyDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PEERS)) {
        db.createObjectStore(STORE_PEERS, { keyPath: 'peerId' });
      }
      if (!db.objectStoreNames.contains(STORE_MESSAGES)) {
        const msgStore = db.createObjectStore(STORE_MESSAGES, { keyPath: 'id' });
        msgStore.createIndex('conversationId', 'conversationId', { unique: false });
        msgStore.createIndex('timestamp', 'timestamp', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_GROUPS)) {
        db.createObjectStore(STORE_GROUPS, { keyPath: 'groupId' });
      }
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        const histStore = db.createObjectStore(STORE_HISTORY, { keyPath: 'id' });
        histStore.createIndex('timestamp', 'timestamp', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export function defaultNearbySettings(fallbackDeviceName: string): NearbySettings {
  return {
    discoveryEnabled: true,
    invisibleMode: false,
    requireApproval: true,
    shareProfilePhoto: false,
    autoSelectFastestTransport: true,
    deviceAlias: fallbackDeviceName,
    blockedPeerIds: [],
  };
}

export async function loadNearbySettings(
  uid: string,
  fallbackDeviceName: string
): Promise<NearbySettings> {
  const db = await openNearbyDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_SETTINGS, 'readonly');
    const req = tx.objectStore(STORE_SETTINGS).get(`settings:${uid}`);
    req.onsuccess = () => {
      const saved = req.result as Partial<NearbySettings> | undefined;
      resolve({
        ...defaultNearbySettings(fallbackDeviceName),
        ...(saved || {}),
        requireApproval: true,
      });
    };
    req.onerror = () => resolve(defaultNearbySettings(fallbackDeviceName));
  });
}

export async function saveNearbySettings(uid: string, settings: NearbySettings): Promise<void> {
  const db = await openNearbyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readwrite');
    const req = tx.objectStore(STORE_SETTINGS).put(settings, `settings:${uid}`);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function saveNearbyPeer(peer: NearbyPeer): Promise<void> {
  const db = await openNearbyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PEERS, 'readwrite');
    const req = tx.objectStore(STORE_PEERS).put(peer);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function listNearbyPeers(): Promise<NearbyPeer[]> {
  const db = await openNearbyDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_PEERS, 'readonly');
    const req = tx.objectStore(STORE_PEERS).getAll();
    req.onsuccess = () => {
      const list = (req.result as NearbyPeer[]) || [];
      resolve(list.sort((a, b) => b.lastSeenAt - a.lastSeenAt));
    };
    req.onerror = () => resolve([]);
  });
}

export async function deleteNearbyPeer(peerId: string): Promise<void> {
  const db = await openNearbyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PEERS, 'readwrite');
    const req = tx.objectStore(STORE_PEERS).delete(peerId);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function saveNearbyMessage(message: NearbyMessage): Promise<void> {
  const db = await openNearbyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MESSAGES, 'readwrite');
    const req = tx.objectStore(STORE_MESSAGES).put(message);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function updateNearbyMessageStatus(
  messageId: string,
  deliveryStatus: NearbyMessage['deliveryStatus'],
  errorReason?: string
): Promise<void> {
  const db = await openNearbyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MESSAGES, 'readwrite');
    const store = tx.objectStore(STORE_MESSAGES);
    const getReq = store.get(messageId);
    getReq.onsuccess = () => {
      const existing = getReq.result as NearbyMessage | undefined;
      if (!existing) {
        resolve();
        return;
      }
      const putReq = store.put({
        ...existing,
        deliveryStatus,
        errorReason: deliveryStatus === 'failed' ? errorReason : undefined,
      });
      putReq.onsuccess = () => resolve();
      putReq.onerror = () => reject(putReq.error);
    };
    getReq.onerror = () => reject(getReq.error);
  });
}

export async function getNearbyMessageById(messageId: string): Promise<NearbyMessage | null> {
  const db = await openNearbyDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_MESSAGES, 'readonly');
    const req = tx.objectStore(STORE_MESSAGES).get(messageId);
    req.onsuccess = () => resolve((req.result as NearbyMessage) || null);
    req.onerror = () => resolve(null);
  });
}

export async function listNearbyMessages(conversationId?: string): Promise<NearbyMessage[]> {
  const db = await openNearbyDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_MESSAGES, 'readonly');
    const store = tx.objectStore(STORE_MESSAGES);
    const req = conversationId
      ? store.index('conversationId').getAll(conversationId)
      : store.getAll();
    req.onsuccess = () => {
      const list = (req.result as NearbyMessage[]) || [];
      resolve(list.sort((a, b) => a.timestamp - b.timestamp));
    };
    req.onerror = () => resolve([]);
  });
}

export async function listNearbyMediaMessages(): Promise<NearbyMessage[]> {
  const all = await listNearbyMessages();
  return all
    .filter((m) => m.type !== 'text' && Boolean(m.mediaDataUrl))
    .sort((a, b) => b.timestamp - a.timestamp);
}

export async function deleteNearbyConversationMessages(conversationId: string): Promise<void> {
  const msgs = await listNearbyMessages(conversationId);
  if (msgs.length === 0) return;
  const db = await openNearbyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_MESSAGES, 'readwrite');
    const store = tx.objectStore(STORE_MESSAGES);
    msgs.forEach((m) => store.delete(m.id));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveNearbyGroup(group: NearbyGroup): Promise<void> {
  const db = await openNearbyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_GROUPS, 'readwrite');
    const req = tx.objectStore(STORE_GROUPS).put(group);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function listNearbyGroups(): Promise<NearbyGroup[]> {
  const db = await openNearbyDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_GROUPS, 'readonly');
    const req = tx.objectStore(STORE_GROUPS).getAll();
    req.onsuccess = () => {
      const list = (req.result as NearbyGroup[]) || [];
      resolve(list.sort((a, b) => b.lastMessageAt - a.lastMessageAt));
    };
    req.onerror = () => resolve([]);
  });
}

export async function appendNearbyHistory(entry: NearbyHistoryEntry): Promise<void> {
  const db = await openNearbyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite');
    const req = tx.objectStore(STORE_HISTORY).put(entry);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function listNearbyHistory(limit = 100): Promise<NearbyHistoryEntry[]> {
  const db = await openNearbyDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_HISTORY, 'readonly');
    const req = tx.objectStore(STORE_HISTORY).getAll();
    req.onsuccess = () => {
      const list = ((req.result as NearbyHistoryEntry[]) || []).sort(
        (a, b) => b.timestamp - a.timestamp
      );
      resolve(list.slice(0, limit));
    };
    req.onerror = () => resolve([]);
  });
}

export async function clearNearbyHistory(): Promise<void> {
  const db = await openNearbyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_HISTORY, 'readwrite');
    const req = tx.objectStore(STORE_HISTORY).clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}
