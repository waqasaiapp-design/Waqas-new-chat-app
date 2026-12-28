import {
  NearbyCallSignalAction,
  NearbyCallType,
  NearbyMessageType,
  NearbyPublicIdentity,
  NearbyTransportMethod,
} from '../types/nearby';
import { decryptDirectMessage, encryptDirectMessage, sha256Hex } from './crypto';

// Shared 128-bit UUIDs for cross-platform Android <-> iPhone BLE GATT WAQAS NEARBY service
export const WAQAS_BLE_SERVICE_UUID = '77617161-7363-6861-742d-6e6561726279-0001'.replace(
  '-6e6561726279-',
  '-6e65-61726279'
);
// Exact valid 8-4-4-4-12 UUID format: 77617161-7363-6861-742d-6e6561720001
export const WAQAS_NEARBY_BLE_SERVICE = '77617161-7363-6861-742d-6e6561720001';
export const WAQAS_NEARBY_BLE_IDENTITY_CHAR = '77617161-7363-6861-742d-6e6561720002';
export const WAQAS_NEARBY_BLE_TX_CHAR = '77617161-7363-6861-742d-6e6561720003';
export const WAQAS_NEARBY_BLE_RX_CHAR = '77617161-7363-6861-742d-6e6561720004';
export const WAQAS_MULTIPEER_SERVICE_TYPE = 'waqas-nearby';

export const WEBRTC_CHUNK_SIZE = 16 * 1024; // 16 KB SCTP-safe frame size for WebRTC DataChannel
export const OFFLINE_STREAM_CHUNK_SIZE = 256 * 1024; // 256 KB logical streaming chunk (RAM-safe for 1 GB)
export const INLINE_DATAURL_THRESHOLD_BYTES = 4 * 1024 * 1024; // Only <= 4 MB use legacy inline DataURL; > 4 MB always stream in 256 KB chunks
export const BLE_CHUNK_SIZE = 160;
export const MAX_NEARBY_FILE_BYTES = 1024 * 1024 * 1024; // 1 GB true streaming offline limit
export const OFFLINE_INVITE_TTL_MS = 2 * 60 * 1000; // 2 minutes
export const MAX_COMPACT_QR_BYTES = 240; // Strictly keeps QR Version <= 7 (far below 2,953 byte QR limit)

// Heartbeat tuning: generous timeout tolerates screen-lock/background throttling without dropping healthy links.
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const HEARTBEAT_MISS_LIMIT = 4;
// After fast initial retries, transition display to "Waiting for Device" and KEEP retrying indefinitely at MAX_RECONNECT_DELAY_MS.
export const FAST_RECONNECT_ATTEMPTS = 6;
export const MAX_RECONNECT_ATTEMPTS = 8; // Retained for backward compatibility; auto-reconnect never permanently gives up.
export const INITIAL_RECONNECT_DELAY_MS = 1_500;
export const MAX_RECONNECT_DELAY_MS = 30_000;

