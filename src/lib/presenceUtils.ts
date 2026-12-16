import { t } from '../i18n/translations';
import {
  Language,
  PresenceConnectionState,
  PrivacyScope,
  UserPresenceActivity,
  UserPresenceSnapshot,
  UserProfile,
} from '../types/chat';

export interface ResolvedVisiblePresence {
  showOnlineIndicator: boolean;
  activity: UserPresenceActivity;
  statusLabel: string;
  lastSeenMs: number | null;
  lastSeenText: string | null;
  sortBucket: 0 | 1 | 2 | 3; // 0: active, 1: online, 2: connecting, 3: offline
}

export function toTimestampMillis(ts: unknown): number | null {
  if (!ts) return null;
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) return ts;
  if (typeof (ts as { toMillis?: () => number })?.toMillis === 'function') {
    const ms = (ts as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  const parsed = new Date(ts as string | number).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function canViewerAccessScope(params: {
  viewerUid: string;
  targetUid: string;
  scope: PrivacyScope;
  targetAllowsViewerAsContact: boolean;
}): boolean {
  const { viewerUid, targetUid, scope, targetAllowsViewerAsContact } = params;
  if (viewerUid === targetUid) return true;
  if (scope === 'everyone') return true;
  if (scope === 'contacts') return targetAllowsViewerAsContact;
  return false;
}

export function canSeeUserProfilePhoto(
  viewerUid: string,
  target: UserProfile,
  targetAllowsViewerAsContact: boolean
): boolean {
  if (!target.photoUrl) return false;
  return canViewerAccessScope({
    viewerUid,
    targetUid: target.uid,
    scope: target.privacyProfilePhoto || 'everyone',
    targetAllowsViewerAsContact,
  });
}

export function formatLastSeenTimestamp(
  lastSeenMs: number,
  language: Language = 'en',
  nowMs: number = Date.now()
): string {
  const date = new Date(lastSeenMs);
  if (Number.isNaN(date.getTime())) return '';

  const diffMs = Math.max(0, nowMs - lastSeenMs);
  if (diffMs < 45_000) {
    return `${t(language, 'lastSeen')} ${t(language, 'justNow')}`;
  }
  if (diffMs < 3_600_000) {
    const mins = Math.max(1, Math.floor(diffMs / 60_000));
    return language === 'ur'
      ? `${t(language, 'lastSeen')} ${mins} منٹ پہلے`
      : `${t(language, 'lastSeen')} ${mins}m ago`;
  }

  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const yesterday = new Date(nowMs - 86_400_000);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();

  const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (sameDay) {
    return `${t(language, 'lastSeen')} ${t(language, 'todayAt')} ${timeStr}`;
  }
  if (isYesterday) {
    return `${t(language, 'lastSeen')} ${t(language, 'yesterdayAt')} ${timeStr}`;
  }
  const dateStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${t(language, 'lastSeen')} ${dateStr}, ${timeStr}`;
}

export function resolveVisiblePresence(params: {
  viewerUid: string;
  targetProfile: UserProfile;
  realtimePresence: UserPresenceSnapshot | null;
  targetAllowsViewerAsContact: boolean;
  viewerConnectionState: PresenceConnectionState;
  language?: Language;
  nowMs?: number;
}): ResolvedVisiblePresence {
  const {
    viewerUid,
    targetProfile,
    realtimePresence,
    targetAllowsViewerAsContact,
    viewerConnectionState,
    language = 'en',
    nowMs = Date.now(),
  } = params;

  const isSelf = viewerUid === targetProfile.uid;

  // If our own presence transport is actively connecting/reconnecting, reflect Connecting state honestly
  if (
    isSelf &&
    (viewerConnectionState === 'connecting' || viewerConnectionState === 'reconnecting')
  ) {
    return {
      showOnlineIndicator: false,
      activity: 'connecting',
      statusLabel: t(language, 'connectingStatus'),
      lastSeenMs: null,
      lastSeenText: null,
      sortBucket: 2,
    };
  }

  const canSeeOnline = canViewerAccessScope({
    viewerUid,
    targetUid: targetProfile.uid,
    scope: targetProfile.privacyOnline || 'everyone',
    targetAllowsViewerAsContact,
  });

  const canSeeLastSeen = canViewerAccessScope({
    viewerUid,
    targetUid: targetProfile.uid,
    scope: targetProfile.privacyLastSeen || 'everyone',
    targetAllowsViewerAsContact,
  });

  // Prefer authoritative real-time presence (WebSocket / RTDB).
  // When no real-time snapshot has arrived yet (e.g. initial load or WS unavailable),
  // fall back to a strictly bounded (3 min) Firestore lastSeen freshness check so contacts
  // never stay stuck on "Connecting..." or show stale "Online" flags.
  const firestoreLastSeenMs = toTimestampMillis(targetProfile.lastSeen);
  const rtLastSeenMs = realtimePresence?.lastSeenMs ?? null;
  const latestLastSeenMs =
    rtLastSeenMs && firestoreLastSeenMs
      ? Math.max(rtLastSeenMs, firestoreLastSeenMs)
      : rtLastSeenMs ?? firestoreLastSeenMs;

  const isRealtimeOnline = Boolean(realtimePresence?.online && realtimePresence.sessionCount > 0);
  const isBoundedFirestoreOnline = Boolean(
    !realtimePresence &&
      targetProfile.isOnline === true &&
      firestoreLastSeenMs !== null &&
      nowMs - firestoreLastSeenMs <= 3 * 60 * 1000
  );
  const isEffectiveOnline = isRealtimeOnline || isBoundedFirestoreOnline;
  const rawActivity: UserPresenceActivity = isRealtimeOnline
    ? realtimePresence?.activity === 'active'
      ? 'active'
      : 'online'
    : isBoundedFirestoreOnline
      ? 'online'
      : 'offline';

  if (
    !isSelf &&
    viewerConnectionState === 'connecting' &&
    !realtimePresence &&
    !isBoundedFirestoreOnline &&
    !latestLastSeenMs &&
    (typeof navigator === 'undefined' || navigator.onLine)
  ) {
    return {
      showOnlineIndicator: false,
      activity: 'connecting',
      statusLabel: t(language, 'connectingStatus'),
      lastSeenMs: null,
      lastSeenText: null,
      sortBucket: 2,
    };
  }

  if (canSeeOnline && isEffectiveOnline) {
    const label =
      rawActivity === 'active'
        ? t(language, 'currentlyActive')
        : t(language, 'online');
    return {
      showOnlineIndicator: true,
      activity: rawActivity,
      statusLabel: label,
      lastSeenMs: latestLastSeenMs,
      lastSeenText: null,
      sortBucket: rawActivity === 'active' ? 0 : 1,
    };
  }

  // User is either genuinely offline OR has hidden their online status via privacy settings
  const visibleLastSeen = canSeeLastSeen && latestLastSeenMs ? latestLastSeenMs : null;
  const lastSeenText = visibleLastSeen
    ? formatLastSeenTimestamp(visibleLastSeen, language, nowMs)
    : null;

  return {
    showOnlineIndicator: false,
    activity: 'offline',
    statusLabel: lastSeenText || t(language, 'offline'),
    lastSeenMs: visibleLastSeen,
    lastSeenText,
    sortBucket: 3,
  };
}

export function sortUsersByPresence<
  T extends {
    profile: UserProfile;
    resolved: ResolvedVisiblePresence;
  },
>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    if (a.resolved.sortBucket !== b.resolved.sortBucket) {
      return a.resolved.sortBucket - b.resolved.sortBucket;
    }
    if (a.resolved.sortBucket === 3) {
      const la = a.resolved.lastSeenMs ?? 0;
      const lb = b.resolved.lastSeenMs ?? 0;
      if (la !== lb) return lb - la;
    }
    return a.profile.fullName.localeCompare(b.profile.fullName);
  });
}
