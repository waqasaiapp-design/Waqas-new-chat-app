// Pure helpers for status privacy. The result is stored on each status as `visibleTo`
// so Firestore security rules (not the client) decide who can read it.
import type { StatusPrivacyMode } from '../types/chat';

export const MAX_STATUS_AUDIENCE = 500;
export const STATUS_TTL_MS = 24 * 60 * 60 * 1000;

export interface AudienceInput {
  mode: StatusPrivacyMode;
  ownerUid: string;
  /** Contacts, direct-chat peers and the author's allowedViewers list. */
  candidateUids: Iterable<string>;
  blockedUids?: Iterable<string>;
  excludedUids?: string[];
  includedUids?: string[];
}

export function computeStatusAudience(input: AudienceInput): string[] {
  const blocked = new Set(input.blockedUids || []);
  const out = new Set<string>();
  const ok = (uid: string) => !!uid && uid !== input.ownerUid && !blocked.has(uid);
  if (input.mode === 'only' || input.mode === 'close_friends') {
    for (const uid of input.includedUids || []) if (ok(uid)) out.add(uid);
  } else {
    const excluded = new Set(input.mode === 'except' ? input.excludedUids || [] : []);
    for (const uid of input.candidateUids) if (ok(uid) && !excluded.has(uid)) out.add(uid);
  }
  return Array.from(out).sort().slice(0, MAX_STATUS_AUDIENCE);
}

export interface StatusVisibilityFields {
  uid: string;
  visibleTo?: string[];
  everyoneExpiresAtMs?: number;
  expiresAtMs: number;
}

/** Mirrors the Firestore rule `canReadStatus`, plus expiry and local block list. */
export function isStatusVisibleToViewer(
  st: StatusVisibilityFields,
  viewerUid: string,
  nowMs: number,
  blockedUids?: Set<string>
): boolean {
  if (typeof st.expiresAtMs !== 'number' || st.expiresAtMs <= nowMs) return false;
  if (st.uid === viewerUid) return true;
  if (blockedUids?.has(st.uid)) return false;
  return (
    (Array.isArray(st.visibleTo) && st.visibleTo.includes(viewerUid)) ||
    typeof st.everyoneExpiresAtMs === 'number'
  );
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
