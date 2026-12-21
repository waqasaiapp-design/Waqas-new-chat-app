import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export interface ProtectedStatusAssetRecord {
  filename: string;
  statusId?: string;
  ownerUid: string;
  mediaMime: string;
  expiresAtMs: number;
  privacyMode: 'contacts' | 'except' | 'only' | 'close_friends' | 'everyone';
  allowedUids: string[];
  blockedUids: string[];
  allowSharing: boolean;
  updatedAtMs: number;
}

export const STATUS_MEDIA_TOKEN_TTL_MS = 2 * 60 * 1000; // 2 minutes short-lived viewer-bound token

export class StatusPrivacyService {
  private readonly assets = new Map<string, ProtectedStatusAssetRecord>();
  private readonly secret: string;
  private readonly persistPath: string | null;

  constructor(secret: string, persistPath: string | null = null) {
    this.secret = secret;
    this.persistPath = persistPath;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!this.persistPath) return;
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8')) as ProtectedStatusAssetRecord[];
      if (!Array.isArray(raw)) return;
      const now = Date.now();
      for (const rec of raw) {
        if (rec?.filename && rec?.ownerUid && rec.expiresAtMs > now) {
          this.assets.set(rec.filename, rec);
        }
      }
    } catch {
      // Ignore unreadable legacy file
    }
  }

  private saveToDisk(): void {
    if (!this.persistPath) return;
    try {
      const dir = path.dirname(this.persistPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const data = Array.from(this.assets.values());
      fs.writeFileSync(this.persistPath, JSON.stringify(data), { encoding: 'utf-8', mode: 0o600 });
    } catch {
      // Non-fatal in ephemeral containers
    }
  }

  public prune(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, rec] of this.assets.entries()) {
      if (rec.expiresAtMs <= nowMs) {
        this.assets.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) this.saveToDisk();
    return removed;
  }

  public createPlaceholderAsset(params: {
    filename: string;
    ownerUid: string;
    mediaMime: string;
    nowMs?: number;
  }): ProtectedStatusAssetRecord {
    const now = params.nowMs ?? Date.now();
    const record: ProtectedStatusAssetRecord = {
      filename: path.basename(params.filename),
      ownerUid: params.ownerUid,
      mediaMime: params.mediaMime || 'application/octet-stream',
      expiresAtMs: now + 24 * 60 * 60 * 1000,
      privacyMode: 'contacts',
      allowedUids: [],
      blockedUids: [],
      allowSharing: true,
      updatedAtMs: now,
    };
    this.assets.set(record.filename, record);
    this.saveToDisk();
    return record;
  }

  public registerStatusAsset(params: {
    filename: string;
    ownerUid: string;
    statusId?: string;
    mediaMime?: string;
    expiresAtMs?: number;
    privacyMode: ProtectedStatusAssetRecord['privacyMode'];
    allowedUids: string[];
    blockedUids: string[];
    allowSharing: boolean;
    nowMs?: number;
  }): { ok: boolean; error?: string; status?: number; record?: ProtectedStatusAssetRecord } {
    const now = params.nowMs ?? Date.now();
    const safeName = path.basename(String(params.filename || '').trim());
    if (!safeName || !/^[a-zA-Z0-9._-]+$/.test(safeName)) {
      return { ok: false, status: 400, error: 'Invalid status media filename.' };
    }
    const existing = this.assets.get(safeName);
    if (existing && existing.ownerUid !== params.ownerUid) {
      return { ok: false, status: 403, error: 'Only the status owner can modify media permissions.' };
    }

    const maxExpiry = now + 24 * 60 * 60 * 1000 + 60_000;
    const boundedExpiry =
      typeof params.expiresAtMs === 'number' && params.expiresAtMs > now
        ? Math.min(params.expiresAtMs, maxExpiry)
        : existing?.expiresAtMs ?? now + 24 * 60 * 60 * 1000;

    const blockedSet = new Set(
      (params.blockedUids || []).filter((u) => typeof u === 'string' && u && u !== params.ownerUid)
    );
    const allowedList = Array.from(
      new Set(
        (params.allowedUids || []).filter(
          (u) => typeof u === 'string' && u && u !== params.ownerUid && !blockedSet.has(u)
        )
      )
    ).slice(0, 500);

    const record: ProtectedStatusAssetRecord = {
      filename: safeName,
      statusId: params.statusId || existing?.statusId,
      ownerUid: params.ownerUid,
      mediaMime: params.mediaMime || existing?.mediaMime || 'application/octet-stream',
      expiresAtMs: boundedExpiry,
      privacyMode: params.privacyMode,
      allowedUids: allowedList,
      blockedUids: Array.from(blockedSet).slice(0, 500),
      allowSharing: Boolean(params.allowSharing),
      updatedAtMs: now,
    };
    this.assets.set(safeName, record);
    this.saveToDisk();
    return { ok: true, record };
  }

  public getAsset(filename: string): ProtectedStatusAssetRecord | null {
    return this.assets.get(path.basename(filename)) || null;
  }

  public canViewerAccess(
    filename: string,
    viewerUid: string,
    nowMs = Date.now()
  ): { ok: boolean; status: number; reason?: string; record?: ProtectedStatusAssetRecord } {
    if (!viewerUid) {
      return { ok: false, status: 401, reason: 'Authentication required to view status media.' };
    }
    const rec = this.getAsset(filename);
    if (!rec) {
      return { ok: false, status: 404, reason: 'Protected status media not found.' };
    }
    if (rec.expiresAtMs <= nowMs) {
      return { ok: false, status: 410, reason: 'This status has expired (24-hour limit).' };
    }
    if (rec.ownerUid === viewerUid) {
      return { ok: true, status: 200, record: rec };
    }
    if (rec.blockedUids.includes(viewerUid)) {
      return { ok: false, status: 403, reason: 'You do not have permission to view this status.' };
    }
    if (rec.privacyMode === 'everyone') {
      return { ok: true, status: 200, record: rec };
    }
    if (rec.allowedUids.includes(viewerUid)) {
      return { ok: true, status: 200, record: rec };
    }
    return { ok: false, status: 403, reason: 'This status is private and not shared with you.' };
  }

  public canViewerReshare(
    filename: string,
    viewerUid: string,
    nowMs = Date.now()
  ): { ok: boolean; status: number; reason?: string } {
    const access = this.canViewerAccess(filename, viewerUid, nowMs);
    if (!access.ok || !access.record) {
      return { ok: false, status: access.status, reason: access.reason };
    }
    if (access.record.ownerUid === viewerUid) {
      return { ok: true, status: 200 };
    }
    if (!access.record.allowSharing) {
      return {
        ok: false,
        status: 403,
        reason: 'The author has turned off resharing and forwarding for this status.',
      };
    }
    return { ok: true, status: 200 };
  }

  public issueViewerToken(
    filename: string,
    viewerUid: string,
    nowMs = Date.now()
  ): { token: string; expiresAtMs: number } {
    const safeName = path.basename(filename);
    const expiresAtMs = nowMs + STATUS_MEDIA_TOKEN_TTL_MS;
    const payload = `${expiresAtMs}.${viewerUid}.${safeName}`;
    const sig = crypto.createHmac('sha256', this.secret).update(`status-media:${payload}`).digest('base64url');
    return {
      token: `${expiresAtMs}.${Buffer.from(viewerUid, 'utf-8').toString('base64url')}.${sig}`,
      expiresAtMs,
    };
  }

  public verifyViewerToken(
    filename: string,
    token: string,
    nowMs = Date.now()
  ): { ok: boolean; viewerUid?: string } {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return { ok: false };
    const [expStr, uidB64, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= nowMs) return { ok: false };
    let viewerUid = '';
    try {
      viewerUid = Buffer.from(uidB64, 'base64url').toString('utf-8');
    } catch {
      return { ok: false };
    }
    if (!viewerUid || !/^[a-zA-Z0-9_-]+$/.test(viewerUid)) return { ok: false };
    const safeName = path.basename(filename);
    const payload = `${exp}.${viewerUid}.${safeName}`;
    const expected = crypto.createHmac('sha256', this.secret).update(`status-media:${payload}`).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false };
    // Re-check current authorization & block/removal state so revoked tokens cannot bypass privacy!
    const access = this.canViewerAccess(safeName, viewerUid, nowMs);
    if (!access.ok) return { ok: false };
    return { ok: true, viewerUid };
  }
}

