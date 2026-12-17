// Server-side cleanup of expired statuses (Firestore documents + Cloudinary media).
// The store and media deleter are injected so the logic is testable without Firebase/Cloudinary.

export interface ExpiredStatus {
  id: string;
  mediaUrl: string;
}

export interface StatusStore {
  /** Statuses whose expiresAtMs is older than cutoffMs. */
  listExpired(cutoffMs: number, limit: number): Promise<ExpiredStatus[]>;
  /** Deletes the status document and its viewers subcollection. */
  deleteStatus(id: string): Promise<void>;
}

export interface SweepResult {
  scanned: number;
  deletedDocs: number;
  deletedMedia: number;
  failed: number;
}

/** Grace period after expiry so a status still on screen is never pulled out from under a viewer. */
export const EXPIRY_GRACE_MS = 60 * 60 * 1000;

export async function sweepExpiredStatusDocs(
  store: StatusStore,
  deleteMedia: (mediaUrl: string) => Promise<boolean>,
  nowMs = Date.now(),
  batchLimit = 200
): Promise<SweepResult> {
  const result: SweepResult = { scanned: 0, deletedDocs: 0, deletedMedia: 0, failed: 0 };
  const expired = await store.listExpired(nowMs - EXPIRY_GRACE_MS, batchLimit);
  result.scanned = expired.length;
  for (const st of expired) {
    try {
      // Media first: if its deletion throws we keep the document so the next run retries it.
      // `false` means "nothing to delete / not our media", which is fine.
      if (st.mediaUrl) {
        if (await deleteMedia(st.mediaUrl)) result.deletedMedia += 1;
      }
      await store.deleteStatus(st.id);
      result.deletedDocs += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}
