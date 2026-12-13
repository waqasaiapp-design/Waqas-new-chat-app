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

export type NearbyMessageType = 'text' | 'image' | 'voice' | 'file';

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
  transportUsed: NearbyTransportMethod;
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
