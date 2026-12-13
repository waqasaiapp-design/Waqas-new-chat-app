import {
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

export const WEBRTC_CHUNK_SIZE = 12 * 1024;
export const BLE_CHUNK_SIZE = 160;
export const MAX_NEARBY_FILE_BYTES = 15 * 1024 * 1024; // 15MB safety cap for local P2P memory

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
      kind: 'delivery-ack';
      messageId: string;
      conversationId: string;
      receivedAt: number;
    }
  | {
      kind: 'disconnect-notice';
      peerId: string;
      reason: string;
    };

export interface OfflinePairingTokenPayload {
  v: 1;
  kind: 'offer' | 'answer';
  requestId: string;
  identity: NearbyPublicIdentity;
  sdp: RTCSessionDescriptionInit;
  createdAt: number;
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

export function getTransportDisplayLabel(
  transport: NearbyTransportMethod,
  state: string
): string {
  if (state === 'reconnecting') return 'Reconnecting';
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