export type NearbyWirePacket =
  | {
      kind: 'identity';
      identity: NearbyPublicIdentity;
      sentAt: number;
    }
  | {
      kind: 'connection-request';
      requestId: string;
      identity: NearbyPublicIdentity;
      transport: NearbyTransportMethod;
      sentAt: number;
    }
  | {
      kind: 'connection-response';
      requestId: string;
      accepted: boolean;
      identity: NearbyPublicIdentity;
      sentAt: number;
    }
  | {
      kind: 'chat-message';
      messageId: string;
      conversationId: string;
      groupName?: string;
      groupMemberIds?: string[];
      senderId: string;
      senderName: string;
      msgType: NearbyMessageType;
      ciphertext?: string;
      iv?: string;
      senderPublicKeyJwk?: string;
      plaintextFallback?: string;
      isEncrypted: boolean;
      timestamp: number;
    }
  | {
      kind: 'media-start';
      transferId: string;
      messageId: string;
      conversationId: string;
      groupName?: string;
      groupMemberIds?: string[];
      senderId: string;
      senderName: string;
      msgType: Exclude<NearbyMessageType, 'text'>;
      mediaName: string;
      mediaMime: string;
      mediaSize: number;
      audioDuration?: number;
      totalChunks: number;
      sha256: string;
      captionCiphertext?: string;
      captionIv?: string;
      senderPublicKeyJwk?: string;
      isEncrypted: boolean;
      timestamp: number;
    }
  | {
      kind: 'media-chunk';
      transferId: string;
      chunkIndex: number;
      data: string; // base64 slice of encrypted or raw payload
    }
  | {
      kind: 'media-complete';
      transferId: string;
    }
  | {
      kind: 'stream-start';
      transferId: string;
      messageId: string;
      conversationId: string;
      groupName?: string;
      groupMemberIds?: string[];
      senderId: string;
      senderName: string;
      msgType: Exclude<NearbyMessageType, 'text'>;
      mediaName: string;
      mediaMime: string;
      mediaSize: number;
      chunkSize: number;
      totalChunks: number;
      isEncrypted: boolean;
      senderPublicKeyJwk?: string;
      timestamp: number;
    }
  | {
      kind: 'stream-chunk-frame';
      transferId: string;
      chunkIndex: number;
      chunkByteLength: number;
      frameIndex: number;
      totalFrames: number;
      /** IV (base64) sent on frameIndex 0 when isEncrypted=true */
      iv?: string;
      /** base64 slice of encrypted or raw 256 KB chunk */
      data: string;
    }
  | {
      kind: 'stream-ack';
      transferId: string;
      chunkIndex: number;
      bytesWritten: number;
    }
  | {
      kind: 'stream-control';
      transferId: string;
      action: 'pause' | 'resume' | 'cancel' | 'retry';
      resumeFromChunk?: number;
    }
  | {
      kind: 'stream-complete';
      transferId: string;
      sha256: string;
      totalBytes: number;
    }
  | {
      kind: 'stream-verified';
      transferId: string;
      messageId: string;
      conversationId: string;
      ok: boolean;
      savedPath?: string;
      error?: string;
    }
  | {
      kind: 'delivery-ack';
      messageId: string;
      conversationId: string;
      receivedAt: number;
    }
  | {
      kind: 'disconnect-notice';
      peerId: string;
      reason: string;
    }
  | {
      kind: 'heartbeat-ping';
      seq: number;
      sentAt: number;
    }
  | {
      kind: 'heartbeat-pong';
      seq: number;
      sentAt: number;
    }
  | {
      kind: 'call-signal';
      callId: string;
      action: NearbyCallSignalAction;
      callType: NearbyCallType;
      sdp?: RTCSessionDescriptionInit;
      candidate?: RTCIceCandidateInit;
      muted?: boolean;
      videoEnabled?: boolean;
      reason?: string;
      sentAt: number;
    };

export interface OfflinePairingTokenPayload {
  v: 1;
  kind: 'offer' | 'answer';
  requestId: string;
  identity: NearbyPublicIdentity;
  sdp: RTCSessionDescriptionInit;
  createdAt: number;
}

