import { getMessaging, getToken, isSupported, onMessage } from 'firebase/messaging';
import { updatePrivatePreferences } from './chatService';
import { app, auth } from './firebase';

export interface PushPrefs {
  notifySound: boolean;
  notifyVibrate: boolean;
  hideLockedPreviews: boolean;
}

export interface PushRegistrationStatus {
  supported: boolean;
  permission: NotificationPermission | 'unsupported';
  swReady: boolean;
  vapidConfigured: boolean;
  token: string | null;
  note: string;
}

const VAPID_PUBLIC_KEY = (import.meta.env.VITE_FIREBASE_VAPID_KEY as string | undefined)?.trim() || '';

let foregroundUnsub: (() => void) | null = null;
let sharedAudioCtx: AudioContext | null = null;

export function syncPushPrefsToServiceWorker(prefs: PushPrefs): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready
    .then((reg) => {
      const target = reg.active || navigator.serviceWorker.controller;
      target?.postMessage({
        type: 'WAQAS_SYNC_PUSH_PREFS',
        prefs,
      });
    })
    .catch(() => {});
}

export async function showServiceWorkerNotification(payload: {
  kind: 'message' | 'group' | 'call' | 'device_linked';
  convId?: string;
  callId?: string;
  callType?: 'voice' | 'video';
  callerId?: string;
  callerName?: string;
  callerPhoto?: string;
  title: string;
  body: string;
  lockedChat?: boolean;
  notifySound?: boolean;
  notifyVibrate?: boolean;
}): Promise<void> {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.ready;
      const worker = reg.active || navigator.serviceWorker.controller;
      if (worker) {
        worker.postMessage({
          type: 'WAQAS_SHOW_NOTIFICATION',
          payload,
        });
        return;
      }
      await reg.showNotification(payload.title, {
        body: payload.body,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag: payload.callId ? `waqas_call_${payload.callId}` : `waqas_conv_${payload.convId || 'msg'}`,
      });
      return;
    } catch {
      // Fallback below for browsers without active SW
    }
  }

  try {
    new Notification(payload.title, {
      body: payload.body,
      icon: '/pwa-192x192.png',
    });
  } catch {
    // Some mobile browsers (Android Chrome) prohibit new Notification(); SW path handles those
  }
}

export function playNotificationTone(kind: 'message' | 'call', enabled = true): void {
  if (!enabled || typeof window === 'undefined') return;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return;

  try {
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new Ctx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {});
    }
    const ctx = sharedAudioCtx;
    const now = ctx.currentTime;

    if (kind === 'message') {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.exponentialRampToValueAtTime(1174, now + 0.09);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.23);
    } else {
      // Double ring pulse
      [0, 0.28].forEach((offset) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(660, now + offset);
        osc.frequency.setValueAtTime(784, now + offset + 0.1);
        gain.gain.setValueAtTime(0.11, now + offset);
        gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + offset);
        osc.stop(now + offset + 0.23);
      });
    }
  } catch {
    // Ignore Web Audio autoplay restriction when user hasn't interacted yet
  }
}

export function triggerNotificationVibration(kind: 'message' | 'call', enabled = true): void {
  if (!enabled || typeof navigator === 'undefined' || !navigator.vibrate) return;
  try {
    navigator.vibrate(kind === 'call' ? [350, 150, 350] : [140]);
  } catch {
    // Ignore vibration denial
  }
}

