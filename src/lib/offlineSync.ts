import { doc, getDoc } from 'firebase/firestore';
import { UserProfile } from '../types/chat';
import {
  markInboxRead,
  sendChatMessage,
  updateInboxFlags,
} from './chatService';
import {
  auth,
  db,
  formatAppError,
  isConnectivityOrOfflineError,
  recoverFirestoreNetwork,
  withTimeout,
} from './firebase';
import {
  listPendingOutboxOperations,
  removeOutboxOperation,
  setSyncStatusPatch,
  subscribeOutboxChanges,
  updateOutboxOperationError,
} from './offlineStore';

let activeUid: string | null = null;
let activeProfile: UserProfile | null = null;
let syncInFlight = false;
let retryTimer: number | null = null;
let onlineListenerBound = false;
let outboxUnsub: (() => void) | null = null;

async function refreshPendingCount(uid: string): Promise<number> {
  const pending = await listPendingOutboxOperations(uid);
  setSyncStatusPatch({ pendingCount: pending.length });
  return pending.length;
}

export async function flushOfflineOutbox(manualTrigger = false): Promise<void> {
  if (!activeUid || !activeProfile) return;
  const uid = activeUid;
  const profile = activeProfile;

  const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  if (!isOnline) {
    await refreshPendingCount(uid);
    setSyncStatusPatch({
      mode: 'offline',
      isOnline: false,
    });
    return;
  }

  if (syncInFlight) return;
  syncInFlight = true;

  try {
    const ops = await listPendingOutboxOperations(uid);
    setSyncStatusPatch({
      pendingCount: ops.length,
      isOnline: true,
      ...(ops.length > 0 || manualTrigger ? { mode: 'syncing', lastError: '' } : {}),
    });

    if (ops.length === 0) {
      if (manualTrigger) {
        setSyncStatusPatch({
          mode: 'online-synced',
          lastSyncedAtMs: Date.now(),
          lastError: '',
        });
      }
      return;
    }

    if (!auth.currentUser || auth.currentUser.uid !== uid) {
      setSyncStatusPatch({
        mode: 'sync-error',
        lastError: 'Waiting for authentication session to sync queued changes.',
      });
      return;
    }

    for (const op of ops) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setSyncStatusPatch({ mode: 'offline', isOnline: false });
        return;
      }

      try {
        if (op.kind === 'send_message') {
          // Deduplication check: if this operation was previously attempted, verify whether
          // the deterministic message document already landed on Firestore before re-sending.
          let alreadyOnServer = false;
          if (op.attempts > 0) {
            try {
              const existingSnap = await withTimeout(
                getDoc(doc(db, 'conversations', op.payload.convId, 'messages', op.payload.messageId)),
                5000,
                'Deduplication check timed out.'
              );
              if (existingSnap.exists() && !existingSnap.metadata.hasPendingWrites) {
                alreadyOnServer = true;
              }
            } catch {
              // Proceed to idempotent send if verification check fails
            }
          }

          if (!alreadyOnServer) {
            await withTimeout(
              sendChatMessage({
                messageId: op.payload.messageId,
                convId: op.payload.convId,
                convType: op.payload.convType,
                convTitle: op.payload.convTitle,
                convPhoto: op.payload.convPhoto,
                senderProfile: profile,
                memberUids: op.payload.memberUids,
                type: op.payload.type,
                text: op.payload.text,
                ciphertext: op.payload.ciphertext,
                iv: op.payload.iv,
                senderPublicKeyJwk: op.payload.senderPublicKeyJwk,
                isEncrypted: op.payload.isEncrypted,
                replyToId: op.payload.replyToId,
                replyPreview: op.payload.replyPreview,
              }),
              8000,
              'Sending queued message timed out.'
            );
          }
        } else if (op.kind === 'mark_read') {
          await withTimeout(
            markInboxRead(uid, op.payload.convId),
            6000,
            'Read receipt sync timed out.'
          );
        } else if (op.kind === 'inbox_flag') {
          await withTimeout(
            updateInboxFlags(uid, op.payload.convId, op.payload.flags),
            6000,
            'Chat settings sync timed out.'
          );
        }

        await removeOutboxOperation(op.opId);
      } catch (err) {
        const errMsg = formatAppError(err, 'firestore');
        if (isConnectivityOrOfflineError(err)) {
          await updateOutboxOperationError(op.opId, errMsg);
          const stillOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
          setSyncStatusPatch({
            mode: stillOnline ? 'sync-error' : 'offline',
            isOnline: stillOnline,
            lastError: stillOnline
              ? 'Server unreachable — queued messages will sync automatically when connected.'
              : '',
          });
          return;
        }

        // Permanent/validation error (e.g. blocked or permissions denied) — stop retrying endlessly
        await removeOutboxOperation(op.opId);
        setSyncStatusPatch({
          mode: 'sync-error',
          lastError: errMsg,
        });
      }
    }

    const remaining = await refreshPendingCount(uid);
    if (remaining === 0) {
      setSyncStatusPatch({
        mode: 'online-synced',
        isOnline: true,
        lastSyncedAtMs: Date.now(),
        lastError: '',
      });
    }
  } finally {
    syncInFlight = false;
  }
}

export function startOfflineSyncEngine(uid: string, profile: UserProfile): void {
  activeUid = uid;
  activeProfile = profile;

  const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
  setSyncStatusPatch({
    isOnline,
    mode: isOnline ? 'syncing' : 'offline',
  });

  refreshPendingCount(uid).catch(() => {});

  if (outboxUnsub) {
    outboxUnsub();
  }
  outboxUnsub = subscribeOutboxChanges(() => {
    if (activeUid) {
      refreshPendingCount(activeUid).catch(() => {});
    }
  });

  if (!onlineListenerBound && typeof window !== 'undefined') {
    onlineListenerBound = true;
    window.addEventListener('online', () => {
      setSyncStatusPatch({ isOnline: true, mode: 'syncing', lastError: '' });
      recoverFirestoreNetwork('outbox-online')
        .catch(() => {})
        .finally(() => {
          flushOfflineOutbox(true).catch(() => {});
        });
    });
    window.addEventListener('offline', () => {
      setSyncStatusPatch({ isOnline: false, mode: 'offline' });
    });
  }

  if (retryTimer) {
    window.clearInterval(retryTimer);
  }
  retryTimer = window.setInterval(() => {
    if (activeUid && (typeof navigator === 'undefined' || navigator.onLine)) {
      listPendingOutboxOperations(activeUid)
        .then((ops) => {
          if (ops.length > 0) {
            flushOfflineOutbox(false).catch(() => {});
          }
        })
        .catch(() => {});
    }
  }, 20_000);

  if (isOnline) {
    flushOfflineOutbox(false).catch(() => {});
  }
}

export function updateSyncEngineProfile(profile: UserProfile): void {
  if (activeUid === profile.uid) {
    activeProfile = profile;
  }
}

export function stopOfflineSyncEngine(): void {
  activeUid = null;
  activeProfile = null;
  if (outboxUnsub) {
    outboxUnsub();
    outboxUnsub = null;
  }
  if (retryTimer) {
    window.clearInterval(retryTimer);
    retryTimer = null;
  }
  setSyncStatusPatch({
    pendingCount: 0,
    lastError: '',
  });
}
