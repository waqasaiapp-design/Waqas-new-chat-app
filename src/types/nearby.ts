export type NearbyTransportMethod =
  | 'nearby-connections'
  | 'wifi-direct'
  | 'multipeer-connectivity'
  | 'ble-gatt'
  | 'web-bluetooth'
  | 'webrtc-local-p2p';

export type NearbyConnectionState =
  | 'discovered'
  | 'request-sent'
  | 'request-received'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'rejected'
  | 'blocked';

export type NearbySubTab =
  | 'scan'
  | 'connected'
  | 'conversations'
  | 'gallery'
  | 'history'
  | 'settings';

export type NearbyPermissionState =
  | 'granted'
  | 'denied'
  | 'prompt'
  | 'unsupported';

export interface NearbyPublicIdentity {
  peerId: string;
  deviceName: string;
  username: string;
  displayName: string;
  photoUrl?: string; // Only populated when user grants profile photo sharing consent
  publicKeyJwk: string;
  platform: 'android' | 'ios' | 'web';
}

export interface NearbyPeer {
  peerId: string;
  deviceName: string;
  username: string;
  displayName: string;
  photoUrl?: string;
  publicKeyJwk?: string;
  platform: 'android' | 'ios' | 'web';
  transport: NearbyTransportMethod;
  transportStatusLabel: string;
  state: NearbyConnectionState;
  signalRssi?: number;
  approxRangeLabel: string;
  discoveredAt: number;
  lastSeenAt: number;
  lastConnectedAt?: number;
  blocked: boolean;
}

export interface NearbyConnectionRequest {
  requestId: string;
  peer: NearbyPeer;
  direction: 'incoming' | 'outgoing';
  transport: NearbyTransportMethod;
  receivedAt: number;
  pairingToken?: string;
}

export type OfflinePairingInviteStatus =
  | 'waiting'
  | 'connecting'
  | 'connected'
  | 'expired'
  | 'cancelled'
  | 'error';

export interface OfflinePairingInvite {
  inviteId: string;
  pairingCode: string;
  compactQrPayload: string;
  hostName: string;
  hostOrigin?: string;
  status: OfflinePairingInviteStatus;
  createdAt: number;
  expiresAt: number;
  connectedPeer?: NearbyPeer;
  errorMessage?: string;
}

export interface OfflinePairingPreview {
  inviteId: string;
  pairingCode: string;
  peer: NearbyPeer;
  expiresAt: number;
  source: 'native-local' | 'lan-server' | 'broadcast-channel' | 'direct-offer';
  hostHint?: string;
  offerSdp?: RTCSessionDescriptionInit;
}

export type NearbyMessageType =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'voice'
  | 'file';

export interface NearbyMessage {
  id: string;
  conversationId: string; // 'dm:<peerId>' or 'group:<groupId>'
  senderId: string;
  senderName: string;
  type: NearbyMessageType;
  text: string;
  isEncrypted: boolean;
  mediaName?: string;
  mediaMime?: string;
  mediaSize?: number;
  mediaDataUrl?: string;
  audioDuration?: number;
  timestamp: number;
  deliveryStatus: 'sending' | 'sent' | 'delivered' | 'failed';
  errorReason?: string;
  transportUsed: NearbyTransportMethod;
}

export interface NearbyTransferProgress {
  transferId: string;
  messageId: string;
  peerId: string;
  mediaName: string;
  msgType: Exclude<NearbyMessageType, 'text'>;
  direction: 'send' | 'receive';
  bytesTransferred: number;
  totalBytes: number;
  percent: number;
  status: 'transferring' | 'completed' | 'failed';
  updatedAt: number;
}

export interface NearbyGroup {
  groupId: string;
  name: string;
  memberPeerIds: string[];
  createdBy: string;
  createdAt: number;
  lastMessageAt: number;
  lastMessagePreview: string;
}

export interface NearbyHistoryEntry {
  id: string;
  peerId: string;
  deviceName: string;
  username: string;
  transport: NearbyTransportMethod;
  event:
    | 'discovered'
    | 'request-sent'
    | 'request-accepted'
    | 'request-rejected'
    | 'connected'
    | 'reconnecting'
    | 'disconnected'
    | 'blocked';
  note: string;
  timestamp: number;
}

export interface NearbySettings {
  discoveryEnabled: boolean;
  invisibleMode: boolean;
  requireApproval: boolean;
  shareProfilePhoto: boolean;
  autoSelectFastestTransport: boolean;
  deviceAlias: string;
  blockedPeerIds: string[];
}

export interface NearbyPlatformCapabilities {
  runtime: 'capacitor-android' | 'capacitor-ios' | 'browser-chromium' | 'browser-standard';
  platformLabel: string;
  supportsNativeNearbyConnections: boolean;
  supportsNativeWifiDirect: boolean;
  supportsNativeMultipeer: boolean;
  supportsNativeBleGatt: boolean;
  supportsWebBluetooth: boolean;
  supportsOfflineWebRtc: boolean;
  supportsCameraQr: boolean;
  supportsVoiceRecording: boolean;
  permissions: {
    bluetooth: NearbyPermissionState;
    nearbyWifi: NearbyPermissionState;
    camera: NearbyPermissionState;
    microphone: NearbyPermissionState;
  };
}
