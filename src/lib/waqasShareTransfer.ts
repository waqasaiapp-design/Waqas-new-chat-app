import {
  IncomingShareOfferPreview,
  ShareDiscoveredItem,
  ShareManifestFile,
  ShareTransferFileProgress,
  ShareTransferHistoryRecord,
  ShareTransferMode,
  ShareTransferSessionState,
} from '../types/waqasShare';
import { readNativeFileChunkBytes } from './nativeAndroidMediaBridge';
import {
  decodeOfflinePairingInput,
  encodeCompactInviteToken,
  generatePairingCode,
  normalizePairingCode,
  OFFLINE_INVITE_TTL_MS,
} from './nearbyProtocol';
import { persistReceivedShareFile } from './waqasShareGalleryBridge';
import {
  appendShareHistory,
  resolveShareReadableBlob,
  saveShareTransferSessionState,
} from './waqasShareStore';

const WEBRTC_RAW_CHUNK_BYTES = 24 * 1024; // 24 KB raw binary slice -> ~32 KB base64
const ONLINE_RAW_CHUNK_BYTES = 512 * 1024; // 512 KB HTTP chunks for fast cloud transfers
const DC_HIGH_WATER = 256 * 1024;
const DC_LOW_WATER = 64 * 1024;
const BROADCAST_SHARE_CHANNEL = 'waqas-share-offline-pairing-v1';

type ShareWirePacket =
  | {
      kind: 'share-manifest';
      sessionId: string;
      senderName: string;
      senderDevice: string;
      totalFiles: number;
      totalBytes: number;
      files: ShareManifestFile[];
    }
  | {
      kind: 'share-decision';
      sessionId: string;
      accepted: boolean;
      receiverName: string;
    }
  | {
      kind: 'share-file-start';
      sessionId: string;
      fileIndex: number;
      totalChunks: number;
      sha256: string;
    }
  | {
      kind: 'share-file-chunk';
      sessionId: string;
      fileIndex: number;
      chunkIndex: number;
      b64: string;
    }
  | {
      kind: 'share-file-complete';
      sessionId: string;
      fileIndex: number;
      sha256: string;
    }
  | {
      kind: 'share-file-ack';
      sessionId: string;
      fileIndex: number;
      ok: boolean;
      skippedDuplicate?: boolean;
      errorReason?: string;
    }
  | {
      kind: 'share-control';
      sessionId: string;
      action: 'pause' | 'resume' | 'cancel';
    };

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function sha256HexBytes(data: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  // Deterministic lightweight fallback only when subtle crypto unavailable (e.g. non-secure http test)
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < data.length; i += 1) {
    h1 ^= data[i];
    h1 = Math.imul(h1, 16777619);
    h2 ^= data[i] + i;
    h2 = Math.imul(h2, 2246822507);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Memory-safe incremental chunk reader: reads ONLY [offset, offset + length) for one file at a time.
 */
export async function readShareItemChunkBytes(
  item: ShareDiscoveredItem,
  cachedBlob: Blob | null,
  offset: number,
  length: number
): Promise<Uint8Array> {
  if (cachedBlob) {
    const slice = cachedBlob.slice(offset, offset + length);
    return new Uint8Array(await slice.arrayBuffer());
  }
  const nativeSource = item.androidUri || item.androidFilePath;
  if (nativeSource) {
    const bytes = readNativeFileChunkBytes(nativeSource, offset, length);
    if (bytes) return bytes;
  }
  throw new Error(`Cannot read file "${item.fileName}". Permission may have been revoked.`);
}

/**
 * Computes SHA-256 without loading huge files unnecessarily when SubtleCrypto is used on Blob/chunks.
 */
export async function computeShareItemSha256(
  item: ShareDiscoveredItem,
  cachedBlob: Blob | null
): Promise<string> {
  if (item.sha256) return item.sha256;
  if (cachedBlob && cachedBlob.size <= 150 * 1024 * 1024) {
    const bytes = new Uint8Array(await cachedBlob.arrayBuffer());
    return sha256HexBytes(bytes);
  }
  // For very large files (>150MB) or native URIs, hash bounded header+middle+tail+size fingerprint if full RAM read would spike memory
  if (item.sizeBytes > 150 * 1024 * 1024) {
    const sampleSize = 64 * 1024;
    const head = await readShareItemChunkBytes(item, cachedBlob, 0, Math.min(sampleSize, item.sizeBytes));
    const midOff = Math.max(0, Math.floor(item.sizeBytes / 2) - sampleSize / 2);
    const mid = await readShareItemChunkBytes(item, cachedBlob, midOff, Math.min(sampleSize, item.sizeBytes - midOff));
    const tailOff = Math.max(0, item.sizeBytes - sampleSize);
    const tail = await readShareItemChunkBytes(item, cachedBlob, tailOff, Math.min(sampleSize, item.sizeBytes - tailOff));
    const sizeBytes = new TextEncoder().encode(`len:${item.sizeBytes}`);
    const combined = new Uint8Array(head.length + mid.length + tail.length + sizeBytes.length);
    combined.set(head, 0);
    combined.set(mid, head.length);
    combined.set(tail, head.length + mid.length);
    combined.set(sizeBytes, head.length + mid.length + tail.length);
    return sha256HexBytes(combined);
  }

  // Native URI <= 150MB: stitch slices
  const total = item.sizeBytes;
  const out = new Uint8Array(total);
  let pos = 0;
  while (pos < total) {
    const chunk = await readShareItemChunkBytes(item, cachedBlob, pos, Math.min(512 * 1024, total - pos));
    if (chunk.length === 0) break;
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return sha256HexBytes(out);
}

/**
 * Verifies a received Blob against expectedSha256 without copying >150MB blobs into a single Uint8Array.
 * Matches computeShareItemSha256 exactly for both <=150MB (full SHA-256) and >150MB (head+middle+tail+len).
 */
export async function verifyReceivedBlobSha256(
  blob: Blob,
  expectedSha256: string
): Promise<boolean> {
  if (!expectedSha256) return true;
  if (blob.size <= 150 * 1024 * 1024) {
    const actual = await sha256HexBytes(new Uint8Array(await blob.arrayBuffer()));
    return actual === expectedSha256;
  }
  const sampleSize = 64 * 1024;
  const head = new Uint8Array(await blob.slice(0, Math.min(sampleSize, blob.size)).arrayBuffer());
  const midOff = Math.max(0, Math.floor(blob.size / 2) - sampleSize / 2);
  const mid = new Uint8Array(
    await blob.slice(midOff, midOff + Math.min(sampleSize, blob.size - midOff)).arrayBuffer()
  );
  const tailOff = Math.max(0, blob.size - sampleSize);
  const tail = new Uint8Array(
    await blob.slice(tailOff, tailOff + Math.min(sampleSize, blob.size - tailOff)).arrayBuffer()
  );
  const sizeBytes = new TextEncoder().encode(`len:${blob.size}`);
  const combined = new Uint8Array(head.length + mid.length + tail.length + sizeBytes.length);
  combined.set(head, 0);
  combined.set(mid, head.length);
  combined.set(tail, head.length + mid.length);
  combined.set(sizeBytes, head.length + mid.length + tail.length);
  const actual = await sha256HexBytes(combined);
  return actual === expectedSha256;
}

function gatherLocalIceComplete(pc: RTCPeerConnection, timeoutMs = 2400): Promise<void> {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', onState);
      resolve();
    }, timeoutMs);
    const onState = () => {
      if (pc.iceGatheringState === 'complete') {
        window.clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

async function waitForChannelDrain(dc: RTCDataChannel): Promise<void> {
  if (dc.readyState !== 'open') {
    throw new Error('Offline Wi-Fi connection closed.');
  }
  if (dc.bufferedAmount <= DC_HIGH_WATER) return;
  await new Promise<void>((resolve, reject) => {
    dc.bufferedAmountLowThreshold = DC_LOW_WATER;
    let settled = false;
    const cleanup = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
      window.clearTimeout(timer);
    };
    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onLow = () => done();
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Offline Wi-Fi connection dropped during transfer.'));
    };
    const timer = window.setTimeout(() => done(), 220);
    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
  });
}

function decodeWso1QrToken(raw: string): {
  sessionId: string;
  pairingCode: string;
  senderName: string;
  expiresAtMs: number;
} | null {
  if (!raw.startsWith('WSO1:')) return null;
  try {
    let b64 = raw.slice(5).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    const parsed = JSON.parse(atob(b64)) as {
      v?: number;
      s?: string;
      c?: string;
      n?: string;
      e?: number;
    };
    if (!parsed || parsed.v !== 1 || !parsed.s || !parsed.c) return null;
    return {
      sessionId: parsed.s,
      pairingCode: normalizePairingCode(parsed.c),
      senderName: parsed.n || 'WAQAS User',
      expiresAtMs: (parsed.e || 0) * 1000,
    };
  } catch {
    return null;
  }
}

async function getAuthHeaders(): Promise<Record<string, string>> {
  const { auth } = await import('./firebase');
  const user = auth?.currentUser;
  if (!user) {
    throw new Error('Sign in with your WAQAS CHAT account to use Online Share.');
  }
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
  };
}