export function extractStatusFilenameFromUrl(mediaUrl: string): string | null {
  const raw = String(mediaUrl || '').trim();
  const match = raw.match(/^\/api\/media\/status\/([a-zA-Z0-9._-]+)(?:\?.*)?$/);
  return match ? path.basename(match[1]) : null;
}

export function getShareAcrossAppsConfigStatus(env: NodeJS.ProcessEnv = process.env): {
  facebookStory: { configured: boolean; reason: string };
  instagramStory: { configured: boolean; reason: string };
} {
  const fbReady = Boolean(env.META_FACEBOOK_APP_ID?.trim() && env.META_FACEBOOK_APP_SECRET?.trim());
  const igReady = Boolean(
    (env.INSTAGRAM_APP_ID?.trim() || env.META_FACEBOOK_APP_ID?.trim()) &&
      (env.INSTAGRAM_APP_SECRET?.trim() || env.META_FACEBOOK_APP_SECRET?.trim()) &&
      env.INSTAGRAM_BUSINESS_ACCOUNT_ID?.trim()
  );
  return {
    facebookStory: {
      configured: fbReady,
      reason: fbReady
        ? 'Connected via Meta App configuration.'
        : 'Requires Meta Developer App ID, App Secret, and user OAuth authorization.',
    },
    instagramStory: {
      configured: igReady,
      reason: igReady
        ? 'Connected via Instagram Graph API.'
        : 'Requires an Instagram Business/Creator account, Meta App Review, and OAuth authorization.',
    },
  };
}