export async function registerWebPushNotifications(
  uid: string,
  prefs: PushPrefs,
  requestPermissionPrompt = false
): Promise<PushRegistrationStatus> {
  syncPushPrefsToServiceWorker(prefs);

  if (typeof window === 'undefined' || !('Notification' in window)) {
    return {
      supported: false,
      permission: 'unsupported',
      swReady: false,
      vapidConfigured: Boolean(VAPID_PUBLIC_KEY),
      token: null,
      note: 'Browser notifications are not supported on this device.',
    };
  }

  let permission = Notification.permission;
  if (permission === 'default' && requestPermissionPrompt) {
    permission = await Notification.requestPermission();
  }

  if (permission !== 'granted') {
    return {
      supported: true,
      permission,
      swReady: 'serviceWorker' in navigator,
      vapidConfigured: Boolean(VAPID_PUBLIC_KEY),
      token: null,
      note:
        permission === 'denied'
          ? 'Notifications are blocked in browser/Android site settings. Allow notifications for WAQAS CHAT in Chrome Site Settings.'
          : 'Notification permission has not been granted yet.',
    };
  }

  let swReg: ServiceWorkerRegistration | undefined;
  if ('serviceWorker' in navigator) {
    swReg = await navigator.serviceWorker.ready.catch(() => undefined);
  }

  let fcmToken: string | null = null;
  let note = 'Background Service Worker notifications are active when WAQAS CHAT is running or connected.';

  const fcmSupported = await isSupported().catch(() => false);
  if (fcmSupported && VAPID_PUBLIC_KEY && swReg) {
    try {
      const messaging = getMessaging(app);
      fcmToken = await getToken(messaging, {
        vapidKey: VAPID_PUBLIC_KEY,
        serviceWorkerRegistration: swReg,
      });

      if (fcmToken) {
        await updatePrivatePreferences(uid, {
          fcmToken,
          fcmUpdatedAtMs: Date.now(),
        }).catch(() => {});

        if (foregroundUnsub) foregroundUnsub();
        foregroundUnsub = onMessage(messaging, (payload) => {
          const data = payload.data || {};
          if (document.hidden) {
            showServiceWorkerNotification({
              kind: (data.kind as 'message' | 'group' | 'call') || 'message',
              convId: data.convId,
              callId: data.callId,
              callType: data.callType === 'video' ? 'video' : 'voice',
              callerId: data.callerId,
              callerName: data.callerName,
              callerPhoto: data.callerPhoto,
              title: data.title || payload.notification?.title || 'WAQAS CHAT',
              body: data.body || payload.notification?.body || 'New message',
              lockedChat: data.lockedChat === 'true',
              notifySound: prefs.notifySound,
              notifyVibrate: prefs.notifyVibrate,
            });
          }
        });
        note = 'Firebase Cloud Messaging (FCM) Web Push token registered with Service Worker.';
      }
    } catch (err) {
      note = `FCM Web Push registration fell back to Service Worker notifications (${err instanceof Error ? err.message : 'unavailable'}).`;
    }
  } else if (!VAPID_PUBLIC_KEY) {
    note =
      'Browser notification permission granted. Set VITE_FIREBASE_VAPID_KEY (and ENABLE_FCM_PUSH=true with Firebase Admin IAM) to deliver FCM pushes when the app is completely closed.';
  }

  // Sync preferences + optional token to backend Express server
  try {
    const idToken = await auth.currentUser?.getIdToken();
    if (idToken) {
      await fetch('/api/push/register', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          token: fcmToken,
          ...prefs,
        }),
      });
    }
  } catch {
    // Non-critical server registration
  }

  return {
    supported: true,
    permission,
    swReady: Boolean(swReg),
    vapidConfigured: Boolean(VAPID_PUBLIC_KEY),
    token: fcmToken,
    note,
  };
}

export async function dispatchServerPush(params: {
  targetUids: string[];
  kind: 'message' | 'group' | 'call';
  convId?: string;
  callId?: string;
  callType?: 'voice' | 'video';
  callerName?: string;
  callerPhoto?: string;
  title: string;
  body: string;
  lockedChat?: boolean;
}): Promise<void> {
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return;
    await fetch('/api/push/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(params),
    });
  } catch {
    // Best-effort push dispatch
  }
}

export async function syncBlockedPeersToServer(blockedUids: string[]): Promise<void> {
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return;
    await fetch('/api/push/block-sync', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ blockedUids }),
    });
  } catch {
    // Non-critical server sync
  }
}
