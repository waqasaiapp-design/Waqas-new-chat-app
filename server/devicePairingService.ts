import crypto from 'node:crypto';
import {
  DEVICE_PAIRING_TTL_MS,
  DEVICE_PAIRING_TTL_SECONDS,
  detectFriendlyDeviceMeta,
  formatPairingCodeDisplay,
  normalizePairingCode,
  PAIRING_CODE_ALPHABET,
} from '../src/lib/devicePairingUtils';

export type PairingSessionState =
  | 'pending'
  | 'processing'
  | 'approved'
  | 'awaiting_exchange'
  | 'rejected'
  | 'cancelled'
  | 'expired'
  | 'consumed';

export const PAIRING_EXCHANGE_TTL_MS = 60 * 1000;

export interface PairingSessionInternal {
  pairId: string;
  nonceHash: string;
  codeHash: string;
  requestedDeviceId?: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
  status: PairingSessionState;
  createdAtMs: number;
  expiresAtMs: number;
  approvedUid?: string;
  approvedDeviceId?: string;
  approvedEmailHint?: string;
  exchangeCodeHash?: string;
  exchangeCodePending?: string | null;
  exchangeExpiresAtMs?: number;
  customToken?: string | null;
  customTokenMode?: 'custom_token' | 'owner_reauth_required';
  customTokenUnavailableReason?: 'disabled_by_env' | 'iam_sign_blob_error';
}

export interface CreatePairingResult {
  pairId: string;
  nonce: string;
  pairingCode: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
  serverNowMs: number;
  expiresAtMs: number;
  ttlSeconds: number;
}

export interface InspectPairingResult {
  ok: true;
  pairId: string;
  requestedDeviceId?: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
  serverNowMs: number;
  expiresAtMs: number;
  status: 'pending';
}

export interface PairingErrorResult {
  ok: false;
  httpStatus: number;
  code:
    | 'NOT_FOUND'
    | 'EXPIRED'
    | 'CANCELLED'
    | 'ALREADY_USED'
    | 'PROCESSING'
    | 'INVALID_INPUT';
  error: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeHexMatch(aHex: string, bHex: string): boolean {
  if (!aHex || !bHex || aHex.length !== bHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(aHex, 'utf8'), Buffer.from(bHex, 'utf8'));
}

function generateSecurePairingCode(): string {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += PAIRING_CODE_ALPHABET[bytes[i] % PAIRING_CODE_ALPHABET.length];
  }
  return out;
}

export class DevicePairingService {
  private sessions = new Map<string, PairingSessionInternal>();
  private codeHashIndex = new Map<string, string>(); // codeHash -> pairId
  private readonly ttlMs: number;
  private readonly nowFn: () => number;

