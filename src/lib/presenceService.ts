import {
  onDisconnect,
  onValue,
  ref,
  remove,
  serverTimestamp as rtdbServerTimestamp,
  set,
  update,
} from 'firebase/database';
import {
  PresenceConnectionState,
  UserPresenceSnapshot,
} from '../types/chat';
import { hasRtdbConfigured, rtdb } from './firebase';
import { wsClient } from './wsClient';

type PresenceSubscriber = () => void;

function getSessionId(uid: string): string {
  const key = `waqas_rtdb_session_${uid}`;
  try {
    const existing = window.sessionStorage.getItem(key);
    if (existing && /^[a-zA-Z0-9_-]{4,64}$/.test(existing)) return existing;
    const created = `s_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    window.sessionStorage.setItem(key, created);
    return created;
  } catch {
    return `s_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

class UnifiedPresenceService {
  private activeUid: string | null = null;
  private rtdbSessionId = '';
  private rtdbPresenceMap = new Map<string, UserPresenceSnapshot>();
  private rtdbConnected = false;
  private rtdbUnsubs: Array<() => void> = [];
  private wsPresenceUnsub: (() => void) | null = null;
  private subscribers = new Set<PresenceSubscriber>();
  private visibilityCleanup: (() => void) | null = null;

  private notifySubscribers(): void {
    this.subscribers.forEach((cb) => {
      try {
        cb();
      } catch {
        // ignore subscriber errors
      }
    });
  }

  public start(uid: string): void {
    if (this.activeUid === uid) {
      wsClient.connect(uid);
      return;
    }
    this.stop(false);
    this.activeUid = uid;

    // 1. Start authenticated WebSocket multi-device presence
    wsClient.connect(uid);
    this.wsPresenceUnsub = wsClient.subscribePresence(() => {
      this.notifySubscribers();
    });

    // 2. If Firebase Realtime Database is configured, bind RTDB .info/connected + onDisconnect()
    if (rtdb) {
      this.startRtdbPresence(uid);
    }
  }

  private startRtdbPresence(uid: string): void {
    if (!rtdb) return;
    this.rtdbSessionId = getSessionId(uid);
    const connectedRef = ref(rtdb, '.info/connected');
    const sessionRef = ref(rtdb, `presence/${uid}/sessions/${this.rtdbSessionId}`);
    const metaRef = ref(rtdb, `presence/${uid}/meta`);
    const allPresenceRef = ref(rtdb, 'presence');

    const getActivity = (): 'active' | 'online' =>
      typeof document !== 'undefined' && document.visibilityState === 'visible'
        ? 'active'
        : 'online';

    const unsubConn = onValue(connectedRef, async (snap) => {
      this.rtdbConnected = Boolean(snap.val());
      if (!this.rtdbConnected) {
        this.notifySubscribers();
        return;
      }
      try {
        await onDisconnect(sessionRef).remove();
        await onDisconnect(metaRef).update({ lastSeen: rtdbServerTimestamp() });
        await set(sessionRef, {
          activity: getActivity(),
          connectedAt: rtdbServerTimestamp(),
          lastActiveAt: rtdbServerTimestamp(),
        });
        await update(metaRef, { lastSeen: rtdbServerTimestamp() });
      } catch (err) {
        console.warn('RTDB presence write skipped:', err);
      }
      this.notifySubscribers();
    });

    const unsubAll = onValue(
      allPresenceRef,
      (snap) => {
        const nextMap = new Map<string, UserPresenceSnapshot>();
        const val = snap.val() as Record<
          string,
          {
            sessions?: Record<string, { activity?: string; lastActiveAt?: number }>;
            meta?: { lastSeen?: number };
          }
        > | null;

        if (val && typeof val === 'object') {
          const now = Date.now();
          for (const [targetUid, record] of Object.entries(val)) {
            const sessions = record?.sessions ? Object.values(record.sessions) : [];
            const sessionCount = sessions.length;
            const online = sessionCount > 0;
            const hasActive = sessions.some((s) => s?.activity === 'active');
            const lastSeenMs =
              typeof record?.meta?.lastSeen === 'number' ? record.meta.lastSeen : null;
            nextMap.set(targetUid, {
              uid: targetUid,
              online,
              activity: online ? (hasActive ? 'active' : 'online') : 'offline',
              lastSeenMs,
              sessionCount,
              source: 'rtdb',
              updatedAtMs: now,
            });
          }
        }
        this.rtdbPresenceMap = nextMap;
        this.notifySubscribers();
      },
      (err) => {
        console.warn('RTDB presence subscription skipped:', err);
      }
    );

    const onVisibility = () => {
      if (!this.rtdbConnected || !this.activeUid) return;
      update(sessionRef, {
        activity: getActivity(),
        lastActiveAt: rtdbServerTimestamp(),
      }).catch(() => {});
    };

    document.addEventListener('visibilitychange', onVisibility);
    this.visibilityCleanup = () => document.removeEventListener('visibilitychange', onVisibility);
    this.rtdbUnsubs.push(unsubConn, unsubAll);
  }

  public async stop(explicitLogout = true): Promise<void> {
    const prevUid = this.activeUid;
    const prevSessionId = this.rtdbSessionId;
    this.activeUid = null;

    if (this.visibilityCleanup) {
      this.visibilityCleanup();
      this.visibilityCleanup = null;
    }

    this.rtdbUnsubs.forEach((unsub) => {
      try {
        unsub();
      } catch {
        // ignore
      }
    });
    this.rtdbUnsubs = [];

    if (rtdb && prevUid && prevSessionId) {
      try {
        await remove(ref(rtdb, `presence/${prevUid}/sessions/${prevSessionId}`));
        await update(ref(rtdb, `presence/${prevUid}/meta`), {
          lastSeen: rtdbServerTimestamp(),
        });
      } catch {
        // ignore cleanup error if already offline
      }
    }

    if (this.wsPresenceUnsub) {
      this.wsPresenceUnsub();
      this.wsPresenceUnsub = null;
    }

    wsClient.disconnect(explicitLogout);
    this.rtdbPresenceMap.clear();
    this.rtdbConnected = false;
    this.notifySubscribers();
  }

  public refresh(): boolean {
    return wsClient.refreshPresence();
  }

  public notifyAuthReady(): void {
    wsClient.notifyAuthReady();
  }

  public subscribe(cb: PresenceSubscriber): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  public getConnectionState(): PresenceConnectionState {
    if (hasRtdbConfigured && this.rtdbConnected) {
      return 'connected';
    }
    return wsClient.getConnectionState();
  }

  public getConnectionError(): string {
    if (hasRtdbConfigured && this.rtdbConnected) {
      return '';
    }
    return wsClient.getConnectionError();
  }

  public getServerNowMs(): number {
    return wsClient.getServerNowMs();
  }

  public isRtdbEnabled(): boolean {
    return hasRtdbConfigured;
  }

  public getUserPresence(uid: string): UserPresenceSnapshot | null {
    const rtdbEntry = hasRtdbConfigured ? this.rtdbPresenceMap.get(uid) ?? null : null;
    const wsEntry = wsClient.getUserPresence(uid);

    if (rtdbEntry && wsEntry) {
      // Combine multi-device RTDB and WebSocket presence cleanly:
      // online if either active real-time connection reports active sessions; take freshest lastSeenMs.
      const online = rtdbEntry.online || wsEntry.online;
      const activity =
        online && (rtdbEntry.activity === 'active' || wsEntry.activity === 'active')
          ? 'active'
          : online
            ? 'online'
            : 'offline';
      const lastSeenMs =
        rtdbEntry.lastSeenMs && wsEntry.lastSeenMs
          ? Math.max(rtdbEntry.lastSeenMs, wsEntry.lastSeenMs)
          : rtdbEntry.lastSeenMs ?? wsEntry.lastSeenMs;
      return {
        uid,
        online,
        activity,
        lastSeenMs,
        sessionCount: Math.max(rtdbEntry.sessionCount, wsEntry.sessionCount),
        source: rtdbEntry.online ? 'rtdb' : 'ws',
        updatedAtMs: Math.max(rtdbEntry.updatedAtMs, wsEntry.updatedAtMs),
      };
    }

    return rtdbEntry ?? wsEntry ?? null;
  }
}

export const presenceService = new UnifiedPresenceService();