export interface CompactOfflineInvitePayload {
  v: 2;
  inviteId: string;
  pairingCode: string;
  hostName: string;
  hostOrigin?: string;
  expiresAt: number;
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUtf8(b64: string): string {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function utf8ToBase64Url(text: string): string {
  return utf8ToBase64(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToUtf8(b64u: string): string {
  let padded = b64u.replace(/-/g, '+').replace(/_/g, '/');
  while (padded.length % 4 !== 0) {
    padded += '=';
  }
  return base64ToUtf8(padded);
}

export function generatePairingCode(digits = 8): string {
  const safeDigits = Math.min(8, Math.max(6, digits));
  const bytes = new Uint32Array(safeDigits);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < safeDigits; i += 1) {
      bytes[i] = Math.floor(Math.random() * 10);
    }
  }
  let code = '';
  for (let i = 0; i < safeDigits; i += 1) {
    // Avoid leading zero so pasted/read numbers never drop a leading zero
    const digit = i === 0 ? (bytes[i] % 9) + 1 : bytes[i] % 10;
    code += String(digit);
  }
  return code;
}

const NEARBY_ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF]/g;
const NEARBY_SMART_DASH_REGEX = /[\u2010-\u2015\u2212]/g;

export function normalizePairingCode(raw: string): string {
  return String(raw || '')
    .replace(NEARBY_ZERO_WIDTH_REGEX, '')
    .replace(NEARBY_SMART_DASH_REGEX, '-')
    .replace(/[\s-]+/g, '')
    .trim();
}

export function formatPairingCode(code: string): string {
  const clean = normalizePairingCode(code);
  if (clean.length === 8) {
    return `${clean.slice(0, 4)} ${clean.slice(4)}`;
  }
  if (clean.length === 6) {
    return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  }
  return clean;
}

export function isValidPairingCode(raw: string): boolean {
  return /^\d{6,8}$/.test(normalizePairingCode(raw));
}

/**
 * Generates a guaranteed ultra-compact QR payload (`WN2:<base64url>`) that contains
 * ONLY invitation reference metadata (never raw WebRTC SDP, public keys, or images).
 * Byte size is strictly enforced <= 240 bytes so QR generation NEVER overflows.
 */
export function encodeCompactInviteToken(payload: CompactOfflineInvitePayload): string {
  const shortName = (payload.hostName || 'WAQAS Device').trim().slice(0, 22);
  const compactObj: {
    v: 2;
    i: string;
    c: string;
    n: string;
    e: number;
    h?: string;
  } = {
    v: 2,
    i: payload.inviteId.slice(0, 24),
    c: normalizePairingCode(payload.pairingCode),
    n: shortName,
    e: Math.floor(payload.expiresAt / 1000),
  };

  if (payload.hostOrigin && payload.hostOrigin.length <= 64) {
    compactObj.h = payload.hostOrigin;
  }

  let token = `WN2:${utf8ToBase64Url(JSON.stringify(compactObj))}`;
  if (token.length > MAX_COMPACT_QR_BYTES && compactObj.h) {
    compactObj.n = shortName.slice(0, 12);
    token = `WN2:${utf8ToBase64Url(JSON.stringify(compactObj))}`;
  }
  if (token.length > MAX_COMPACT_QR_BYTES) {
    delete compactObj.h;
    compactObj.n = shortName.slice(0, 12);
    token = `WN2:${utf8ToBase64Url(JSON.stringify(compactObj))}`;
  }
  if (token.length > MAX_COMPACT_QR_BYTES) {
    throw new Error('Compact invitation metadata exceeded maximum QR byte limit.');
  }
  return token;
}

export function decodeCompactInviteToken(rawToken: string): CompactOfflineInvitePayload {
  const trimmed = rawToken.trim();
  if (!trimmed.startsWith('WN2:')) {
    throw new Error('Invalid compact invitation QR code.');
  }
  const parsed = JSON.parse(base64UrlToUtf8(trimmed.slice(4))) as {
    v?: number;
    i?: string;
    c?: string;
    n?: string;
    e?: number;
    h?: string;
  };
  if (
    !parsed ||
    parsed.v !== 2 ||
    typeof parsed.i !== 'string' ||
    !parsed.i ||
    typeof parsed.c !== 'string' ||
    !isValidPairingCode(parsed.c) ||
    typeof parsed.e !== 'number'
  ) {
    throw new Error('Malformed WAQAS NEARBY pairing QR code.');
  }
  return {
    v: 2,
    inviteId: parsed.i,
    pairingCode: normalizePairingCode(parsed.c),
    hostName: typeof parsed.n === 'string' && parsed.n.trim() ? parsed.n.trim() : 'WAQAS Device',
    hostOrigin: typeof parsed.h === 'string' && parsed.h.trim() ? parsed.h.trim() : undefined,
    expiresAt: parsed.e * 1000,
  };
}

export function encodeOfflinePairingToken(payload: OfflinePairingTokenPayload): string {
  const json = JSON.stringify(payload);
  return `WNC1:${utf8ToBase64(json)}`;
}

export function decodeOfflinePairingToken(rawToken: string): OfflinePairingTokenPayload {
  const trimmed = rawToken.trim();
  if (!trimmed.startsWith('WNC1:')) {
    throw new Error('Invalid WAQAS NEARBY pairing token. Expected WNC1: prefix.');
  }
  const decoded = JSON.parse(base64ToUtf8(trimmed.slice(5))) as OfflinePairingTokenPayload;
  if (
    !decoded ||
    decoded.v !== 1 ||
    (decoded.kind !== 'offer' && decoded.kind !== 'answer') ||
    !decoded.identity?.peerId ||
    !decoded.sdp?.type ||
    !decoded.sdp?.sdp
  ) {
    throw new Error('Malformed WAQAS NEARBY pairing payload.');
  }
  return decoded;
}

export type DecodedPairingInput =
  | { kind: 'invite-v2'; invite: CompactOfflineInvitePayload }
  | { kind: 'pairing-code'; code: string }
  | { kind: 'legacy-wnc1'; payload: OfflinePairingTokenPayload };

export function decodeOfflinePairingInput(rawInput: string): DecodedPairingInput {
  const trimmed = String(rawInput || '').replace(NEARBY_ZERO_WIDTH_REGEX, '').trim();
  if (!trimmed) {
    throw new Error('Enter a pairing code or scan a QR code first.');
  }
  if (trimmed.startsWith('WN2:')) {
    return { kind: 'invite-v2', invite: decodeCompactInviteToken(trimmed) };
  }
  if (trimmed.startsWith('WNC1:')) {
    return { kind: 'legacy-wnc1', payload: decodeOfflinePairingToken(trimmed) };
  }
  if (trimmed.startsWith('{') && trimmed.includes('waqas-device-link')) {
    throw new Error(
      'This is a Linked Devices account QR code. Open Settings → Linked Devices → Link a Device to scan it.'
    );
  }
  const normalized = normalizePairingCode(trimmed);
  if (/^[A-Za-z0-9]{8}$/.test(normalized) && /[A-Za-z]/.test(normalized)) {
    throw new Error(
      'This looks like a Linked Devices account code (contains letters). Use Settings → Linked Devices → Link a Device, or enter the 6–8 digit Offline Pairing code.'
    );
  }
  if (isValidPairingCode(normalized)) {
    return { kind: 'pairing-code', code: normalized };
  }
  throw new Error('Enter a valid 6 to 8 digit pairing code or scan a WAQAS pairing QR code.');
}

export function getConnectionStateLabel(state: string): string {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'reconnecting':
      return 'Reconnecting';
    case 'temporarily-disconnected':
      return 'Temporarily Disconnected';
    case 'waiting-for-device':
      return 'Waiting for Device';
    case 'manually-disconnected':
      return 'Manually Disconnected';
    case 'connecting':
      return 'Connecting';
    case 'request-sent':
      return 'Request Sent';
    case 'request-received':
      return 'Approval Required';
    case 'rejected':
      return 'Rejected';
    case 'blocked':
      return 'Blocked';
    case 'discovered':
      return 'Ready';
    default:
      return 'Temporarily Disconnected';
  }
}