  constructor(options?: { ttlMs?: number; nowFn?: () => number }) {
    this.ttlMs = options?.ttlMs ?? DEVICE_PAIRING_TTL_MS;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private removeSession(pairId: string): void {
    const existing = this.sessions.get(pairId);
    if (existing) {
      if (this.codeHashIndex.get(existing.codeHash) === pairId) {
        this.codeHashIndex.delete(existing.codeHash);
      }
      existing.customToken = null;
      existing.exchangeCodePending = null;
      existing.exchangeCodeHash = undefined;
      this.sessions.delete(pairId);
    }
  }

  prune(): void {
    const now = this.nowFn();
    for (const [id, sess] of this.sessions.entries()) {
      if (sess.status === 'pending' && now >= sess.expiresAtMs) {
        sess.status = 'expired';
        if (this.codeHashIndex.get(sess.codeHash) === id) {
          this.codeHashIndex.delete(sess.codeHash);
        }
      }
      if (
        sess.status === 'awaiting_exchange' &&
        typeof sess.exchangeExpiresAtMs === 'number' &&
        now >= sess.exchangeExpiresAtMs
      ) {
        sess.status = 'expired';
        sess.customToken = null;
        sess.exchangeCodePending = null;
        sess.exchangeCodeHash = undefined;
      }
      // Keep terminal states briefly for clear duplicate/expired error messages, then drop from RAM
      const terminalCutoff = Math.max(sess.expiresAtMs, sess.exchangeExpiresAtMs || 0) + 60 * 1000;
      if (now >= terminalCutoff) {
        this.removeSession(id);
      }
    }
  }

  getActiveSessionCount(): number {
    this.prune();
    let count = 0;
    for (const sess of this.sessions.values()) {
      if (sess.status === 'pending' || sess.status === 'processing') {
        count += 1;
      }
    }
    return count;
  }

  createSession(params: {
    userAgent: string;
    requestedOs?: unknown;
    requestedName?: unknown;
    requestedDeviceId?: unknown;
    previousPairId?: unknown;
    previousNonce?: unknown;
  }): CreatePairingResult {
    this.prune();

    // Immediately cancel previous QR session if caller is refreshing or regenerating
    if (
      typeof params.previousPairId === 'string' &&
      typeof params.previousNonce === 'string' &&
      params.previousPairId.trim() &&
      params.previousNonce.trim()
    ) {
      this.cancelSession(params.previousPairId.trim(), params.previousNonce.trim());
    }

    const { deviceName, osType, browserName } = detectFriendlyDeviceMeta(
      params.userAgent,
      params.requestedOs,
      params.requestedName
    );
    const cleanRequestedDeviceId =
      typeof params.requestedDeviceId === 'string' &&
      /^[a-zA-Z0-9_-]{6,64}$/.test(params.requestedDeviceId.trim())
        ? params.requestedDeviceId.trim()
        : undefined;

    const pairId = crypto.randomBytes(16).toString('base64url');
    const nonce = crypto.randomBytes(24).toString('base64url');
    const rawCode = generateSecurePairingCode();
    const nonceHash = sha256Hex(nonce);
    let codeHash = sha256Hex(rawCode);
    let attempts = 0;
    while (this.codeHashIndex.has(codeHash) && attempts < 5) {
      attempts += 1;
      codeHash = sha256Hex(generateSecurePairingCode());
    }

    const now = this.nowFn();
    const expiresAtMs = now + this.ttlMs;

    const record: PairingSessionInternal = {
      pairId,
      nonceHash,
      codeHash,
      requestedDeviceId: cleanRequestedDeviceId,
      deviceName,
      osType,
      browserName,
      status: 'pending',
      createdAtMs: now,
      expiresAtMs,
    };

    this.sessions.set(pairId, record);
    this.codeHashIndex.set(codeHash, pairId);

    return {
      pairId,
      nonce,
      pairingCode: formatPairingCodeDisplay(rawCode),
      deviceName,
      osType,
      browserName,
      serverNowMs: now,
      expiresAtMs,
      ttlSeconds: Math.round(this.ttlMs / 1000) || DEVICE_PAIRING_TTL_SECONDS,
    };
  }

  cancelSession(pairId: string, nonce: string): { ok: boolean; cancelled: boolean } {
    this.prune();
    const sess = this.sessions.get(String(pairId || '').trim());
    if (!sess || !timingSafeHexMatch(sess.nonceHash, sha256Hex(String(nonce || '').trim()))) {
      return { ok: true, cancelled: false };
    }
    if (sess.status === 'pending' || sess.status === 'processing' || sess.status === 'awaiting_exchange') {
      sess.status = 'cancelled';
      sess.customToken = null;
      sess.exchangeCodePending = null;
      sess.exchangeCodeHash = undefined;
      if (this.codeHashIndex.get(sess.codeHash) === sess.pairId) {
        this.codeHashIndex.delete(sess.codeHash);
      }
      return { ok: true, cancelled: true };
    }
    return { ok: true, cancelled: false };
  }

  private resolveByQrOrCode(input: {
    pairId?: string;
    nonce?: string;
    code?: string;
  }): PairingSessionInternal | null {
    const cleanPairId = typeof input.pairId === 'string' ? input.pairId.trim() : '';
    const cleanNonce = typeof input.nonce === 'string' ? input.nonce.trim() : '';
    if (cleanPairId && cleanNonce) {
      const sess = this.sessions.get(cleanPairId);
      if (!sess) return null;
      if (!timingSafeHexMatch(sess.nonceHash, sha256Hex(cleanNonce))) return null;
      return sess;
    }

    const cleanCode = typeof input.code === 'string' ? normalizePairingCode(input.code) : '';
    if (cleanCode.length === 8) {
      const targetCodeHash = sha256Hex(cleanCode);
      const pairId = this.codeHashIndex.get(targetCodeHash);
      if (!pairId) return null;
      const sess = this.sessions.get(pairId);
      if (!sess) return null;
      if (!timingSafeHexMatch(sess.codeHash, targetCodeHash)) return null;
      return sess;
    }

    return null;
  }

  private validatePendingAtomically(sess: PairingSessionInternal | null): PairingErrorResult | null {
    if (!sess) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'NOT_FOUND',
        error: 'QR code or pairing code is invalid or no longer active.',
      };
    }

