import { onAuthStateChanged } from 'firebase/auth';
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

function withTokenTimeout<T>(promise: Promise<T>, ms = 6000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      window.setTimeout(() => reject(new Error('Token acquisition timed out')), ms);
    }),
  ]);
}

// Same-origin by default (browser/PWA served by this Express server). Inside a Capacitor
// wrapper the page origin is https://localhost, which is not the server, so a build-time
// VITE_SERVER_URL (e.g. https://<service>.up.railway.app) must point at the real backend.
function resolveWsUrl(): string {
  const configured = String(import.meta.env.VITE_SERVER_URL || '').trim();
  const base = configured || window.location.origin;
  const u = new URL(base);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ws';
  u.search = '';
  u.hash = '';
  return u.toString();
}

class WaqasWsClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<WsEventHandler>();
  private presenceListeners = new Set<PresenceListener>();
  private presenceMap = new Map<string, UserPresenceSnapshot>();
  private connectionState: PresenceConnectionState = 'disconnected';
  private lastConnectionError = '';
  private serverClockOffsetMs = 0;

  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private handshakeTimer: number | null = null;
  private authWaitTimer: number | null = null;
  private activeUid: string | null = null;
  private sessionId = '';
  private disposed = false;
  private lifecycleBound = false;
  private authWatcherBound = false;
  private appIsForeground = true;
  private capacitorHandle: { remove: () => void } | null = null;
  private reconnectAttempts = 0;
  private authWaitAttempts = 0;
  private authFailureCount = 0;
  private openInFlight = false;
  private lastServerAuthError = '';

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

  private setConnectionState(next: PresenceConnectionState, errorMessage?: string): void {
    const nextErr = errorMessage !== undefined ? errorMessage : this.lastConnectionError;
    const changed = this.connectionState !== next || this.lastConnectionError !== nextErr;
    this.connectionState = next;
    this.lastConnectionError = nextErr;
    if (changed) {
      this.emitPresenceChange();
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.handshakeTimer !== null) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.authWaitTimer !== null) {
      window.clearTimeout(this.authWaitTimer);
      this.authWaitTimer = null;
    }
  }

  private bindAuthWatcher(): void {
    if (this.authWatcherBound || typeof window === 'undefined') return;
    this.authWatcherBound = true;
    onAuthStateChanged(auth, (user) => {
      if (this.disposed || !this.activeUid) return;
      if (user && user.uid === this.activeUid) {
        this.authWaitAttempts = 0;
        this.authFailureCount = 0;
        this.lastServerAuthError = '';
        if (this.authWaitTimer !== null) {
          window.clearTimeout(this.authWaitTimer);
          this.authWaitTimer = null;
        }
        if (
          (!this.ws || this.ws.readyState >= WebSocket.CLOSING) &&
          (typeof navigator === 'undefined' || navigator.onLine)
        ) {
          this.reconnectAttempts = 0;
          if (this.connectionState !== 'connected') {
            this.setConnectionState('connecting', '');
          }
          this.openSocket();
        }
      }
    });
  }

  private bindLifecycleHandlers(): void {
    if (this.lifecycleBound || typeof window === 'undefined') return;
    this.lifecycleBound = true;

    const handleVisibilityOrFocus = () => {
      if (!this.activeUid || this.disposed) return;
      const activity = this.computeLocalActivity();
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connectionState === 'connected') {
        this.send({ type: 'presence:activity', activity });
      } else if (
        document.visibilityState === 'visible' &&
        (typeof navigator === 'undefined' || navigator.onLine) &&
        (!this.ws || this.ws.readyState >= WebSocket.CLOSING) &&
        this.connectionState !== 'auth_error'
      ) {
        this.reconnectAttempts = 0;
        this.setConnectionState('reconnecting', '');
        this.openSocket();
      }
    };

    const handleOnline = () => {
      if (!this.activeUid || this.disposed) return;
      this.reconnectAttempts = 0;
      this.authWaitAttempts = 0;
      if (!this.ws || this.ws.readyState >= WebSocket.CLOSING) {
        this.setConnectionState('reconnecting', '');
        this.openSocket();
      }
    };

    const handleOffline = () => {
      if (!this.activeUid || this.disposed) return;
      this.clearTimers();
      this.setConnectionState('disconnected', 'Device is offline.');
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
              this.reconnectAttempts = 0;
              this.setConnectionState('reconnecting', '');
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
    this.bindAuthWatcher();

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
    this.authWaitAttempts = 0;
    this.authFailureCount = 0;
    this.lastServerAuthError = '';

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.setConnectionState('disconnected', 'Device is offline.');
      return;
    }

    this.setConnectionState('connecting', '');
    this.openSocket();
  }

  public notifyAuthReady(): void {
    if (this.disposed || !this.activeUid) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    this.authWaitAttempts = 0;
    this.authFailureCount = 0;
    if (this.authWaitTimer !== null) {
      window.clearTimeout(this.authWaitTimer);
      this.authWaitTimer = null;
    }
    if (!this.ws || this.ws.readyState >= WebSocket.CLOSING) {
      this.reconnectAttempts = 0;
      this.setConnectionState('connecting', '');
      this.openSocket();
    }
  }

  public disconnect(explicitLogout = true): void {
    this.disposed = true;
    this.openInFlight = false;
    this.clearTimers();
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
    this.reconnectAttempts = 0;
    this.authWaitAttempts = 0;
    this.authFailureCount = 0;
    this.lastServerAuthError = '';
    this.presenceMap.clear();
    this.setConnectionState('disconnected', '');
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = window.setInterval(() => {
      if (this.disposed || !this.activeUid) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        this.setConnectionState('disconnected', 'Device is offline.');
        return;
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connectionState === 'connected') {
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
      this.setConnectionState('disconnected', 'Device is offline.');
      return;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const attempt = this.reconnectAttempts;
    this.reconnectAttempts += 1;

    // Show active 'reconnecting' only during quick initial retries (~3 attempts / ~12s).
    // Afterwards transition to 'unavailable' while keeping a gentle background retry so UI does not spin indefinitely.
    if (attempt < 3) {
      this.setConnectionState('reconnecting', '');
    } else {
      this.setConnectionState(
        'unavailable',
        'Real-time status server temporarily unavailable — retrying automatically.'
      );
    }

    const baseDelay =
      attempt < 3 ? Math.min(10000, 1500 * Math.pow(2, attempt)) : Math.min(45000, 20000 + (attempt - 3) * 10000);
    const jitter = Math.floor(Math.random() * 500);
    const delay = baseDelay + jitter;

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

  private async openSocket(forceTokenRefresh = false): Promise<void> {
    if (this.disposed || !this.activeUid || this.openInFlight) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.setConnectionState('disconnected', 'Device is offline.');
      return;
    }

    // Boot race guard: Phase 1 local IndexedDB hydration runs before Firebase Auth restores auth.currentUser.
    // Wait up to a few brief checks instead of freezing in 'connecting' forever.
    const currentUser = auth.currentUser;
    if (!currentUser || currentUser.uid !== this.activeUid) {
      if (this.authWaitAttempts < 5) {
        this.authWaitAttempts += 1;
        if (this.authWaitTimer !== null) {
          window.clearTimeout(this.authWaitTimer);
        }
        this.authWaitTimer = window.setTimeout(() => {
          this.authWaitTimer = null;
          this.openSocket(false);
        }, 1000);
      } else {
        this.setConnectionState(
          'unavailable',
          'Waiting for authentication session — real-time status paused.'
        );
      }
      return;
    }

    this.openInFlight = true;
    try {
      const token = await withTokenTimeout(currentUser.getIdToken(forceTokenRefresh), 6500);
      if (this.disposed || !this.activeUid) return;

      if (this.ws && this.ws.readyState < WebSocket.CLOSING) {
        try {
          this.ws.close(4000, 'Opening fresh WebSocket session');
        } catch {
          // ignore
        }
        this.ws = null;
      }

      const wsUrl = resolveWsUrl();
      const socket = new WebSocket(wsUrl);
      this.ws = socket;
      let handshaked = false;

      if (this.handshakeTimer !== null) {
        window.clearTimeout(this.handshakeTimer);
      }
      this.handshakeTimer = window.setTimeout(() => {
        if (!handshaked && this.ws === socket && socket.readyState !== WebSocket.CLOSED) {
          try {
            socket.close(4008, 'WebSocket connection handshake timed out');
          } catch {
            // ignore
          }
        }
      }, 8000);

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
            handshaked = true;
            if (this.handshakeTimer !== null) {
              window.clearTimeout(this.handshakeTimer);
              this.handshakeTimer = null;
            }
            this.reconnectAttempts = 0;
            this.authFailureCount = 0;
            this.lastServerAuthError = '';
            this.setConnectionState('connected', '');
            this.applySnapshotPayload(data);
            this.startHeartbeat();
          } else if (data.type === 'auth:error') {
            this.lastServerAuthError =
              typeof data.message === 'string' ? data.message : 'Authentication failed.';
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
        const isCurrentSocket = this.ws === socket;
        if (isCurrentSocket) {
          this.ws = null;
          if (this.handshakeTimer !== null) {
            window.clearTimeout(this.handshakeTimer);
            this.handshakeTimer = null;
          }
          if (this.heartbeatTimer !== null) {
            window.clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
          }
        }
        if (!isCurrentSocket) {
          return;
        }
        if (evt.code === 4009) {
          this.disposed = true;
          this.setConnectionState('disconnected', 'Device access revoked.');
          return;
        }
        if (evt.code === 4002 || evt.code === 4003) {
          this.authFailureCount += 1;
          if (evt.code === 4002 && this.authFailureCount === 1 && !this.disposed && this.activeUid) {
            this.setConnectionState('reconnecting', '');
            this.openSocket(true);
            return;
          }
          this.setConnectionState(
            'auth_error',
            this.lastServerAuthError ||
              (evt.code === 4003
                ? 'Account verification required for real-time updates.'
                : 'Session expired. Please sign in again if real-time updates do not resume.')
          );
          return;
        }
        if (evt.code === 4004 || (typeof navigator !== 'undefined' && !navigator.onLine)) {
          this.setConnectionState('disconnected', 'Device is offline.');
          return;
        }
        if (!this.disposed && this.activeUid) {
          this.scheduleReconnect();
        }
      };

      socket.onerror = () => {
        // onclose handles reconnect / error state cleanly
      };
    } catch {
      this.scheduleReconnect();
    } finally {
      this.openInFlight = false;
    }
  }

  public refreshPresence(): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connectionState === 'connected') {
      return this.send({ type: 'presence:refresh' });
    }
    if (!this.disposed && this.activeUid) {
      this.reconnectAttempts = 0;
      this.authWaitAttempts = 0;
      this.authFailureCount = 0;
      this.setConnectionState('reconnecting', '');
      this.openSocket(false);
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

  public getConnectionError(): string {
    return this.lastConnectionError;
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