export class WaqasShareTransferEngine {
  private currentSession: ShareTransferSessionState | null = null;
  private listeners = new Set<(state: ShareTransferSessionState | null) => void>();

  // Active sender/receiver refs
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private bc: BroadcastChannel | null = null;
  private pollTimer: number | null = null;
  private activeHostSecret: string | undefined;
  private activeInviteId: string | undefined;

  private isPaused = false;
  private isCancelled = false;
  private sourceItems: ShareDiscoveredItem[] = [];
  private senderApprovalResolver: ((accepted: boolean) => void) | null = null;
  private ackWaiters = new Map<number, (ack: { ok: boolean; skippedDuplicate?: boolean; errorReason?: string }) => void>();

  // Receiver buffering state (1 active file at a time, freeing previous slices right after persisting)
  private activeReceiveManifest: ShareManifestFile[] = [];
  private activeReceiveMeta: { senderName: string; sessionId: string } | null = null;
  private incomingChunksByFile = new Map<number, { totalChunks: number; sha256: string; chunks: Uint8Array[] }>();

  // Speed measurement
  private speedWindowStartMs = Date.now();
  private speedWindowBytes = 0;

  subscribe(fn: (state: ShareTransferSessionState | null) => void): () => void {
    this.listeners.add(fn);
    fn(this.currentSession ? { ...this.currentSession } : null);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit() {
    if (this.currentSession) {
      this.currentSession.updatedAtMs = Date.now();
      saveShareTransferSessionState(this.currentSession).catch(() => {});
    }
    const snap = this.currentSession ? { ...this.currentSession, files: [...this.currentSession.files] } : null;
    this.listeners.forEach((fn) => fn(snap));
  }

  private updateSpeed(deltaBytes: number) {
    if (!this.currentSession) return;
    this.speedWindowBytes += deltaBytes;
    const now = Date.now();
    const elapsedMs = now - this.speedWindowStartMs;
    if (elapsedMs >= 400) {
      const speed = Math.round((this.speedWindowBytes / elapsedMs) * 1000);
      this.currentSession.speedBytesPerSec = speed;
      const remaining = Math.max(0, this.currentSession.totalBytes - this.currentSession.transferredBytes);
      this.currentSession.etaSec = speed > 0 ? Math.ceil(remaining / speed) : 0;
      if (elapsedMs >= 2500) {
        this.speedWindowStartMs = now;
        this.speedWindowBytes = 0;
      }
    }
  }

  private cleanupConnections() {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    try {
      this.dc?.close();
    } catch {
      // ignore
    }
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    try {
      this.bc?.close();
    } catch {
      // ignore
    }
    this.dc = null;
    this.pc = null;
    this.bc = null;
    this.senderApprovalResolver = null;
    this.ackWaiters.clear();
    this.incomingChunksByFile.clear();
  }

  private attachPeerDisconnectionHandlers(pc: RTCPeerConnection) {
    const handleDrop = () => {
      if (this.isCancelled) return;
      const s = this.currentSession;
      if (!s) return;
      if (
        s.status === 'transferring' ||
        s.status === 'paused' ||
        s.status === 'awaiting-approval'
      ) {
        let newFailures = 0;
        for (const f of s.files) {
          if (f.status === 'transferring' || f.status === 'queued' || f.status === 'paused') {
            f.status = 'failed';
            f.errorReason = 'Wi-Fi / Hotspot connection dropped.';
            newFailures += 1;
          }
        }
        s.failedFiles = s.files.filter((f) => f.status === 'failed').length;
        if (newFailures > 0 || s.failedFiles > 0) {
          s.status = 'failed';
          s.errorMessage = 'Wi-Fi / Hotspot connection interrupted. Tap Retry Failed or reconnect.';
          s.speedBytesPerSec = 0;
          s.etaSec = 0;
          s.completedAtMs = Date.now();
          this.emit();
          this.recordHistoryIfTerminal();
        }
      }
    };

    pc.onconnectionstatechange = () => {
      if (
        pc.connectionState === 'failed' ||
        pc.connectionState === 'disconnected' ||
        pc.connectionState === 'closed'
      ) {
        handleDrop();
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        handleDrop();
      }
    };
  }

  private async recordHistoryIfTerminal() {
    const s = this.currentSession;
    if (!s) return;
    const terminalStatus: ShareTransferHistoryRecord['status'] =
      s.status === 'cancelled'
        ? 'cancelled'
        : s.status === 'rejected'
          ? 'rejected'
          : s.failedFiles > 0 && s.completedFiles > 0
            ? 'partial'
            : s.failedFiles > 0
              ? 'failed'
              : 'completed';

    await appendShareHistory({
      id: `shist_${s.sessionId}`,
      direction: s.direction,
      mode: s.mode,
      peerName: s.peerName || 'Nearby Peer',
      startedAtMs: s.startedAtMs,
      completedAtMs: s.completedAtMs || Date.now(),
      totalFiles: s.totalFiles,
      completedFiles: s.completedFiles,
      failedFiles: s.failedFiles,
      totalBytes: s.totalBytes,
      transferredBytes: s.transferredBytes,
      status: terminalStatus,
      fileNamesPreview: s.files.slice(0, 4).map((f) => f.fileName),
    }).catch(() => {});
  }

  private initBroadcastPairing(params: {
    inviteId: string;
    pairingCode: string;
    senderName: string;
    offerSdp: RTCSessionDescriptionInit;
    expiresAt: number;
    onAccepted: (receiverName: string, answerSdp: RTCSessionDescriptionInit) => void;
  }) {
    if (typeof BroadcastChannel === 'undefined') return;
    try {
      this.bc?.close();
      const bc = new BroadcastChannel(BROADCAST_SHARE_CHANNEL);
      bc.onmessage = (ev) => {
        const msg = ev.data as {
          type?: string;
          nonce?: string;
          pairingCode?: string;
          inviteId?: string;
          receiverName?: string;
          answerSdp?: RTCSessionDescriptionInit;
        };
        if (!msg) return;
        const match =
          (msg.pairingCode && normalizePairingCode(msg.pairingCode) === params.pairingCode) ||
          (msg.inviteId && msg.inviteId === params.inviteId);
        if (!match) return;

        if (msg.type === 'resolve-request') {
          bc.postMessage({
            type: 'resolve-response',
            nonce: msg.nonce,
            ok: true,
            inviteId: params.inviteId,
            pairingCode: params.pairingCode,
            senderName: params.senderName,
            offerSdp: params.offerSdp,
            expiresAt: params.expiresAt,
          });
        } else if (msg.type === 'accept-request' && msg.answerSdp) {
          bc.postMessage({
            type: 'accept-ack',
            nonce: msg.nonce,
            ok: true,
          });
          params.onAccepted(msg.receiverName || 'Local Device', msg.answerSdp);
        }
      };
      this.bc = bc;
    } catch {
      // ignore
    }
  }

  /**
   * SENDER WORKFLOW:
   * Builds manifest from bulk-selected items, generates compact QR + 8-digit pairing code,
   * waits for receiver preview approval, then streams files chunk-by-chunk.
   */
  async startSendSession(params: {
    items: ShareDiscoveredItem[];
    mode: ShareTransferMode;
    senderName: string;
    senderDevice?: string;
  }): Promise<ShareTransferSessionState> {
    this.cleanupConnections();
    this.isPaused = false;
    this.isCancelled = false;

    const shareable = params.items.filter((it) => it.canShareBinary);
    if (shareable.length === 0) {
      throw new Error(
        'None of the selected items can be read for transfer (e.g. split APKs or ungranted folders).'
      );
    }

    this.sourceItems = shareable;
    const totalBytes = shareable.reduce((acc, it) => acc + (it.sizeBytes || 0), 0);
    const sessionId = `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const pairingCode = generatePairingCode(8);
    const senderDevice = params.senderDevice || (navigator.userAgent.includes('Android') ? 'Android Phone' : 'Web Browser');

    const filesProgress: ShareTransferFileProgress[] = shareable.map((it, idx) => ({
      fileIndex: idx,
      itemId: it.id,
      fileName: it.fileName,
      kind: it.kind,
      sizeBytes: it.sizeBytes,
      bytesTransferred: 0,
      status: 'queued',
    }));

    this.currentSession = {
      sessionId,
      direction: 'send',
      mode: params.mode,
      pairingCode,
      qrPayload: '',
      peerName: 'Waiting for receiver...',
      status: 'creating',
      startedAtMs: Date.now(),
      updatedAtMs: Date.now(),
      totalFiles: shareable.length,
      completedFiles: 0,
      failedFiles: 0,
      totalBytes,
      transferredBytes: 0,
      speedBytesPerSec: 0,
      etaSec: 0,
      files: filesProgress,
    };
    this.emit();

    const manifest: ShareManifestFile[] = shareable.map((it, idx) => ({
      fileIndex: idx,
      itemId: it.id,
      fileName: it.fileName,
      kind: it.kind,
      subcategory: it.subcategory,
      folderName: it.folderName,
      sizeBytes: it.sizeBytes,
      mimeType: it.mimeType,
      sha256: it.sha256 || '',
      packageName: it.packageName,
    }));

    if (params.mode === 'online') {
      const headers = await getAuthHeaders();
      const resp = await fetch('/api/share/online/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          pairingCode,
          senderName: params.senderName,
          senderDevice,
          files: manifest,
        }),
      });
      const json = await resp.json();
      if (!resp.ok) {
        throw new Error(json?.error || 'Could not start online WAQAS SHARE session.');
      }

      if (this.currentSession) {
        this.currentSession.sessionId = json.sessionId;
        this.currentSession.qrPayload = json.qrToken;
        this.currentSession.status = 'waiting-peer';
        this.emit();
      }

      this.pollOnlineSenderLoop(json.sessionId, manifest);
      return { ...this.currentSession! };
    }

    // OFFLINE Mode: Local Wi-Fi / Hotspot WebRTC + LAN Signaling + BroadcastChannel
    const inviteId = `shinv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.activeInviteId = inviteId;
    const expiresAt = Date.now() + OFFLINE_INVITE_TTL_MS;

    const pc = new RTCPeerConnection({ iceServers: [] });
    const dc = pc.createDataChannel('waqas-share-bulk', { ordered: true });
    this.pc = pc;
    this.dc = dc;
    this.attachPeerDisconnectionHandlers(pc);

    this.wireSenderDataChannel(dc, sessionId, params.senderName, senderDevice, manifest, totalBytes);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await gatherLocalIceComplete(pc);

    const offerSdp: RTCSessionDescriptionInit = {
      type: pc.localDescription!.type,
      sdp: pc.localDescription!.sdp,
    };

    let hostOrigin: string | undefined;
    try {
      const resp = await fetch('/api/nearby/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inviteId,
          pairingCode,
          hostIdentity: {
            peerId: `share_${sessionId}`,
            deviceName: senderDevice,
            username: 'waqas_share',
            displayName: params.senderName,
            platform: 'web',
          },
          offerSdp,
          expiresAt,
        }),
      });
      if (resp.ok) {
        const json = (await resp.json()) as { hostSecret?: string; lanUrls?: string[] };
        this.activeHostSecret = json.hostSecret;
        if (Array.isArray(json.lanUrls) && json.lanUrls.length > 0) {
          hostOrigin = json.lanUrls[0];
        }
      }
    } catch {
      // BroadcastChannel still active locally
    }

    const qrPayload = encodeCompactInviteToken({
      v: 2,
      inviteId,
      pairingCode,
      hostName: params.senderName,
      hostOrigin,
      expiresAt,
    });

    const handleAcceptedAnswer = async (receiverName: string, answerSdp: RTCSessionDescriptionInit) => {
      if (!this.pc || this.pc.signalingState === 'closed') return;
      if (this.currentSession) {
        this.currentSession.peerName = receiverName;
        this.currentSession.status = 'awaiting-approval';
        this.emit();
      }
      if (this.pollTimer !== null) {
        window.clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      await this.pc.setRemoteDescription(answerSdp).catch(() => {});
    };

    this.initBroadcastPairing({
      inviteId,
      pairingCode,
      senderName: params.senderName,
      offerSdp,
      expiresAt,
      onAccepted: (rName, answer) => {
        handleAcceptedAnswer(rName, answer).catch(() => {});
      },
    });

    if (this.activeHostSecret) {
      this.pollTimer = window.setInterval(async () => {
        if (!this.activeHostSecret || !this.activeInviteId) return;
        try {
          const r = await fetch(
            `/api/nearby/invite/poll/${encodeURIComponent(this.activeInviteId)}?hostSecret=${encodeURIComponent(
              this.activeHostSecret
            )}`
          );
          if (!r.ok) return;
          const d = (await r.json()) as {
            status?: string;
            responderIdentity?: { displayName?: string };
            answerSdp?: RTCSessionDescriptionInit;
          };
          if (d.status === 'accepted' && d.answerSdp) {
            await handleAcceptedAnswer(d.responderIdentity?.displayName || 'Receiver', d.answerSdp);
          } else if (d.status === 'rejected' && this.currentSession) {
            this.currentSession.status = 'rejected';
            this.emit();
            this.cleanupConnections();
          }
        } catch {
          // ignore transient poll error
        }
      }, 1100);
    }

    if (this.currentSession) {
      this.currentSession.qrPayload = qrPayload;
      this.currentSession.status = 'waiting-peer';
      this.emit();
    }

    return { ...this.currentSession! };
  }

  private wireSenderDataChannel(
    dc: RTCDataChannel,
    sessionId: string,
    senderName: string,
    senderDevice: string,
    manifest: ShareManifestFile[],
    totalBytes: number
  ) {
    dc.onopen = () => {
      const packet: ShareWirePacket = {
        kind: 'share-manifest',
        sessionId,
        senderName,
        senderDevice,
        totalFiles: manifest.length,
        totalBytes,
        files: manifest,
      };
      dc.send(JSON.stringify(packet));
      if (this.currentSession) {
        this.currentSession.status = 'awaiting-approval';
        this.emit();
      }
    };

    dc.onmessage = (ev) => {
      try {
        const pkt = JSON.parse(String(ev.data)) as ShareWirePacket;
        if (pkt.kind === 'share-decision') {
          if (this.currentSession) {
            this.currentSession.peerName = pkt.receiverName || this.currentSession.peerName;
          }
          if (pkt.accepted) {
            this.senderApprovalResolver?.(true);
            this.streamFilesOffline(dc).catch(() => {});
          } else {
            this.senderApprovalResolver?.(false);
            if (this.currentSession) {
              this.currentSession.status = 'rejected';
              this.currentSession.completedAtMs = Date.now();
              this.emit();
              this.recordHistoryIfTerminal();
            }
            this.cleanupConnections();
          }
        } else if (pkt.kind === 'share-file-ack') {
          const waiter = this.ackWaiters.get(pkt.fileIndex);
          if (waiter) {
            this.ackWaiters.delete(pkt.fileIndex);
            waiter({
              ok: pkt.ok,
              skippedDuplicate: pkt.skippedDuplicate,
              errorReason: pkt.errorReason,
            });
          }
        } else if (pkt.kind === 'share-control') {
          if (pkt.action === 'pause') this.pauseTransfer(false);
          if (pkt.action === 'resume') this.resumeTransfer(false);
          if (pkt.action === 'cancel') this.cancelTransfer();
        }
      } catch {
        // ignore malformed packet
      }
    };
  }

  private async streamFilesOffline(dc: RTCDataChannel) {
    if (!this.currentSession) return;
    const sessionId = this.currentSession.sessionId;
    this.currentSession.status = 'transferring';
    this.speedWindowStartMs = Date.now();
    this.speedWindowBytes = 0;
    this.emit();

    for (let i = 0; i < this.sourceItems.length; i += 1) {
      if (this.isCancelled) break;
      const item = this.sourceItems[i];
      const fileState = this.currentSession.files[i];
      if (!fileState || fileState.status === 'completed' || fileState.status === 'skipped-duplicate') {
        continue;
      }

      try {
        while (this.isPaused && !this.isCancelled) {
          await new Promise((r) => setTimeout(r, 200));
        }
        if (this.isCancelled) break;

        fileState.status = 'transferring';
        this.emit();

        const blob = await resolveShareReadableBlob(item);
        const sha256 = await computeShareItemSha256(item, blob);
        const totalSize = blob ? blob.size : item.sizeBytes;
        const totalChunks = Math.max(1, Math.ceil(totalSize / WEBRTC_RAW_CHUNK_BYTES));

        dc.send(
          JSON.stringify({
            kind: 'share-file-start',
            sessionId,
            fileIndex: i,
            totalChunks,
            sha256,
          } satisfies ShareWirePacket)
        );

        let offset = 0;
        for (let c = 0; c < totalChunks; c += 1) {
          while (this.isPaused && !this.isCancelled) {
            await new Promise((r) => setTimeout(r, 200));
          }
          if (this.isCancelled) break;

          await waitForChannelDrain(dc);
          const sliceBytes =
            totalSize === 0
              ? new Uint8Array(0)
              : await readShareItemChunkBytes(
                  item,
                  blob,
                  offset,
                  Math.min(WEBRTC_RAW_CHUNK_BYTES, totalSize - offset)
                );
          offset += sliceBytes.length;

          dc.send(
            JSON.stringify({
              kind: 'share-file-chunk',
              sessionId,
              fileIndex: i,
              chunkIndex: c,
              b64: uint8ToBase64(sliceBytes),
            } satisfies ShareWirePacket)
          );

          fileState.bytesTransferred = offset;
          this.currentSession.transferredBytes += sliceBytes.length;
          this.updateSpeed(sliceBytes.length);
          if (c % 6 === 0 || c === totalChunks - 1) {
            this.emit();
          }
        }

        if (this.isCancelled) {
          fileState.status = 'cancelled';
          break;
        }

        const ackPromise = new Promise<{ ok: boolean; skippedDuplicate?: boolean; errorReason?: string }>((resolve) => {
          const timer = window.setTimeout(() => {
            this.ackWaiters.delete(i);
            resolve({ ok: true });
          }, 15000);
          this.ackWaiters.set(i, (res) => {
            window.clearTimeout(timer);
            resolve(res);
          });
        });

        dc.send(
          JSON.stringify({
            kind: 'share-file-complete',
            sessionId,
            fileIndex: i,
            sha256,
          } satisfies ShareWirePacket)
        );

        const ack = await ackPromise;
        if (ack.ok) {
          fileState.status = ack.skippedDuplicate ? 'skipped-duplicate' : 'completed';
          fileState.sha256Verified = true;
          this.currentSession.completedFiles += 1;
        } else {
          fileState.status = 'failed';
          fileState.errorReason = ack.errorReason || 'Integrity check failed on receiver.';
          this.currentSession.failedFiles += 1;
        }
      } catch (err) {
        fileState.status = 'failed';
        fileState.errorReason = err instanceof Error ? err.message : 'File transfer failed.';
        this.currentSession.failedFiles += 1;
      }
      this.emit();
    }

    if (this.currentSession) {
      this.currentSession.status = this.isCancelled
        ? 'cancelled'
        : this.currentSession.failedFiles > 0 && this.currentSession.completedFiles === 0
          ? 'failed'
          : 'completed';
      this.currentSession.completedAtMs = Date.now();
      this.currentSession.speedBytesPerSec = 0;
      this.currentSession.etaSec = 0;
      this.emit();
      await this.recordHistoryIfTerminal();
    }
  }

  private pollOnlineSenderLoop(sessionId: string, _manifest: ShareManifestFile[]) {
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    this.pollTimer = window.setInterval(async () => {
      try {
        const headers = await getAuthHeaders();
        const resp = await fetch(`/api/share/online/status/${encodeURIComponent(sessionId)}`, { headers });
        if (!resp.ok) return;
        const json = (await resp.json()) as { status?: string; receiverName?: string };
        if (!this.currentSession || this.currentSession.sessionId !== sessionId) return;

        if (json.status === 'accepted') {
          if (this.pollTimer !== null) {
            window.clearInterval(this.pollTimer);
            this.pollTimer = null;
          }
          this.currentSession.peerName = json.receiverName || 'Online Peer';
          this.streamFilesOnlineSender(sessionId).catch(() => {});
        } else if (json.status === 'rejected' || json.status === 'cancelled') {
          if (this.pollTimer !== null) {
            window.clearInterval(this.pollTimer);
            this.pollTimer = null;
          }
          this.currentSession.status = json.status === 'rejected' ? 'rejected' : 'cancelled';
          this.currentSession.completedAtMs = Date.now();
          this.emit();
          await this.recordHistoryIfTerminal();
        }
      } catch {
        // ignore transient network hiccup
      }
    }, 1200);
  }

  private async streamFilesOnlineSender(sessionId: string) {
    if (!this.currentSession) return;
    this.currentSession.status = 'transferring';
    this.speedWindowStartMs = Date.now();
    this.speedWindowBytes = 0;
    this.emit();

    const headers = await getAuthHeaders();

    for (let i = 0; i < this.sourceItems.length; i += 1) {
      if (this.isCancelled) break;
      const item = this.sourceItems[i];
      const fileState = this.currentSession.files[i];
      if (!fileState || fileState.status === 'completed') continue;

      try {
        while (this.isPaused && !this.isCancelled) {
          await new Promise((r) => setTimeout(r, 200));
        }
        if (this.isCancelled) break;

        fileState.status = 'transferring';
        this.emit();

        const blob = await resolveShareReadableBlob(item);
        const sha256 = await computeShareItemSha256(item, blob);
        const totalSize = blob ? blob.size : item.sizeBytes;
        const totalChunks = Math.max(1, Math.ceil(totalSize / ONLINE_RAW_CHUNK_BYTES));

        let offset = 0;
        for (let c = 0; c < totalChunks; c += 1) {
          while (this.isPaused && !this.isCancelled) {
            await new Promise((r) => setTimeout(r, 200));
          }
          if (this.isCancelled) break;

          const sliceBytes =
            totalSize === 0
              ? new Uint8Array(0)
              : await readShareItemChunkBytes(
                  item,
                  blob,
                  offset,
                  Math.min(ONLINE_RAW_CHUNK_BYTES, totalSize - offset)
                );
          offset += sliceBytes.length;

          const putResp = await fetch(
            `/api/share/online/file/${encodeURIComponent(sessionId)}/${i}/chunk/${c}`,
            {
              method: 'PUT',
              headers: {
                ...headers,
                'Content-Type': 'application/octet-stream',
              },
              body: new Blob([sliceBytes.buffer.slice(sliceBytes.byteOffset, sliceBytes.byteOffset + sliceBytes.byteLength) as ArrayBuffer]),
            }
          );
          if (!putResp.ok) {
            throw new Error(`Chunk ${c + 1} upload failed (${putResp.status})`);
          }

          fileState.bytesTransferred = offset;
          this.currentSession.transferredBytes += sliceBytes.length;
          this.updateSpeed(sliceBytes.length);
          this.emit();
        }

        if (this.isCancelled) {
          fileState.status = 'cancelled';
          break;
        }

        const doneResp = await fetch(
          `/api/share/online/file/${encodeURIComponent(sessionId)}/${i}/done`,
          {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ totalChunks, sha256 }),
          }
        );
        if (!doneResp.ok) throw new Error('Failed to finalize uploaded file.');

        fileState.status = 'completed';
        fileState.sha256Verified = true;
        this.currentSession.completedFiles += 1;
      } catch (err) {
        fileState.status = 'failed';
        fileState.errorReason = err instanceof Error ? err.message : 'Upload failed';
        this.currentSession.failedFiles += 1;
      }
      this.emit();
    }

    if (this.currentSession) {
      this.currentSession.status = this.isCancelled
        ? 'cancelled'
        : this.currentSession.failedFiles > 0 && this.currentSession.completedFiles === 0
          ? 'failed'
          : 'completed';
      this.currentSession.completedAtMs = Date.now();
      this.currentSession.speedBytesPerSec = 0;
      this.currentSession.etaSec = 0;
      this.emit();
      await this.recordHistoryIfTerminal();
    }
  }

  /**
   * RECEIVER STEP 1:
   * Resolves a pairing code or QR payload (Offline `WN2:` / Online `WSO1:` / 6-8 digit code)
   * and fetches Sender Name + Incoming File List + Total Size BEFORE accepting.
   */
  async resolveIncomingOffer(
    rawInput: string,
    modeHint?: ShareTransferMode,
    receiverName = 'WAQAS Receiver'
  ): Promise<IncomingShareOfferPreview> {
    const trimmed = rawInput.trim();
    const wso1 = decodeWso1QrToken(trimmed);
    if (wso1 || modeHint === 'online') {
      const headers = await getAuthHeaders();
      const query = wso1
        ? `sessionId=${encodeURIComponent(wso1.sessionId)}&code=${encodeURIComponent(wso1.pairingCode)}`
        : `code=${encodeURIComponent(normalizePairingCode(trimmed))}`;
      const resp = await fetch(`/api/share/online/resolve?${query}`, { headers });
      const json = await resp.json();
      if (!resp.ok) {
        throw new Error(json?.error || 'Could not find online share session.');
      }
      return {
        mode: 'online',
        sessionId: json.sessionId,
        pairingCode: json.pairingCode,
        senderName: json.senderName,
        senderDevice: json.senderDevice,
        totalFiles: json.totalFiles,
        totalBytes: json.totalBytes,
        expiresAtMs: json.expiresAtMs,
        files: json.files || [],
      };
    }

    // Offline resolve: WN2 QR or 6–8 digit code
    const decoded = decodeOfflinePairingInput(trimmed);
    const code = decoded.kind === 'invite-v2' ? decoded.invite.pairingCode : decoded.kind === 'pairing-code' ? decoded.code : '';
    const inviteId = decoded.kind === 'invite-v2' ? decoded.invite.inviteId : '';
    const hostHint = decoded.kind === 'invite-v2' ? decoded.invite.hostOrigin : undefined;

    if (!code && !inviteId) {
      throw new Error('Enter a valid 6–8 digit pairing code or scan a WAQAS SHARE QR.');
    }

    let offerSdp: RTCSessionDescriptionInit | null = null;
    let hostName = 'Nearby Device';
    let expiresAtMs = Date.now() + OFFLINE_INVITE_TTL_MS;
    let resolvedInviteId = inviteId;

    // 1. Try local LAN / Hotspot server
    const candidates = [''];
    if (hostHint && hostHint !== window.location.origin) {
      candidates.push(hostHint);
    }
    for (const base of candidates) {
      try {
        const url = `${base}/api/nearby/invite/resolve?${inviteId ? `inviteId=${encodeURIComponent(inviteId)}&` : ''}code=${encodeURIComponent(code)}`;
        const r = await fetch(url);
        if (r.ok) {
          const d = (await r.json()) as {
            inviteId: string;
            expiresAt: number;
            hostIdentity?: { displayName?: string };
            offerSdp: RTCSessionDescriptionInit;
          };
          offerSdp = d.offerSdp;
          hostName = d.hostIdentity?.displayName || hostName;
          expiresAtMs = d.expiresAt;
          resolvedInviteId = d.inviteId;
          break;
        }
      } catch {
        // try next
      }
    }

    // 2. Fallback to same-browser BroadcastChannel
    if (!offerSdp && typeof BroadcastChannel !== 'undefined') {
      offerSdp = await new Promise<RTCSessionDescriptionInit | null>((resolve) => {
        const bc = new BroadcastChannel(BROADCAST_SHARE_CHANNEL);
        const nonce = Math.random().toString(36).slice(2);
        const timer = window.setTimeout(() => {
          bc.close();
          resolve(null);
        }, 1200);
        bc.onmessage = (ev) => {
          const m = ev.data as {
            type?: string;
            nonce?: string;
            ok?: boolean;
            inviteId?: string;
            senderName?: string;
            offerSdp?: RTCSessionDescriptionInit;
            expiresAt?: number;
          };
          if (m?.type === 'resolve-response' && m.nonce === nonce && m.ok && m.offerSdp) {
            window.clearTimeout(timer);
            hostName = m.senderName || hostName;
            resolvedInviteId = m.inviteId || resolvedInviteId;
            expiresAtMs = m.expiresAt || expiresAtMs;
            bc.close();
            resolve(m.offerSdp);
          }
        };
        bc.postMessage({ type: 'resolve-request', nonce, pairingCode: code, inviteId });
      });
    }

    if (!offerSdp) {
      throw new Error('Offer unavailable. Check Wi-Fi / Hotspot or ask sender to refresh the code.');
    }

    // Connect WebRTC DataChannel temporarily to receive the exact file list manifest for Receiver approval!
    this.cleanupConnections();
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    this.attachPeerDisconnectionHandlers(pc);

    const manifestPromise = new Promise<{
      sessionId: string;
      senderName: string;
      senderDevice: string;
      totalFiles: number;
      totalBytes: number;
      files: ShareManifestFile[];
    }>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        reject(new Error('Timed out waiting for sender file list.'));
      }, 15000);

      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        this.dc = dc;
        this.wireReceiverDataChannel(dc, (manifestMsg) => {
          window.clearTimeout(timeout);
          resolve(manifestMsg);
        });
      };
    });

    await pc.setRemoteDescription(offerSdp);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await gatherLocalIceComplete(pc);

    const answerSdp: RTCSessionDescriptionInit = {
      type: pc.localDescription!.type,
      sdp: pc.localDescription!.sdp,
    };

    let submitted = false;
    for (const base of candidates) {
      try {
        const r = await fetch(`${base}/api/nearby/invite/accept`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            inviteId: resolvedInviteId,
            pairingCode: code,
            peerIdentity: {
              peerId: `share_rcv_${Date.now().toString(36)}`,
              deviceName: 'WAQAS Receiver',
              username: 'receiver',
              displayName: receiverName,
              platform: 'web',
            },
            answerSdp,
          }),
        });
        if (r.ok) {
          submitted = true;
          break;
        }
      } catch {
        // continue
      }
    }

    if (!submitted && typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(BROADCAST_SHARE_CHANNEL);
      bc.postMessage({
        type: 'accept-request',
        nonce: Math.random().toString(36).slice(2),
        pairingCode: code,
        inviteId: resolvedInviteId,
        receiverName,
        answerSdp,
      });
      bc.close();
    }

    const manifest = await manifestPromise;
    return {
      mode: 'offline',
      sessionId: manifest.sessionId,
      pairingCode: code,
      senderName: manifest.senderName || hostName,
      senderDevice: manifest.senderDevice,
      totalFiles: manifest.totalFiles,
      totalBytes: manifest.totalBytes,
      expiresAtMs,
      files: manifest.files,
      inviteId: resolvedInviteId,
    };
  }

  private wireReceiverDataChannel(
    dc: RTCDataChannel,
    onManifest: (m: {
      sessionId: string;
      senderName: string;
      senderDevice: string;
      totalFiles: number;
      totalBytes: number;
      files: ShareManifestFile[];
    }) => void
  ) {
    dc.onmessage = async (ev) => {
      try {
        const pkt = JSON.parse(String(ev.data)) as ShareWirePacket;
        if (pkt.kind === 'share-manifest') {
          this.activeReceiveManifest = pkt.files;
          this.activeReceiveMeta = { senderName: pkt.senderName, sessionId: pkt.sessionId };
          onManifest({
            sessionId: pkt.sessionId,
            senderName: pkt.senderName,
            senderDevice: pkt.senderDevice,
            totalFiles: pkt.totalFiles,
            totalBytes: pkt.totalBytes,
            files: pkt.files,
          });
        } else if (pkt.kind === 'share-file-start') {
          this.incomingChunksByFile.set(pkt.fileIndex, {
            totalChunks: pkt.totalChunks,
            sha256: pkt.sha256,
            chunks: new Array(pkt.totalChunks),
          });
          if (this.currentSession?.files[pkt.fileIndex]) {
            this.currentSession.files[pkt.fileIndex].status = 'transferring';
            this.emit();
          }
        } else if (pkt.kind === 'share-file-chunk') {
          const buf = this.incomingChunksByFile.get(pkt.fileIndex);
          if (!buf || !this.currentSession) return;
          const bytes = base64ToUint8(pkt.b64);
          buf.chunks[pkt.chunkIndex] = bytes;
          const fs = this.currentSession.files[pkt.fileIndex];
          if (fs) {
            fs.bytesTransferred += bytes.length;
          }
          this.currentSession.transferredBytes += bytes.length;
          this.updateSpeed(bytes.length);
          if (pkt.chunkIndex % 6 === 0 || pkt.chunkIndex === buf.totalChunks - 1) {
            this.emit();
          }
        } else if (pkt.kind === 'share-file-complete') {
          const buf = this.incomingChunksByFile.get(pkt.fileIndex);
          const meta = this.activeReceiveManifest[pkt.fileIndex];
          if (!buf || !meta || !this.currentSession) return;

          const parts = buf.chunks.filter((c): c is Uint8Array => Boolean(c));
          const blob = new Blob(parts as BlobPart[], { type: meta.mimeType });
          buf.chunks.length = 0;
          this.incomingChunksByFile.delete(pkt.fileIndex);

          const integrityOk = await verifyReceivedBlobSha256(blob, pkt.sha256);

          if (!integrityOk) {
            dc.send(
              JSON.stringify({
                kind: 'share-file-ack',
                sessionId: pkt.sessionId,
                fileIndex: pkt.fileIndex,
                ok: false,
                errorReason: 'SHA-256 verification failed.',
              } satisfies ShareWirePacket)
            );
            const fs = this.currentSession.files[pkt.fileIndex];
            if (fs) {
              fs.status = 'failed';
              fs.errorReason = 'SHA-256 mismatch';
            }
            this.currentSession.failedFiles += 1;
            this.emit();
          } else {
            const saved = await persistReceivedShareFile({
              fileName: meta.fileName,
              mimeType: meta.mimeType,
              kind: meta.kind,
              subcategory: meta.subcategory,
              blob,
              sha256: pkt.sha256,
              senderName: this.activeReceiveMeta?.senderName || 'Sender',
              transferId: pkt.sessionId,
            });
            dc.send(
              JSON.stringify({
                kind: 'share-file-ack',
                sessionId: pkt.sessionId,
                fileIndex: pkt.fileIndex,
                ok: true,
                skippedDuplicate: saved.duplicate,
              } satisfies ShareWirePacket)
            );
            const fs = this.currentSession.files[pkt.fileIndex];
            if (fs) {
              fs.status = saved.duplicate ? 'skipped-duplicate' : 'completed';
              fs.sha256Verified = true;
            }
            this.currentSession.completedFiles += 1;
            if (
              this.currentSession.completedFiles + this.currentSession.failedFiles >=
              this.currentSession.totalFiles
            ) {
              this.currentSession.status =
                this.currentSession.failedFiles > 0 && this.currentSession.completedFiles === 0
                  ? 'failed'
                  : 'completed';
              this.currentSession.completedAtMs = Date.now();
              this.currentSession.speedBytesPerSec = 0;
              this.currentSession.etaSec = 0;
              await this.recordHistoryIfTerminal();
            }
            this.emit();
          }
        } else if (pkt.kind === 'share-control') {
          if (pkt.action === 'pause') this.pauseTransfer(false);
          if (pkt.action === 'resume') this.resumeTransfer(false);
          if (pkt.action === 'cancel') this.cancelTransfer();
        }
      } catch {
        // ignore
      }
    };
  }

  /**
   * RECEIVER STEP 2:
   * Receiver taps Accept after inspecting the file list & total size.
   */
  async acceptIncomingOffer(
    preview: IncomingShareOfferPreview,
    receiverName = 'WAQAS Receiver'
  ): Promise<ShareTransferSessionState> {
    this.isPaused = false;
    this.isCancelled = false;

    const filesProgress: ShareTransferFileProgress[] = preview.files.map((f) => ({
      fileIndex: f.fileIndex,
      itemId: f.itemId,
      fileName: f.fileName,
      kind: f.kind,
      sizeBytes: f.sizeBytes,
      bytesTransferred: 0,
      status: 'queued',
    }));

    this.currentSession = {
      sessionId: preview.sessionId,
      direction: 'receive',
      mode: preview.mode,
      pairingCode: preview.pairingCode,
      qrPayload: '',
      peerName: preview.senderName,
      status: 'transferring',
      startedAtMs: Date.now(),
      updatedAtMs: Date.now(),
      totalFiles: preview.totalFiles,
      completedFiles: 0,
      failedFiles: 0,
      totalBytes: preview.totalBytes,
      transferredBytes: 0,
      speedBytesPerSec: 0,
      etaSec: 0,
      files: filesProgress,
    };
    this.speedWindowStartMs = Date.now();
    this.speedWindowBytes = 0;
    this.emit();

    if (preview.mode === 'offline') {
      if (!this.dc || this.dc.readyState !== 'open') {
        throw new Error('Offline P2P channel closed before approval.');
      }
      this.dc.send(
        JSON.stringify({
          kind: 'share-decision',
          sessionId: preview.sessionId,
          accepted: true,
          receiverName,
        } satisfies ShareWirePacket)
      );
      return { ...this.currentSession };
    }

    // ONLINE mode accept & stream-download chunks as sender finishes each file
    const headers = await getAuthHeaders();
    const resp = await fetch('/api/share/online/decision', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: preview.sessionId,
        decision: 'accept',
        receiverName,
      }),
    });
    if (!resp.ok) {
      const errJson = await resp.json().catch(() => ({}));
      throw new Error(errJson?.error || 'Failed to accept online share session.');
    }

    this.downloadOnlineFilesLoop(preview).catch(() => {});
    return { ...this.currentSession };
  }

  private async downloadOnlineFilesLoop(preview: IncomingShareOfferPreview) {
    if (!this.currentSession) return;
    const headers = await getAuthHeaders();
    const completedIndices = new Set<number>();

    while (
      !this.isCancelled &&
      completedIndices.size < preview.files.length &&
      this.currentSession?.sessionId === preview.sessionId
    ) {
      while (this.isPaused && !this.isCancelled) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (this.isCancelled) break;

      const statusResp = await fetch(
        `/api/share/online/status/${encodeURIComponent(preview.sessionId)}`,
        { headers }
      );
      if (!statusResp.ok) break;
      const statusData = (await statusResp.json()) as {
        status?: string;
        files?: Array<{
          fileIndex: number;
          totalChunks: number;
          uploadedCount: number;
          uploadCompleted: boolean;
          sha256: string;
        }>;
      };
      if (statusData.status === 'cancelled') {
        this.currentSession.status = 'cancelled';
        this.emit();
        break;
      }

      const readyFiles = (statusData.files || []).filter(
        (f) => f.uploadCompleted && !completedIndices.has(f.fileIndex)
      );
      if (readyFiles.length === 0) {
        await new Promise((r) => setTimeout(r, 700));
        continue;
      }

      for (const rf of readyFiles) {
        if (this.isCancelled) break;
        const meta = preview.files[rf.fileIndex];
        const fState = this.currentSession.files[rf.fileIndex];
        if (!meta || !fState) continue;

        fState.status = 'transferring';
        this.emit();

        try {
          const partBlobs: Blob[] = [];
          let downloadedBytes = 0;
          for (let c = 0; c < rf.totalChunks; c += 1) {
            while (this.isPaused && !this.isCancelled) {
              await new Promise((r) => setTimeout(r, 200));
            }
            if (this.isCancelled) break;
            const cResp = await fetch(
              `/api/share/online/file/${encodeURIComponent(preview.sessionId)}/${rf.fileIndex}/chunk/${c}`,
              { headers }
            );
            if (!cResp.ok) throw new Error(`Failed to fetch chunk ${c + 1}`);
            const chunkBlob = await cResp.blob();
            partBlobs.push(chunkBlob);
            downloadedBytes += chunkBlob.size;
            fState.bytesTransferred = downloadedBytes;
            this.currentSession.transferredBytes += chunkBlob.size;
            this.updateSpeed(chunkBlob.size);
            this.emit();
          }

          if (this.isCancelled) {
            fState.status = 'cancelled';
            break;
          }

          const finalBlob = new Blob(partBlobs, { type: meta.mimeType });
          const expectedSha = rf.sha256 || meta.sha256 || '';
          const integrityOk = await verifyReceivedBlobSha256(finalBlob, expectedSha);
          if (!integrityOk) {
            throw new Error('SHA-256 integrity mismatch after download.');
          }
          const saved = await persistReceivedShareFile({
            fileName: meta.fileName,
            mimeType: meta.mimeType,
            kind: meta.kind,
            subcategory: meta.subcategory,
            blob: finalBlob,
            sha256: expectedSha,
            senderName: preview.senderName,
            transferId: preview.sessionId,
          });
          fState.status = saved.duplicate ? 'skipped-duplicate' : 'completed';
          fState.sha256Verified = true;
          this.currentSession.completedFiles += 1;
        } catch (err) {
          fState.status = 'failed';
          fState.errorReason = err instanceof Error ? err.message : 'Download failed.';
          this.currentSession.failedFiles += 1;
        }
        completedIndices.add(rf.fileIndex);
        this.emit();
      }
    }

    if (this.currentSession) {
      this.currentSession.status = this.isCancelled
        ? 'cancelled'
        : this.currentSession.failedFiles > 0 && this.currentSession.completedFiles === 0
          ? 'failed'
          : 'completed';
      this.currentSession.completedAtMs = Date.now();
      this.currentSession.speedBytesPerSec = 0;
      this.currentSession.etaSec = 0;
      this.emit();
      await this.recordHistoryIfTerminal();
    }
  }

  async rejectIncomingOffer(
    preview: IncomingShareOfferPreview,
    receiverName = 'WAQAS Receiver'
  ): Promise<void> {
    if (preview.mode === 'offline') {
      if (this.dc && this.dc.readyState === 'open') {
        this.dc.send(
          JSON.stringify({
            kind: 'share-decision',
            sessionId: preview.sessionId,
            accepted: false,
            receiverName,
          } satisfies ShareWirePacket)
        );
      }
      this.cleanupConnections();
      return;
    }

    const headers = await getAuthHeaders().catch(() => ({}));
    await fetch('/api/share/online/decision', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: preview.sessionId,
        decision: 'reject',
        receiverName,
      }),
    }).catch(() => {});
  }

  pauseTransfer(sendControl = true) {
    this.isPaused = true;
    if (
      sendControl &&
      this.currentSession &&
      this.currentSession.mode === 'offline' &&
      this.dc &&
      this.dc.readyState === 'open'
    ) {
      try {
        this.dc.send(
          JSON.stringify({
            kind: 'share-control',
            sessionId: this.currentSession.sessionId,
            action: 'pause',
          } satisfies ShareWirePacket)
        );
      } catch {
        // ignore
      }
    }
    if (this.currentSession && this.currentSession.status === 'transferring') {
      this.currentSession.status = 'paused';
      this.currentSession.speedBytesPerSec = 0;
      this.emit();
    }
  }

  resumeTransfer(sendControl = true) {
    this.isPaused = false;
    if (
      sendControl &&
      this.currentSession &&
      this.currentSession.mode === 'offline' &&
      this.dc &&
      this.dc.readyState === 'open'
    ) {
      try {
        this.dc.send(
          JSON.stringify({
            kind: 'share-control',
            sessionId: this.currentSession.sessionId,
            action: 'resume',
          } satisfies ShareWirePacket)
        );
      } catch {
        // ignore
      }
    }
    if (this.currentSession && this.currentSession.status === 'paused') {
      this.currentSession.status = 'transferring';
      this.speedWindowStartMs = Date.now();
      this.speedWindowBytes = 0;
      this.emit();
    }
  }

  async cancelTransfer() {
    this.isCancelled = true;
    this.isPaused = false;
    const s = this.currentSession;
    if (!s) return;

    if (s.mode === 'online') {
      const headers = await getAuthHeaders().catch(() => ({}));
      await fetch('/api/share/online/cancel', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: s.sessionId }),
      }).catch(() => {});
    } else if (this.dc && this.dc.readyState === 'open') {
      try {
        this.dc.send(
          JSON.stringify({
            kind: 'share-control',
            sessionId: s.sessionId,
            action: 'cancel',
          } satisfies ShareWirePacket)
        );
      } catch {
        // ignore
      }
    } else if (this.activeInviteId) {
      await fetch('/api/nearby/invite/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inviteId: this.activeInviteId,
          hostSecret: this.activeHostSecret,
        }),
      }).catch(() => {});
    }

    s.status = 'cancelled';
    s.completedAtMs = Date.now();
    s.speedBytesPerSec = 0;
    s.etaSec = 0;
    this.emit();
    await this.recordHistoryIfTerminal();
    this.cleanupConnections();
  }

  async retryFailedFiles(): Promise<void> {
    if (!this.currentSession || this.currentSession.direction !== 'send') return;
    const failedIndices = this.currentSession.files
      .filter((f) => f.status === 'failed' || f.status === 'cancelled')
      .map((f) => f.fileIndex);
    if (failedIndices.length === 0) return;

    this.isCancelled = false;
    this.isPaused = false;
    for (const idx of failedIndices) {
      const f = this.currentSession.files[idx];
      if (f) {
        f.status = 'queued';
        f.bytesTransferred = 0;
        f.errorReason = undefined;
      }
    }
    this.currentSession.failedFiles = 0;

    if (this.currentSession.mode === 'offline' && this.dc?.readyState === 'open') {
      await this.streamFilesOffline(this.dc);
    } else if (this.currentSession.mode === 'online') {
      await this.streamFilesOnlineSender(this.currentSession.sessionId);
    } else {
      throw new Error('Peer connection closed. Start a fresh send session to retry.');
    }
  }

  clearSession() {
    this.cleanupConnections();
    this.currentSession = null;
    this.emit();
  }
}

export const waqasShareEngine = new WaqasShareTransferEngine();