    const now = this.nowFn();
    if (sess.status === 'cancelled') {
      return {
        ok: false,
        httpStatus: 410,
        code: 'CANCELLED',
        error: 'This QR session was cancelled because a newer QR code was generated.',
      };
    }
    if (sess.status === 'expired' || (sess.status === 'pending' && now >= sess.expiresAtMs)) {
      sess.status = 'expired';
      if (this.codeHashIndex.get(sess.codeHash) === sess.pairId) {
        this.codeHashIndex.delete(sess.codeHash);
      }
      return {
        ok: false,
        httpStatus: 410,
        code: 'EXPIRED',
        error: 'QR code has expired (2-minute limit). Scan the fresh QR code on the new device.',
      };
    }
    if (sess.status === 'processing') {
      return {
        ok: false,
        httpStatus: 409,
        code: 'PROCESSING',
        error: 'This QR code is already being processed.',
      };
    }
    if (sess.status !== 'pending') {
      return {
        ok: false,
        httpStatus: 409,
        code: 'ALREADY_USED',
        error: 'This QR code has already been used.',
      };
    }
    return null;
  }

  inspect(input: { pairId?: string; nonce?: string; code?: string }): InspectPairingResult | PairingErrorResult {
    this.prune();
    const sess = this.resolveByQrOrCode(input);
    const err = this.validatePendingAtomically(sess);
    if (err) return err;

    return {
      ok: true,
      pairId: sess!.pairId,
      requestedDeviceId: sess!.requestedDeviceId,
      deviceName: sess!.deviceName,
      osType: sess!.osType,
      browserName: sess!.browserName,
      serverNowMs: this.nowFn(),
      expiresAtMs: sess!.expiresAtMs,
      status: 'pending',
    };
  }

  /**
   * Synchronously locks a pending session BEFORE any async token minting so duplicate
   * scans or scan-vs-expiry races cannot both succeed.
   */
  beginDecision(input: {
    pairId?: string;
    nonce?: string;
    code?: string;
  }): { ok: true; session: PairingSessionInternal } | PairingErrorResult {
    this.prune();
    const sess = this.resolveByQrOrCode(input);
    const err = this.validatePendingAtomically(sess);
    if (err) return err;

    // Atomic synchronous lock before any async operation
    sess!.status = 'processing';
    if (this.codeHashIndex.get(sess!.codeHash) === sess!.pairId) {
      this.codeHashIndex.delete(sess!.codeHash);
    }
    return { ok: true, session: sess! };
  }

  rejectLockedSession(session: PairingSessionInternal): void {
    session.status = 'rejected';
    session.customToken = null;
  }

  finalizeApproval(
    session: PairingSessionInternal,
    data: {
      uid: string;
      deviceId: string;
      emailHint: string;
      customToken: string | null;
      customTokenMode: 'custom_token' | 'owner_reauth_required';
      customTokenUnavailableReason?: 'disabled_by_env' | 'iam_sign_blob_error';
    }
  ): { ok: true } | PairingErrorResult {
    // Re-verify synchronously after async work (e.g., cancelled or expired while signing token)
    const now = this.nowFn();
    if (session.status === 'cancelled') {
      session.customToken = null;
      return {
        ok: false,
        httpStatus: 410,
        code: 'CANCELLED',
        error: 'Pairing session was cancelled before completion.',
      };
    }
    if (now >= session.expiresAtMs) {
      session.status = 'expired';
      session.customToken = null;
      return {
        ok: false,
        httpStatus: 410,
        code: 'EXPIRED',
        error: 'QR code expired before approval could complete.',
      };
    }
    if (session.status !== 'processing') {
      session.customToken = null;
      return {
        ok: false,
        httpStatus: 409,
        code: 'ALREADY_USED',
        error: 'This QR code has already been processed.',
      };
    }

    session.status = 'approved';
    session.approvedUid = data.uid;
    session.approvedDeviceId = data.deviceId;
    session.approvedEmailHint = data.emailHint;
    session.customToken = data.customToken;
    session.customTokenMode = data.customTokenMode;
    session.customTokenUnavailableReason = data.customTokenUnavailableReason;
    if (data.customToken && data.customTokenMode === 'custom_token') {
      const exchangeCode = crypto.randomBytes(32).toString('base64url');
      session.exchangeCodeHash = sha256Hex(exchangeCode);
      session.exchangeCodePending = exchangeCode;
      session.exchangeExpiresAtMs = now + PAIRING_EXCHANGE_TTL_MS;
    } else {
      session.exchangeCodeHash = undefined;
      session.exchangeCodePending = null;
      session.exchangeExpiresAtMs = undefined;
    }
    return { ok: true };
  }

  pollStatus(pairId: string, nonce: string): {
    httpStatus: number;
    body: {
      status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
      serverNowMs: number;
      expiresAtMs?: number;
      deviceId?: string;
      deviceName?: string;
      osType?: 'Android' | 'iPhone' | 'Web';
      browserName?: string;
      approvedUid?: string;
      approvedEmailHint?: string;
      exchangeCode?: string | null;
      exchangeExpiresAtMs?: number;
      customTokenMode?: 'custom_token' | 'owner_reauth_required';
      customTokenUnavailableReason?: 'disabled_by_env' | 'iam_sign_blob_error';
      error?: string;
    };
  } {
    this.prune();
    const serverNowMs = this.nowFn();
    const sess = this.sessions.get(String(pairId || '').trim());
    if (!sess || !timingSafeHexMatch(sess.nonceHash, sha256Hex(String(nonce || '').trim()))) {
      return {
        httpStatus: 404,
        body: { status: 'expired', serverNowMs, error: 'Pairing session not found.' },
      };
    }

    if (sess.status === 'cancelled') {
      return {
        httpStatus: 200,
        body: { status: 'cancelled', serverNowMs },
      };
    }

    if (sess.status === 'expired' || (sess.status === 'pending' && serverNowMs >= sess.expiresAtMs)) {
      sess.status = 'expired';
      return {
        httpStatus: 200,
        body: { status: 'expired', serverNowMs },
      };
    }

    if (sess.status === 'pending' || sess.status === 'processing') {
      return {
        httpStatus: 200,
        body: {
          status: 'pending',
          serverNowMs,
          expiresAtMs: sess.expiresAtMs,
        },
      };
    }

    if (sess.status === 'rejected') {
      this.removeSession(sess.pairId);
      return {
        httpStatus: 200,
        body: { status: 'rejected', serverNowMs },
      };
    }

    if (sess.status === 'approved') {
      const hasExchange = Boolean(
        sess.customToken &&
          sess.customTokenMode === 'custom_token' &&
          sess.exchangeCodePending &&
          sess.exchangeCodeHash
      );
      const payload = {
        status: 'approved' as const,
        serverNowMs,
        deviceId: sess.approvedDeviceId,
        deviceName: sess.deviceName,
        osType: sess.osType,
        browserName: sess.browserName,
        approvedUid: sess.approvedUid,
        approvedEmailHint: sess.approvedEmailHint || '',
        exchangeCode: hasExchange ? sess.exchangeCodePending! : null,
        exchangeExpiresAtMs: hasExchange ? sess.exchangeExpiresAtMs : undefined,
        customTokenMode: sess.customTokenMode || 'owner_reauth_required',
        customTokenUnavailableReason: sess.customTokenUnavailableReason,
      };
      // Single-use guarantee: never emit raw customToken on GET, and burn exchangeCodePending immediately
      sess.exchangeCodePending = null;
      if (this.codeHashIndex.get(sess.codeHash) === sess.pairId) {
        this.codeHashIndex.delete(sess.codeHash);
      }
      if (hasExchange) {
        sess.status = 'awaiting_exchange';
      } else {
        sess.status = 'consumed';
        sess.customToken = null;
        sess.exchangeCodeHash = undefined;
      }
      return {
        httpStatus: 200,
        body: payload,
      };
    }

    return {
      httpStatus: 410,
      body: { status: 'expired', serverNowMs, error: 'Pairing token already consumed.' },
    };
  }

  /**
   * Exchanges a single-use short-lived exchangeCode (delivered once on approval poll)
   * over POST for the server-minted Firebase custom token, burning the session atomically.
   */
  exchangeToken(
    pairId: string,
    nonce: string,
    exchangeCode: string
  ):
    | {
        ok: true;
        httpStatus: 200;
        customToken: string;
        deviceId: string;
        deviceName: string;
        osType: 'Android' | 'iPhone' | 'Web';
        browserName: string;
        approvedUid: string;
        approvedEmailHint: string;
      }
    | PairingErrorResult {
    this.prune();
    const cleanPairId = String(pairId || '').trim();
    const cleanNonce = String(nonce || '').trim();
    const cleanExchange = String(exchangeCode || '').trim();
    if (!cleanPairId || !cleanNonce || !cleanExchange) {
      return {
        ok: false,
        httpStatus: 400,
        code: 'INVALID_INPUT',
        error: 'Missing pairing exchange credentials.',
      };
    }

    const sess = this.sessions.get(cleanPairId);
    if (!sess || !timingSafeHexMatch(sess.nonceHash, sha256Hex(cleanNonce))) {
      return {
        ok: false,
        httpStatus: 404,
        code: 'NOT_FOUND',
        error: 'Pairing exchange session not found.',
      };
    }
    if (sess.status === 'cancelled') {
      return {
        ok: false,
        httpStatus: 410,
        code: 'CANCELLED',
        error: 'Pairing session was cancelled.',
      };
    }
    const now = this.nowFn();
    if (
      sess.status === 'expired' ||
      (typeof sess.exchangeExpiresAtMs === 'number' && now >= sess.exchangeExpiresAtMs)
    ) {
      sess.status = 'expired';
      sess.customToken = null;
      sess.exchangeCodeHash = undefined;
      return {
        ok: false,
        httpStatus: 410,
        code: 'EXPIRED',
        error: 'Pairing exchange token expired. Generate a fresh QR code and retry.',
      };
    }
    if (sess.status !== 'awaiting_exchange' || !sess.exchangeCodeHash || !sess.customToken) {
      return {
        ok: false,
        httpStatus: 410,
        code: 'ALREADY_USED',
        error: 'Pairing exchange token has already been used.',
      };
    }
    if (!timingSafeHexMatch(sess.exchangeCodeHash, sha256Hex(cleanExchange))) {
      return {
        ok: false,
        httpStatus: 403,
        code: 'INVALID_INPUT',
        error: 'Invalid pairing exchange code.',
      };
    }

    const customToken = sess.customToken;
    const result = {
      ok: true as const,
      httpStatus: 200 as const,
      customToken,
      deviceId: sess.approvedDeviceId || '',
      deviceName: sess.deviceName,
      osType: sess.osType,
      browserName: sess.browserName,
      approvedUid: sess.approvedUid || '',
      approvedEmailHint: sess.approvedEmailHint || '',
    };

    // Burn permanently — zero replay possible
    sess.status = 'consumed';
    sess.customToken = null;
    sess.exchangeCodePending = null;
    sess.exchangeCodeHash = undefined;
    return result;
  }
}
