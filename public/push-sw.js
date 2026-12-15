/* global self, clients */
// WAQAS CHAT Background Push & Action Notification Handler
// Imported by the VitePWA Workbox Service Worker (/sw.js) at root scope '/'.

const waqasPushPrefs = {
  notifySound: true,
  notifyVibrate: true,
  hideLockedPreviews: true,
};

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'WAQAS_SYNC_PUSH_PREFS' && data.prefs) {
    if (typeof data.prefs.notifySound === 'boolean') {
      waqasPushPrefs.notifySound = data.prefs.notifySound;
    }
    if (typeof data.prefs.notifyVibrate === 'boolean') {
      waqasPushPrefs.notifyVibrate = data.prefs.notifyVibrate;
    }
    if (typeof data.prefs.hideLockedPreviews === 'boolean') {
      waqasPushPrefs.hideLockedPreviews = data.prefs.hideLockedPreviews;
    }
    return;
  }

  if (data.type === 'WAQAS_SHOW_NOTIFICATION' && data.payload) {
    event.waitUntil(displayWaqasNotification(data.payload));
  }
});

self.addEventListener('push', (event) => {
  if (!event.data) return;
  let parsed = {};
  try {
    parsed = event.data.json();
  } catch {
    try {
      parsed = { title: 'WAQAS CHAT', body: event.data.text() };
    } catch {
      parsed = {};
    }
  }

  const rawData = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
  const notif = parsed.notification && typeof parsed.notification === 'object' ? parsed.notification : {};
  const payload = {
    kind: rawData.kind || parsed.kind || 'message',
    convId: rawData.convId || parsed.convId || '',
    callId: rawData.callId || parsed.callId || '',
    callType: rawData.callType || parsed.callType || 'voice',
    callerId: rawData.callerId || parsed.callerId || '',
    callerName: rawData.callerName || parsed.callerName || '',
    callerPhoto: rawData.callerPhoto || parsed.callerPhoto || '',
    lockedChat: rawData.lockedChat === 'true' || rawData.lockedChat === true || parsed.lockedChat === true,
    title: rawData.title || notif.title || parsed.title || 'WAQAS CHAT',
    body: rawData.body || notif.body || parsed.body || 'New notification',
  };

  event.waitUntil(displayWaqasNotification(payload));
});

async function displayWaqasNotification(payload) {
  const kind = payload.kind || 'message';
  const isCall = kind === 'call';
  const isLocked = Boolean(payload.lockedChat);
  const soundEnabled =
    typeof payload.notifySound === 'boolean' ? payload.notifySound : waqasPushPrefs.notifySound;
  const vibrateEnabled =
    typeof payload.notifyVibrate === 'boolean' ? payload.notifyVibrate : waqasPushPrefs.notifyVibrate;

  let title = payload.title || 'WAQAS CHAT';
  let body = payload.body || 'New message';

  if (isCall) {
    const callLabel = payload.callType === 'video' ? 'video' : 'voice';
    title = payload.callerName ? `Incoming ${callLabel} call` : 'WAQAS CHAT Call';
    body = payload.callerName ? `${payload.callerName} is calling you` : body;
  } else if (isLocked && waqasPushPrefs.hideLockedPreviews) {
    title = 'WAQAS CHAT';
    body = 'Locked chat · New notification';
  }

  const options = {
    body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: isCall
      ? `waqas_call_${payload.callId || 'incoming'}`
      : payload.convId
        ? `waqas_conv_${payload.convId}`
        : 'waqas_general',
    renotify: true,
    requireInteraction: isCall,
    silent: !soundEnabled,
    vibrate: vibrateEnabled
      ? isCall
        ? [400, 200, 400, 200, 400]
        : [180, 80, 180]
      : undefined,
    data: {
      kind,
      convId: payload.convId || '',
      callId: payload.callId || '',
      callType: payload.callType || 'voice',
      callerId: payload.callerId || '',
      callerName: payload.callerName || '',
      callerPhoto: payload.callerPhoto || '',
      lockedChat: isLocked,
    },
    actions: isCall
      ? [
          { action: 'answer', title: 'Answer' },
          { action: 'decline', title: 'Decline' },
        ]
      : [{ action: 'open', title: 'Open' }],
  };

  try {
    await self.registration.showNotification(title, options);
  } catch {
    // Fallback without actions if browser rejects action buttons
    const { actions: _ignored, ...basic } = options;
    await self.registration.showNotification(title, basic);
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const action = event.action || 'open';

  const params = new URLSearchParams();
  if (data.kind === 'call' && data.callId) {
    params.set('incomingCall', data.callId);
    if (data.callerId) params.set('callerId', data.callerId);
    if (data.callerName) params.set('callerName', data.callerName);
    if (data.callerPhoto) params.set('callerPhoto', data.callerPhoto);
    if (data.callType) params.set('callType', data.callType);
    params.set('callAction', action === 'decline' ? 'decline' : action === 'answer' ? 'answer' : 'ring');
  } else if (data.convId) {
    params.set('openConv', data.convId);
  }

  const query = params.toString();
  const targetUrl = query ? `/?${query}` : '/';

  event.waitUntil(
    (async () => {
      const windowClients = await clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windowClients) {
        if ('focus' in client) {
          await client.focus();
          client.postMessage({
            type: 'WAQAS_NOTIFICATION_ACTION',
            action,
            data,
          });
          return;
        }
      }

      if (clients.openWindow) {
        await clients.openWindow(targetUrl);
      }
    })()
  );
});
