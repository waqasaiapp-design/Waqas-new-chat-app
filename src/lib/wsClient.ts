import {
  PresenceConnectionState,
  UserPresenceSnapshot,
} from '../types/chat';
import { getOrCreateLocalDeviceId } from './deviceService';
import { auth } from './firebase';

export type WsEventHandler = (event: Record<string, unknown>) => void;
export type PresenceListener = () => void;

interface CapacitorAppGlobal {
  Capacitor?: {
    getPlatform?: () => string;
    Plugins?: {
      App?: {
        addListener?: (
          eventName: string,
          cb: (state: { isActive: boolean }) => void
        ) => Promise<{ remove: () => void }> | { remove: () => void };
      };
    };
  };
}

function getOrCreateSessionId(uid: string): string {
  const storageKey = `waqas_ws_session_${uid}`;
  try {
    const existing = window.sessionStorage.getItem(storageKey);
    if (existing && /^[a-zA-Z0-9_-]{4,64}$/.test(existing)) {
      return existing;
    }
    const created = `s_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    window.sessionStorage.setItem(storageKey, created);
    return created;
  } catch {
    return `s_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function detectPlatform(): string {
  const cap = (window as unknown as CapacitorAppGlobal).Capacitor;
  if (cap?.getPlatform) {
    const p = cap.getPlatform();
    if (p) return p;
  }
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('android')) return 'android-web';
  if (ua.includes('iphone') || ua.includes('ipad')) return 'ios-web';
  return 'web';
}

class WaqasWsClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<WsEventHandler>();
  private presenceListeners = new Set<PresenceListener>();
  private presenceMap = new Map<string, UserPresenceSnapshot>();
  private connectionState: PresenceConnectionState = 'disconnected';
  private serverClockOffsetMs = 0;

  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private activeUid: string | null = null;
  private sessionId = '';
  private disposed = false;
  private lifecycleBound = false;
  private appIsForeground = true;
  private capacitorHandle: { remove: () => void } | null = null;
  private reconnectAttempts = 0;

  private computeLocalActivity(): 'active' | 'online' {
    const visible =
      typeof document !== 'undefined' ? document.visibilityState === 'visible' : true;
    return visible && this.appIsForeground ? 'active' : 'online';
  }

  private emitPresenceChange(): void {
    this.presenceListeners.forEach((fn) => {
      try {
        fn();
      } catch {
        // ignore listener failure
      }
    });
  }

  private setConnectionState(next: PresenceConnectionState): void {
    if (this.connectionState !== next) {
      this.connectionState = next;
      this.emitPresenceChange();
    }
  }

  private bindLifecycleHandlers(): void {
    if (this.lifecycleBound || typeof window === 'undefined') return;
    this.lifecycleBound = true;

    const handleVisibilityOrFocus = () => {
      if (!this.activeUid || this.disposed) return;
      const activity = this.computeLocalActivity();
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.send({ type: 'presence:activity', activity });
      }
    };

    const handleOnline = () => {
      if (!this.activeUid || this.disposed) return;
      this.reconnectAttempts = 0;
      if (!this.ws || this.ws.readyState >= WebSocket.CLOSING) {
        this.setConnectionState('reconnecting');
        this.openSocket();
      }
    };

    const handleOffline = () => {
      if (!this.activeUid || this.disposed) return;
      this.setConnectionState('connecting');
      if (this.reconnectTimer) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.ws) {
        try {
          this.ws.close(4004, 'Network offline');
        } catch {
          // ignore
        }
        this.ws = null;
      }
    };

    const handleClosing = () => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: 'presence:closing', sessionId: this.sessionId }));
        } catch {
          // ignore
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('blur', handleVisibilityOrFocus);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('pagehide', handleClosing);
    window.addEventListener('beforeunload', handleClosing);

    const capApp = (window as unknown as CapacitorAppGlobal).Capacitor?.Plugins?.App;
    if (capApp?.addListener) {
      try {
        const res = capApp.addListener('appStateChange', ({ isActive }) => {
          this.appIsForeground = Boolean(isActive);
          if (!this.activeUid || this.disposed) return;
          if (isActive) {
            if (!this.ws || this.ws.readyState >= WebSocket.CLOSING) {
              this.setConnectionState('reconnecting');
              this.openSocket();
            } else {
              this.send({ type: 'presence:activity', activity: this.computeLocalActivity() });
            }
          } else {
            this.send({ type: 'presence:activity', activity: 'online' });
          }
        });
        if (res && typeof (res as Promise<{ remove: () => void }>).then === 'function') {
          (res as Promise<{ remove: () => void }>).then((handle) => {
            this.capacitorHandle = handle;
          });
        } else if (res && typeof (res as { remove: () => void }).remove === 'function') {
          this.capacitorHandle = res as { remove: () => void };
        }
      } catch {
        // ignore Capacitor plugin absence
      }
    }
  }

  public connect(uid: string): void {
    this.disposed = false;
    this.bindLifecycleHandlers();

    if (
      this.activeUid === uid &&
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    if (this.activeUid && this.activeUid !== uid) {
      this.disconnect(false);
      this.disposed = false;
    }

    this.activeUid = uid;
    this.sessionId = getOrCreateSessionId(uid);
    this.reconnectAttempts = 0;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.setConnectionState('connecting');
      return;
    }

    this.setConnectionState('connecting');
    this.openSocket();
  }

  public disconnect(explicitLogout = true): void {
    this.disposed = true;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.ws) {
      if (explicitLogout && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: 'presence:logout', sessionId: this.sessionId }));
        } catch {
          // ignore
        }
      }
      try {
        this.ws.close(1000, explicitLogout ? 'User signed out' : 'Client disconnected');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.activeUid = null;
    this.presenceMap.clear();
    this.setConnectionState('disconnected');
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      window.clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = window.setInterval(() => {
      if (this.disposed || !this.activeUid) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        this.setConnectionState('connecting');
        return;
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.send({
          type: 'presence:heartbeat',
          activity: this.computeLocalActivity(),
        });
      }
    }, 15000);
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.activeUid) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.setConnectionState('connecting');
      return;
    }
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
    }
    this.setConnectionState('reconnecting');
    const delay = Math.min(12000, 1500 + this.reconnectAttempts * 1500);
    this.reconnectAttempts += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private applySnapshotPayload(data: Record<string, unknown>): void {
    const now = Date.now();
    if (typeof data.serverNowMs === 'number') {
      this.serverClockOffsetMs = data.serverNowMs - now;
    }

    const nextMap = new Map<string, UserPresenceSnapshot>();

    // Preserve known lastSeen records first
    if (data.recentLastSeen && typeof data.recentLastSeen === 'object') {
      const entries = Object.entries(data.recentLastSeen as Record<string, unknown>);
      for (const [uid, ts] of entries) {
        if (typeof ts === 'number') {
          nextMap.set(uid, {
            uid,
            online: false,
            activity: 'offline',
            lastSeenMs: ts,
            sessionCount: 0,
            source: 'ws',
            updatedAtMs: now,
          });
        }
      }
    }

    if (Array.isArray(data.presenceSnapshot)) {
      for (const item of data.presenceSnapshot as Array<Record<string, unknown>>) {
        if (typeof item?.uid === 'string') {
          nextMap.set(item.uid, {
            uid: item.uid,
            online: Boolean(item.online),
            activity:
              item.activity === 'active'
                ? 'active'
                : item.activity === 'online'
                  ? 'online'
                  : 'offline',
            lastSeenMs: typeof item.lastSeenMs === 'number' ? item.lastSeenMs : null,
            sessionCount: typeof item.sessionCount === 'number' ? item.sessionCount : 1,
            source: 'ws',
            updatedAtMs: typeof item.ts === 'number' ? item.ts : now,
          });
        }
      }
    } else if (Array.isArray(data.onlineUids)) {
      for (const uid of data.onlineUids as string[]) {
        nextMap.set(uid, {
          uid,
          online: true,
          activity: 'online',
          lastSeenMs: null,
          sessionCount: 1,
          source: 'ws',
          updatedAtMs: now,
        });
      }
    }

    this.presenceMap = nextMap;
    this.emitPresenceChange();
  }

  private async openSocket(): Promise<void> {
    if (this.disposed || !this.activeUid || !auth.currentUser) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.setConnectionState('connecting');
      return;
    }
    try {
      const token = await auth.currentUser.getIdToken();
      if (this.disposed || !this.activeUid) return;

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws`;
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        if (this.disposed || this.ws !== socket) {
          socket.close();
          return;
        }
        socket.send(
          JSON.stringify({
            type: 'auth',
            token,
            sessionId: this.sessionId,
            deviceId: getOrCreateLocalDeviceId(),
            activity: this.computeLocalActivity(),
            platform: detectPlatform(),
          })
        );
      };

      socket.onmessage = (msg) => {
        try {
          const data = JSON.parse(msg.data as string) as Record<string, unknown>;
          if (data.type === 'auth:ok') {
            this.reconnectAttempts = 0;
            this.setConnectionState('connected');
            this.applySnapshotPayload(data);
            this.startHeartbeat();
          } else if (data.type === 'presence:list') {
            this.applySnapshotPayload(data);
          } else if (data.type === 'presence:pong' && typeof data.serverNowMs === 'number') {
            this.serverClockOffsetMs = data.serverNowMs - Date.now();
          } else if (data.type === 'presence:update' && typeof data.uid === 'string') {
            const now = Date.now();
            const isOnline = Boolean(data.online);
            const prev = this.presenceMap.get(data.uid);
            this.presenceMap.set(data.uid, {
              uid: data.uid,
              online: isOnline,
              activity:
                isOnline && data.activity === 'active'
                  ? 'active'
                  : isOnline
                    ? 'online'
                    : 'offline',
              lastSeenMs:
                typeof data.lastSeenMs === 'number'
                  ? data.lastSeenMs
                  : prev?.lastSeenMs ?? null,
              sessionCount:
                typeof data.sessionCount === 'number'
                  ? data.sessionCount
                  : isOnline
                    ? 1
                    : 0,
              source: 'ws',
              updatedAtMs: typeof data.ts === 'number' ? data.ts : now,
            });
            this.emitPresenceChange();
          }
          this.listeners.forEach((fn) => fn(data));
        } catch {
          // ignore malformed messages
        }
      };

      socket.onclose = (evt) => {
        if (this.ws === socket) {
          this.ws = null;
        }
        if (this.heartbeatTimer) {
          window.clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        if (evt.code === 4009) {
          this.disposed = true;
          this.setConnectionState('disconnected');
          return;
        }
        if (!this.disposed && this.activeUid) {
          this.scheduleReconnect();
        }
      };

      socket.onerror = () => {
        // onclose handles backoff reconnect cleanly
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  public refreshPresence(): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return this.send({ type: 'presence:refresh' });
    }
    if (!this.disposed && this.activeUid) {
      this.openSocket();
    }
    return false;
  }

  public send(payload: Record<string, unknown>): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  public subscribe(handler: WsEventHandler): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  public subscribePresence(listener: PresenceListener): () => void {
    this.presenceListeners.add(listener);
    return () => {
      this.presenceListeners.delete(listener);
    };
  }

  public getConnectionState(): PresenceConnectionState {
    return this.connectionState;
  }

  public getServerNowMs(): number {
    return Date.now() + this.serverClockOffsetMs;
  }

  public getUserPresence(uid: string): UserPresenceSnapshot | null {
    return this.presenceMap.get(uid) ?? null;
  }

  public getAllPresenceSnapshots(): Map<string, UserPresenceSnapshot> {
    return new Map(this.presenceMap);
  }

  public isUserOnline(uid: string): boolean {
    const snap = this.presenceMap.get(uid);
    return Boolean(snap?.online && snap.sessionCount > 0);
  }
}

export const wsClient = new WaqasWsClient();
