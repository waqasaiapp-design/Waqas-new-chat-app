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
  | 'temporarily-disconnected'
  | 'waiting-for-device'
  | 'manually-disconnected'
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
  pairedAt?: number;
  nativeDeviceAddress?: string;
  manuallyDisconnected?: boolean;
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
  registrationMode?: 'native' | 'lan-server' | 'local-only';
  warningMessage?: string;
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
  /** True when the file was streamed directly to device storage (avoiding base64 in IndexedDB/RAM) */
  savedToDevice?: boolean;
  savedPath?: string;
  sha256?: string;
  sha256Verified?: boolean;
  audioDuration?: number;
  timestamp: number;
  deliveryStatus: 'sending' | 'sent' | 'delivered' | 'failed';
  errorReason?: string;
  transportUsed: NearbyTransportMethod;
}

export type NearbyTransferStatus =
  | 'transferring'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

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
  speedBytesPerSec?: number;
  etaSeconds?: number;
  status: NearbyTransferStatus;
  resumable?: boolean;
  savedToDevice?: boolean;
  savedPath?: string;
  sha256Verified?: boolean;
  errorReason?: string;
  chunkIndex?: number;
  totalChunks?: number;
  transport?: NearbyTransportMethod;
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
    | 'temporarily-disconnected'
    | 'waiting-for-device'
    | 'manually-disconnected'
    | 'disconnected'
    | 'blocked'
    | 'call-audio'
    | 'call-video'
    | 'call-missed'
    | 'call-rejected';
  note: string;
  timestamp: number;
}

export type NearbyCallType = 'audio' | 'video';

export type NearbyCallState =
  | 'idle'
  | 'calling'
  | 'ringing'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'ended'
  | 'rejected'
  | 'failed';

export type NearbyCallSignalAction =
  | 'invite'
  | 'ringing'
  | 'accept'
  | 'reject'
  | 'offer'
  | 'answer'
  | 'ice'
  | 'hangup'
  | 'mute-state'
  | 'video-state'
  | 'reconnect';

export interface NearbyCallSession {
  callId: string;
  peer: NearbyPeer;
  callType: NearbyCallType;
  direction: 'outgoing' | 'incoming';
  state: NearbyCallState;
  transport: NearbyTransportMethod;
  startedAt: number;
  connectedAt?: number;
  localMuted: boolean;
  localVideoEnabled: boolean;
  remoteMuted: boolean;
  remoteVideoEnabled: boolean;
  facingMode: 'user' | 'environment';
  speakerOn: boolean;
  speakerStatusNote?: string;
  reconnectAttempts: number;
  statusMessage?: string;
  endReason?: string;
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
    notifications?: NearbyPermissionState;
  };
  canOpenSettings?: boolean;
  bluetoothSupported?: boolean;
  bluetoothEnabled?: boolean;
  blePeripheralSupported?: boolean;
  wifiDirectSupported?: boolean;
  wifiEnabled?: boolean;
  embeddedPreview?: boolean;
}