export function isRecoveringPeerState(state?: string): boolean {
  return (
    state === 'reconnecting' ||
    state === 'temporarily-disconnected' ||
    state === 'waiting-for-device'
  );
}

export function getTransportDisplayLabel(
  transport: NearbyTransportMethod,
  state: string
): string {
  if (state === 'reconnecting') return 'Reconnecting';
  if (state === 'temporarily-disconnected') return 'Temporarily Disconnected';
  if (state === 'waiting-for-device') return 'Waiting for Device';
  if (state === 'manually-disconnected') return 'Manually Disconnected';
  if (state === 'disconnected') return 'Disconnected';
  if (state === 'rejected') return 'Rejected';
  if (state === 'blocked') return 'Blocked';
  if (state !== 'connected') {
    switch (transport) {
      case 'nearby-connections':
        return 'Nearby Connections Ready';
      case 'wifi-direct':
        return 'Wi-Fi Direct Ready';
      case 'multipeer-connectivity':
        return 'Multipeer Ready';
      case 'ble-gatt':
      case 'web-bluetooth':
        return 'Bluetooth Ready';
      case 'webrtc-local-p2p':
        return 'Local Wi-Fi P2P Ready';
    }
  }
  switch (transport) {
    case 'wifi-direct':
      return 'Wi-Fi Direct Connected';
    case 'nearby-connections':
      return 'Nearby Connection Established';
    case 'multipeer-connectivity':
      return 'Multipeer Connected';
    case 'ble-gatt':
    case 'web-bluetooth':
      return 'Bluetooth Connected';
    case 'webrtc-local-p2p':
      return 'Local P2P Connected';
  }
}

export function getApproxRangeForTransport(transport: NearbyTransportMethod): string {
  switch (transport) {
    case 'ble-gatt':
    case 'web-bluetooth':
      return '~10m Bluetooth range';
    case 'wifi-direct':
      return '~30-60m Wi-Fi Direct range';
    case 'nearby-connections':
      return '~20-50m Nearby wireless range';
    case 'multipeer-connectivity':
      return '~15-40m Peer-to-Peer range';
    case 'webrtc-local-p2p':
      return '~30-50m Local Wi-Fi / Hotspot range';
  }
}

export function getTransportPriority(transport: NearbyTransportMethod): number {
  switch (transport) {
    case 'wifi-direct':
      return 100;
    case 'nearby-connections':
      return 95;
    case 'multipeer-connectivity':
      return 90;
    case 'webrtc-local-p2p':
      return 75;
    case 'ble-gatt':
      return 45;
    case 'web-bluetooth':
      return 40;
  }
}

/**
 * Returns true only for local transports that have enough bandwidth for live
 * real-time peer-to-peer WebRTC audio/video calling without internet.
 * BLE GATT is strictly discovery/text only (~20-100 kbps).
 */
export function canTransportSupportLiveCalls(transport: NearbyTransportMethod): boolean {
  return (
    transport === 'wifi-direct' ||
    transport === 'nearby-connections' ||
    transport === 'multipeer-connectivity' ||
    transport === 'webrtc-local-p2p'
  );
}

const VALID_CALL_ACTIONS = new Set<string>([
  'invite',
  'ringing',
  'accept',
  'reject',
  'offer',
  'answer',
  'ice',
  'hangup',
  'mute-state',
  'video-state',
  'reconnect',
]);

export function isValidCallSignalPacket(
  packet: unknown
): packet is Extract<NearbyWirePacket, { kind: 'call-signal' }> {
  if (!packet || typeof packet !== 'object') return false;
  const p = packet as Record<string, unknown>;
  if (p.kind !== 'call-signal') return false;
  if (typeof p.callId !== 'string' || p.callId.length < 4 || p.callId.length > 100) return false;
  if (typeof p.action !== 'string' || !VALID_CALL_ACTIONS.has(p.action)) return false;
  if (p.callType !== 'audio' && p.callType !== 'video') return false;
  if (typeof p.sentAt !== 'number' || !Number.isFinite(p.sentAt)) return false;
  return true;
}

export function isHeartbeatPacket(
  packet: unknown
): packet is Extract<NearbyWirePacket, { kind: 'heartbeat-ping' | 'heartbeat-pong' }> {
  if (!packet || typeof packet !== 'object') return false;
  const p = packet as Record<string, unknown>;
  if (p.kind !== 'heartbeat-ping' && p.kind !== 'heartbeat-pong') return false;
  if (typeof p.seq !== 'number' || !Number.isFinite(p.seq) || p.seq < 0) return false;
  if (typeof p.sentAt !== 'number' || !Number.isFinite(p.sentAt)) return false;
  return true;
}

export function getReconnectBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exp = Math.min(safeAttempt - 1, 6);
  return Math.min(INITIAL_RECONNECT_DELAY_MS * 2 ** exp, MAX_RECONNECT_DELAY_MS);
}

/**
 * Returns true when a peer's existing lifecycle state must NOT be overwritten
 * back to 'discovered' by late/repeated advertising scans.
 */
export function shouldPreservePeerStateOnDiscovery(state?: string): boolean {
  return (
    state === 'connected' ||
    state === 'connecting' ||
    state === 'reconnecting' ||
    state === 'temporarily-disconnected' ||
    state === 'waiting-for-device' ||
    state === 'manually-disconnected' ||
    state === 'request-sent' ||
    state === 'request-received'
  );
}

export async function sealNearbyText(
  myPeerId: string,
  peerPublicKeyJwk: string | undefined,
  text: string
): Promise<{
  ciphertext?: string;
  iv?: string;
  senderPublicKeyJwk?: string;
  plaintextFallback?: string;
  isEncrypted: boolean;
}> {
  if (peerPublicKeyJwk && text) {
    const encrypted = await encryptDirectMessage(myPeerId, peerPublicKeyJwk, text);
    if (encrypted) {
      return {
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        senderPublicKeyJwk: encrypted.senderPublicKeyJwk,
        isEncrypted: true,
      };
    }
  }
  return {
    plaintextFallback: text,
    isEncrypted: false,
  };
}

export async function unsealNearbyText(
  myPeerId: string,
  packet: {
    ciphertext?: string;
    iv?: string;
    senderPublicKeyJwk?: string;
    plaintextFallback?: string;
    isEncrypted: boolean;
  }
): Promise<string> {
  if (packet.isEncrypted && packet.ciphertext && packet.iv && packet.senderPublicKeyJwk) {
    const decrypted = await decryptDirectMessage(
      myPeerId,
      packet.senderPublicKeyJwk,
      packet.ciphertext,
      packet.iv
    );
    if (decrypted !== null) return decrypted;
    return '[Encrypted message could not be decrypted with current peer key]';
  }
  return packet.plaintextFallback || '';
}

export async function buildMediaTransferPackets(params: {
  transferId: string;
  messageId: string;
  conversationId: string;
  groupName?: string;
  groupMemberIds?: string[];
  senderId: string;
  senderName: string;
  msgType: Exclude<NearbyMessageType, 'text'>;
  mediaName: string;
  mediaMime: string;
  mediaSize: number;
  mediaDataUrl: string;
  audioDuration?: number;
  caption: string;
  myPeerId: string;
  peerPublicKeyJwk?: string;
  chunkSize?: number;
  timestamp: number;
}): Promise<NearbyWirePacket[]> {
  const chunkSize = params.chunkSize || WEBRTC_CHUNK_SIZE;
  const payloadStr = params.mediaDataUrl;
  const sha256 = await sha256Hex(payloadStr);
  const sealedCaption = await sealNearbyText(
    params.myPeerId,
    params.peerPublicKeyJwk,
    params.caption
  );

  // Also encrypt media DataURL if peer ECDH key is available
  let finalMediaPayload = payloadStr;
  let isEncrypted = false;
  let captionCiphertext = sealedCaption.ciphertext;
  let captionIv = sealedCaption.iv;
  let senderPublicKeyJwk = sealedCaption.senderPublicKeyJwk;

  if (params.peerPublicKeyJwk) {
    const encMedia = await encryptDirectMessage(
      params.myPeerId,
      params.peerPublicKeyJwk,
      payloadStr
    );
    if (encMedia) {
      finalMediaPayload = JSON.stringify({
        c: encMedia.ciphertext,
        iv: encMedia.iv,
        k: encMedia.senderPublicKeyJwk,
      });
      isEncrypted = true;
      senderPublicKeyJwk = senderPublicKeyJwk || encMedia.senderPublicKeyJwk;
    }
  }

  const totalChunks = Math.max(1, Math.ceil(finalMediaPayload.length / chunkSize));
  const packets: NearbyWirePacket[] = [
    {
      kind: 'media-start',
      transferId: params.transferId,
      messageId: params.messageId,
      conversationId: params.conversationId,
      groupName: params.groupName,
      groupMemberIds: params.groupMemberIds,
      senderId: params.senderId,
      senderName: params.senderName,
      msgType: params.msgType,
      mediaName: params.mediaName,
      mediaMime: params.mediaMime,
      mediaSize: params.mediaSize,
      audioDuration: params.audioDuration,
      totalChunks,
      sha256,
      captionCiphertext,
      captionIv,
      senderPublicKeyJwk,
      isEncrypted,
      timestamp: params.timestamp,
    },
  ];

  for (let i = 0; i < totalChunks; i += 1) {
    packets.push({
      kind: 'media-chunk',
      transferId: params.transferId,
      chunkIndex: i,
      data: finalMediaPayload.slice(i * chunkSize, (i + 1) * chunkSize),
    });
  }

  packets.push({
    kind: 'media-complete',
    transferId: params.transferId,
  });

  return packets;
}

export async function reassembleMediaPayload(
  myPeerId: string,
  chunks: string[],
  expectedSha256: string,
  isEncrypted: boolean
): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
  const joined = chunks.join('');
  let dataUrl = joined;

  if (isEncrypted) {
    try {
      const parsed = JSON.parse(joined) as { c: string; iv: string; k: string };
      const decrypted = await decryptDirectMessage(myPeerId, parsed.k, parsed.c, parsed.iv);
      if (!decrypted) {
        return { ok: false, error: 'Failed to decrypt received offline media payload.' };
      }
      dataUrl = decrypted;
    } catch {
      return { ok: false, error: 'Corrupted encrypted media payload.' };
    }
  }

  const actualSha = await sha256Hex(dataUrl);
  if (actualSha !== expectedSha256) {
    return { ok: false, error: 'Checksum mismatch on received offline media.' };
  }

  return { ok: true, dataUrl };
}
