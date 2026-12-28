import {
  NearbyConnectionRequest,
  NearbyConnectionState,
  NearbyMessage,
  NearbyMessageType,
  NearbyPeer,
  NearbyPermissionState,
  NearbyPlatformCapabilities,
  NearbyPublicIdentity,
  NearbySettings,
  NearbyTransferProgress,
  NearbyTransportMethod,
  OfflinePairingInvite,
  OfflinePairingPreview,
} from '../types/nearby';
import {
  BLE_CHUNK_SIZE,
  buildMediaTransferPackets,
  decodeOfflinePairingInput,
  decodeOfflinePairingToken,
  encodeCompactInviteToken,
  encodeOfflinePairingToken,
  FAST_RECONNECT_ATTEMPTS,
  generatePairingCode,
  getApproxRangeForTransport,
  getReconnectBackoffMs,
  getTransportDisplayLabel,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_MISS_LIMIT,
  isHeartbeatPacket,
  isRecoveringPeerState,
  isValidCallSignalPacket,
  NearbyWirePacket,
  normalizePairingCode,
  OFFLINE_INVITE_TTL_MS,
  reassembleMediaPayload,
  sealNearbyText,
  shouldPreservePeerStateOnDiscovery,
  unsealNearbyText,
  WAQAS_NEARBY_BLE_IDENTITY_CHAR,
  WAQAS_NEARBY_BLE_RX_CHAR,
  WAQAS_NEARBY_BLE_SERVICE,
  WAQAS_NEARBY_BLE_TX_CHAR,
  WEBRTC_CHUNK_SIZE,
} from './nearbyProtocol';
import {
  appendNearbyHistory,
  getNearbyMessageById,
  saveNearbyMessage,
  saveNearbyPeer,
  updateNearbyMessageStatus,
} from './nearbyStore';
import { deriveSharedAesKeyForPeer } from './crypto';
import {
  base64ToBytesChunk,
  bytesToBase64Chunk,
  calculateChunkCount,
  computeTransferRateAndEta,
  decryptStreamChunk,
  encryptStreamChunk,
  MAX_STREAM_FILE_BYTES,
  OfflineStreamFileWriter,
  sanitizeOfflineFilename,
  STREAM_CHUNK_BYTES,
  STREAM_FRAME_BYTES,
  StreamingSha256,
  triggerLocalBlobDownload,
} from './nearbyLargeTransfer';

export interface WaqasNearbyNativeBridge {
  getPlatformInfo(): Promise<{
    platform: 'android' | 'ios';
    supportsNearbyConnections?: boolean;
    supportsWifiDirect?: boolean;
    supportsMultipeer?: boolean;
    supportsBleGatt?: boolean;
    supportsLocalLanSignaling?: boolean;
  }>;
  checkPermissions(): Promise<{
    bluetooth: NearbyPermissionState;
    nearbyWifi: NearbyPermissionState;
    camera?: NearbyPermissionState;
    microphone?: NearbyPermissionState;
    notifications?: NearbyPermissionState;
    canOpenSettings?: boolean;
  }>;
  requestPermissions(): Promise<{
    bluetooth: NearbyPermissionState;
    nearbyWifi: NearbyPermissionState;
    camera?: NearbyPermissionState;
    microphone?: NearbyPermissionState;
    notifications?: NearbyPermissionState;
    canOpenSettings?: boolean;
    message?: string;
  }>;
  openAppSettings?(): Promise<{ ok: boolean }>;
  startDiscovery(options: {
    identity: NearbyPublicIdentity;
    invisibleMode: boolean;
    autoSelectFastest: boolean;
  }): Promise<void>;
  stopDiscovery(): Promise<void>;
  sendConnectionRequest(options: {
    peerId: string;
    identity: NearbyPublicIdentity;
  }): Promise<void>;
  acceptConnection(options: {
    requestId: string;
    peerId: string;
    identity: NearbyPublicIdentity;
  }): Promise<void>;
  rejectConnection(options: { requestId: string; peerId: string }): Promise<void>;
  sendPayload(options: { peerId: string; payload: string }): Promise<void>;
  disconnectPeer(options: { peerId: string }): Promise<void>;
  reconnectPeer(options: { peerId: string; identity: NearbyPublicIdentity }): Promise<void>;
  createOfflineInvitation?(options: {
    inviteId: string;
    pairingCode: string;
    hostIdentity: NearbyPublicIdentity;
    offerSdp: RTCSessionDescriptionInit;
    expiresAt: number;
  }): Promise<{ ok: boolean; ip?: string; port?: number; localHostUrl?: string | null }>;
  resolveOfflineInvitation?(options: {
    pairingCode?: string;
    inviteId?: string;
    hostHint?: string;
  }): Promise<{
    ok: boolean;
    inviteId: string;
    pairingCode: string;
    expiresAt: number;
    hostIdentity: NearbyPublicIdentity;
    offerSdp: RTCSessionDescriptionInit;
    resolvedHostOrigin?: string;
  }>;
  submitOfflineAnswer?(options: {
    pairingCode?: string;
    inviteId?: string;
    hostHint?: string;
    peerIdentity: NearbyPublicIdentity;
    answerSdp: RTCSessionDescriptionInit;
  }): Promise<{ ok: boolean; status: string }>;
  cancelOfflineInvitation?(options: {
    inviteId?: string;
    pairingCode?: string;
  }): Promise<{ ok: boolean }>;
  setAudioRoute?(options: { speaker: boolean }): Promise<{ ok: boolean; speaker: boolean }>;
  resetAudioRoute?(): Promise<void>;
  /** Native Android Wi-Fi Direct 256 KB streaming transfer helpers (no internet/cloud) */
  pickAndSendLargeFile?(transferId: string): boolean;
  connectWifiDirectPeer?(deviceAddress: string): boolean;
  pauseTransfer?(transferId: string): boolean;
  resumeTransfer?(transferId: string): boolean;
  cancelTransfer?(transferId: string): boolean;
  retryTransfer?(transferId: string): boolean;
  getTransferStatusJson?(): string;
  addListener?(
    eventName: string,
    listener: (data: Record<string, unknown>) => void
  ): Promise<{ remove: () => void }>;
}

export interface AndroidWifiDirectBridge {
  getPlatformInfoJson?: () => string;
  getHardwareStatusJson?: () => string;
  setLocalIdentityJson?: (identityJson: string) => boolean;
  hasPermissions?: () => boolean;
  getPermissionsJson?: () => string;
  requestPermissions?: () => boolean;
  openAppSettings?: () => boolean;
  startDiscovery?: () => boolean;
  stopDiscovery?: () => boolean;
  connectWifiDirectPeer?: (deviceAddress: string) => boolean;
  connectBlePeer?: (deviceAddress: string) => boolean;
  disconnectBlePeer?: (deviceAddress: string) => boolean;
  sendOfflineMessage?: (deviceAddress: string, transport: string, messageJson: string) => boolean;
  startPersistentKeepAlive?: () => boolean;
  reconnectSavedPeer?: (deviceAddress: string) => boolean;
  disconnectPeer?: () => boolean;
  forgetPairedPeer?: (deviceAddress: string) => boolean;
  isIgnoringBatteryOptimizations?: () => boolean;
  requestIgnoreBatteryOptimizations?: () => boolean;
}

declare global {
  interface Window {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      getPlatform?: () => string;
      Plugins?: {
        WaqasNearby?: WaqasNearbyNativeBridge;
      };
    };
    WaqasNearbyNative?: WaqasNearbyNativeBridge;
    WaqasWifiDirectBridge?: AndroidWifiDirectBridge;
  }
}

interface WebRtcPeerSession {
  peerId: string;
  requestId: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  transport: NearbyTransportMethod;
}

interface BleGattSession {
  peerId: string;
  device: BluetoothDevice;
  txChar: BluetoothRemoteGATTCharacteristic;
  rxChar: BluetoothRemoteGATTCharacteristic;
}

interface IncomingTransferBuffer {
  header: Extract<NearbyWirePacket, { kind: 'media-start' }>;
  chunks: string[];
  receivedCount: number;
  lastProgressEmitAt: number;
}

interface OutgoingStreamState {
  transferId: string;
  messageId: string;
  targetPeerId: string;
  conversationId: string;
  groupName?: string;
  groupMemberIds?: string[];
  msgType: Exclude<NearbyMessageType, 'text'>;
  file: File;
  mediaName: string;
  mediaMime: string;
  mediaSize: number;
  chunkSize: number;
  totalChunks: number;
  nextChunkIndex: number;
  bytesTransferred: number;
  activeElapsedMs: number;
  segmentStartMs: number;
  isEncrypted: boolean;
  aesKey: CryptoKey | null;
  hasher: StreamingSha256;
  paused: boolean;
  cancelled: boolean;
  running: boolean;
  timestamp: number;
}

interface IncomingStreamState {
  header: Extract<NearbyWirePacket, { kind: 'stream-start' }>;
  writer: OfflineStreamFileWriter;
  hasher: StreamingSha256;
  aesKey: CryptoKey | null;
  expectedChunkIndex: number;
  currentChunkFrames: string[];
  currentChunkReceived: number;
  currentChunkIv?: string;
  currentChunkByteLength: number;
  bytesReceived: number;
  activeElapsedMs: number;
  segmentStartMs: number;
  lastProgressEmitAt: number;
  paused: boolean;
  cancelled: boolean;
  initPromise: Promise<void>;
}

interface ActiveInviteController {
  invite: OfflinePairingInvite;
  offerSdp: RTCSessionDescriptionInit;
  hostSecret?: string;
  pollTimer?: number;
  expiryTimer?: number;
}

interface BroadcastPairingMessage {
  channel: 'waqas-nearby-pairing-v2';
  type: 'resolve-request' | 'resolve-response' | 'accept-request' | 'accept-ack' | 'reject-request';
  nonce: string;
  inviteId?: string;
  pairingCode?: string;
  ok?: boolean;
  error?: string;
  hostIdentity?: NearbyPublicIdentity;
  offerSdp?: RTCSessionDescriptionInit;
  expiresAt?: number;
  peerIdentity?: NearbyPublicIdentity;
  answerSdp?: RTCSessionDescriptionInit;
}

export interface NearbyTransportEvents {
  onPeersUpdated?: (peers: NearbyPeer[]) => void;
  onIncomingRequest?: (req: NearbyConnectionRequest) => void;
  onMessageReceived?: (msg: NearbyMessage) => void;
  onMessageStatusChanged?: (
    messageId: string,
    status: NearbyMessage['deliveryStatus'],
    errorReason?: string
  ) => void;
  onTransferProgress?: (progress: NearbyTransferProgress) => void;
  onInviteUpdated?: (invite: OfflinePairingInvite | null) => void;
  onStatusBanner?: (banner: { type: 'info' | 'error' | 'warn'; text: string }) => void;
  onCapabilitiesUpdated?: (caps: NearbyPlatformCapabilities) => void;
  onCallSignal?: (
    fromPeerId: string,
    packet: Extract<NearbyWirePacket, { kind: 'call-signal' }>,
    transport: NearbyTransportMethod
  ) => void;
}

const PAIRING_BROADCAST_CHANNEL = 'waqas-nearby-pairing-v2';
const HIGH_WATER_MARK = 256 * 1024;
const LOW_WATER_MARK = 64 * 1024;

function getNativeBridge(): WaqasNearbyNativeBridge | null {
  if (typeof window === 'undefined') return null;
  return (
    window.Capacitor?.Plugins?.WaqasNearby || window.WaqasNearbyNative || null
  );
}

function getAndroidWifiDirectBridgeGlobal(): AndroidWifiDirectBridge | null {
  if (typeof window === 'undefined') return null;
  return window.WaqasWifiDirectBridge || null;
}

interface ParsedAndroidPermissionsPayload {
  bluetooth: NearbyPermissionState;
  nearbyWifi: NearbyPermissionState;
  camera: NearbyPermissionState;
  microphone: NearbyPermissionState;
  notifications?: NearbyPermissionState;
  canOpenSettings?: boolean;
  message?: string;
}

function normalizePermissionState(value: unknown, fallback: NearbyPermissionState): NearbyPermissionState {
  if (value === 'granted' || value === 'denied' || value === 'prompt' || value === 'unsupported') {
    return value;
  }
  return fallback;
}

function parseAndroidPermissionsPayload(
  raw: unknown
): ParsedAndroidPermissionsPayload | null {
  try {
    const obj =
      typeof raw === 'string'
        ? (JSON.parse(raw) as Record<string, unknown>)
        : raw && typeof raw === 'object'
          ? (raw as Record<string, unknown>)
          : null;
    if (!obj) return null;
    return {
      bluetooth: normalizePermissionState(obj.bluetooth, 'prompt'),
      nearbyWifi: normalizePermissionState(obj.nearbyWifi, 'prompt'),
      camera: normalizePermissionState(obj.camera, 'prompt'),
      microphone: normalizePermissionState(obj.microphone, 'prompt'),
      notifications: obj.notifications
        ? normalizePermissionState(obj.notifications, 'prompt')
        : undefined,
      canOpenSettings:
        typeof obj.canOpenSettings === 'boolean' ? obj.canOpenSettings : true,
      message: typeof obj.message === 'string' ? obj.message : undefined,
    };
  } catch {
    return null;
  }
}

interface NavigatorWithBluetooth extends Navigator {
  bluetooth?: {
    requestDevice(options: RequestDeviceOptions): Promise<BluetoothDevice>;
    getAvailability?(): Promise<boolean>;
  };
}

interface RequestDeviceOptions {
  filters?: Array<{ services?: string[]; namePrefix?: string }>;
  optionalServices?: string[];
  acceptAllDevices?: boolean;
}

interface BluetoothDevice {
  id: string;
  name?: string;
  gatt?: {
    connected: boolean;
    connect(): Promise<BluetoothRemoteGATTServer>;
    disconnect(): void;
  };
  addEventListener(type: string, listener: () => void): void;
}

interface BluetoothRemoteGATTServer {
  getPrimaryService(uuid: string): Promise<BluetoothRemoteGATTService>;
}

interface BluetoothRemoteGATTService {
  getCharacteristic(uuid: string): Promise<BluetoothRemoteGATTCharacteristic>;
}

interface BluetoothRemoteGATTCharacteristic {
  value?: DataView;
  readValue(): Promise<DataView>;
  writeValue(value: BufferSource): Promise<void>;
  startNotifications(): Promise<BluetoothRemoteGATTCharacteristic>;
  addEventListener(
    type: string,
    listener: (ev: { target: BluetoothRemoteGATTCharacteristic }) => void
  ): void;
}

async function queryBrowserPermission(
  name: string
): Promise<NearbyPermissionState> {
  try {
    if (!('permissions' in navigator)) return 'prompt';
    const status = await navigator.permissions.query({
      name: name as PermissionName,
    });
    if (status.state === 'granted') return 'granted';
    if (status.state === 'denied') return 'denied';
    return 'prompt';
  } catch {
    return 'prompt';
  }
}

export async function detectNearbyCapabilities(): Promise<NearbyPlatformCapabilities> {
  const bridge = getNativeBridge();
  const hasWebRtc = typeof RTCPeerConnection !== 'undefined';
  const hasCamera = typeof navigator.mediaDevices?.getUserMedia === 'function';
  const hasMic =
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined';

  if (bridge) {
    try {
      const info = await bridge.getPlatformInfo();
      const perms = await bridge.checkPermissions();
      const cameraPerm =
        perms.camera ?? (hasCamera ? await queryBrowserPermission('camera') : 'unsupported');
      const micPerm =
        perms.microphone ?? (hasMic ? await queryBrowserPermission('microphone') : 'unsupported');
      return {
        runtime: info.platform === 'ios' ? 'capacitor-ios' : 'capacitor-android',
        platformLabel:
          info.platform === 'ios'
            ? 'Native iOS (Multipeer + CoreBluetooth)'
            : 'Native Android (Nearby Connections + Wi-Fi Direct + Local Hotspot)',
        supportsNativeNearbyConnections: Boolean(info.supportsNearbyConnections),
        supportsNativeWifiDirect: Boolean(info.supportsWifiDirect),
        supportsNativeMultipeer: Boolean(info.supportsMultipeer),
        supportsNativeBleGatt: Boolean(info.supportsBleGatt),
        supportsWebBluetooth: false,
        supportsOfflineWebRtc: hasWebRtc,
        supportsCameraQr: hasCamera,
        supportsVoiceRecording: hasMic,
        permissions: {
          bluetooth: perms.bluetooth,
          nearbyWifi: perms.nearbyWifi,
          camera: cameraPerm,
          microphone: micPerm,
          notifications: perms.notifications,
        },
        canOpenSettings: Boolean(bridge.openAppSettings || perms.canOpenSettings),
      };
    } catch {
      // Fallback to Android companion / web capabilities if bridge probe failed
    }
  }

  const androidBridge = getAndroidWifiDirectBridgeGlobal();
  if (androidBridge) {
    let platformInfo: Record<string, unknown> | null = null;
    if (androidBridge.getPlatformInfoJson) {
      try {
        platformInfo = JSON.parse(androidBridge.getPlatformInfoJson()) as Record<string, unknown>;
      } catch {
        platformInfo = null;
      }
    }
    const parsed = androidBridge.getPermissionsJson
      ? parseAndroidPermissionsPayload(androidBridge.getPermissionsJson())
      : null;
    const hasAll =
      !parsed && typeof androidBridge.hasPermissions === 'function'
        ? Boolean(androidBridge.hasPermissions())
        : false;
    const fallbackCamera = hasCamera ? await queryBrowserPermission('camera') : 'unsupported';
    const fallbackMic = hasMic ? await queryBrowserPermission('microphone') : 'unsupported';
    const btSupported =
      typeof platformInfo?.bluetoothSupported === 'boolean'
        ? platformInfo.bluetoothSupported
        : typeof platformInfo?.supportsBleGatt === 'boolean'
          ? platformInfo.supportsBleGatt
          : true;
    const btEnabled =
      typeof platformInfo?.bluetoothEnabled === 'boolean'
        ? platformInfo.bluetoothEnabled
        : undefined;
    const blePeripheralSupported =
      typeof platformInfo?.blePeripheralSupported === 'boolean'
        ? platformInfo.blePeripheralSupported
        : undefined;
    const wdSupported =
      typeof platformInfo?.wifiDirectSupported === 'boolean'
        ? platformInfo.wifiDirectSupported
        : typeof platformInfo?.supportsWifiDirect === 'boolean'
          ? platformInfo.supportsWifiDirect
          : true;
    const wifiEnabled =
      typeof platformInfo?.wifiEnabled === 'boolean'
        ? platformInfo.wifiEnabled
        : undefined;

    return {
      runtime: 'capacitor-android',
      platformLabel: 'Android App (Native Bluetooth LE + Wi-Fi Direct)',
      supportsNativeNearbyConnections: false,
      supportsNativeWifiDirect: wdSupported,
      supportsNativeMultipeer: false,
      supportsNativeBleGatt: btSupported,
      supportsWebBluetooth: false,
      supportsOfflineWebRtc: hasWebRtc,
      supportsCameraQr: hasCamera,
      supportsVoiceRecording: hasMic,
      permissions: {
        bluetooth: btSupported
          ? parsed
            ? parsed.bluetooth === 'unsupported'
              ? 'prompt'
              : parsed.bluetooth
            : hasAll
              ? 'granted'
              : 'prompt'
          : 'unsupported',
        nearbyWifi: wdSupported
          ? parsed
            ? parsed.nearbyWifi === 'unsupported'
              ? 'prompt'
              : parsed.nearbyWifi
            : hasAll
              ? 'granted'
              : 'prompt'
          : 'unsupported',
        camera: parsed ? parsed.camera : fallbackCamera,
        microphone: parsed ? parsed.microphone : fallbackMic,
        notifications: parsed?.notifications,
      },
      canOpenSettings: Boolean(androidBridge.openAppSettings),
      bluetoothSupported: btSupported,
      bluetoothEnabled: btEnabled,
      blePeripheralSupported,
      wifiDirectSupported: wdSupported,
      wifiEnabled,
    };
  }

  const navBt = navigator as NavigatorWithBluetooth;
  const hasWebBluetooth = typeof navBt.bluetooth?.requestDevice === 'function';
  const btAvailable =
    hasWebBluetooth && typeof navBt.bluetooth?.getAvailability === 'function'
      ? await navBt.bluetooth.getAvailability().catch(() => true)
      : hasWebBluetooth;

  const isChromium = /Chrome|Edg|Android/i.test(navigator.userAgent);
  const embeddedPreview =
    typeof window !== 'undefined' &&
    (() => {
      try {
        return window.self !== window.top;
      } catch {
        return true;
      }
    })();
  const cameraPerm = hasCamera ? await queryBrowserPermission('camera') : 'unsupported';
  const micPerm = hasMic ? await queryBrowserPermission('microphone') : 'unsupported';

  return {
    runtime: isChromium ? 'browser-chromium' : 'browser-standard',
    platformLabel: btAvailable
      ? 'Web Browser (Web Bluetooth BLE + Local Wi-Fi / Hotspot P2P)'
      : embeddedPreview
        ? 'Web Preview (Iframe restricts Bluetooth — Use QR Pairing or Android APK)'
        : 'Web Browser (Local Wi-Fi / Hotspot P2P)',
    supportsNativeNearbyConnections: false,
    supportsNativeWifiDirect: false,
    supportsNativeMultipeer: false,
    supportsNativeBleGatt: false,
    supportsWebBluetooth: Boolean(btAvailable),
    supportsOfflineWebRtc: hasWebRtc,
    supportsCameraQr: hasCamera,
    supportsVoiceRecording: hasMic,
    permissions: {
      bluetooth: btAvailable ? 'prompt' : 'unsupported',
      nearbyWifi: hasWebRtc ? 'granted' : 'unsupported',
      camera: cameraPerm,
      microphone: micPerm,
    },
    canOpenSettings: false,
    embeddedPreview,
  };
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

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 3500
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

async function waitForDataChannelDrain(dc: RTCDataChannel): Promise<void> {
  if (dc.readyState !== 'open') {
    throw new Error('Offline connection closed during transfer.');
  }
  if (dc.bufferedAmount <= HIGH_WATER_MARK) return;

  await new Promise<void>((resolve, reject) => {
    dc.bufferedAmountLowThreshold = LOW_WATER_MARK;
    let settled = false;
    const cleanup = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
      window.clearTimeout(fallbackTimer);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onLow = () => finish();
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Offline connection closed before finishing transfer.'));
    };
    const fallbackTimer = window.setTimeout(() => {
      if (dc.bufferedAmount <= HIGH_WATER_MARK || dc.readyState !== 'open') {
        finish();
      } else {
        // Yield once and check again
        finish();
      }
    }, 300);
    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
  });
}

export class NearbyTransportManager {
  private peersMap = new Map<string, NearbyPeer>();
  private webRtcSessions = new Map<string, WebRtcPeerSession>();
  private pendingOfferSessions = new Map<string, WebRtcPeerSession>();
  private bleSessions = new Map<string, BleGattSession>();
  private transferBuffers = new Map<string, IncomingTransferBuffer>();
  private outgoingStreams = new Map<string, OutgoingStreamState>();
  private incomingStreams = new Map<string, IncomingStreamState>();
  private bleTextBuffers = new Map<string, string>();
  private seenMessageIds = new Set<string>();
  private seenTransferIds = new Set<string>();
  private nativeListenersAttached = false;
  private nativeRemovers: Array<() => void> = [];
  private isScanning = false;

  // Persistent connection lifecycle state
  private manualDisconnectPeers = new Set<string>();
  private manualDisconnectLoaded = false;
  private inFlightConnectPeers = new Set<string>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private reconnectAttempts = new Map<string, number>();
  private lastPeerActivityAt = new Map<string, number>();
  private missedHeartbeats = new Map<string, number>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatSeq = 0;
  private lifecycleListenersAttached = false;
  private lifecycleRemovers: Array<() => void> = [];
  private nativeWifiStatusListenerAttached = false;
  private nativeWifiStatusRemover: (() => void) | null = null;

  private events: NearbyTransportEvents = {};
  private myIdentity: NearbyPublicIdentity | null = null;
  private settings: NearbySettings | null = null;
  private readyWaiters: Array<() => void> = [];
  private activeInvite: ActiveInviteController | null = null;
  private broadcastChannel: BroadcastChannel | null = null;

  private static readonly MANUAL_DISCONNECT_STORAGE_KEY = 'waqas_nearby_manual_disconnect_v1';

  private loadManualDisconnectPeers() {
    if (this.manualDisconnectLoaded) return;
    this.manualDisconnectLoaded = true;
    try {
      if (typeof localStorage === 'undefined') return;
      const raw = localStorage.getItem(NearbyTransportManager.MANUAL_DISCONNECT_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        parsed.forEach((id) => {
          if (typeof id === 'string' && id) this.manualDisconnectPeers.add(id);
        });
      }
    } catch {
      // Ignore storage access restrictions
    }
  }

  private persistManualDisconnectPeers() {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(
        NearbyTransportManager.MANUAL_DISCONNECT_STORAGE_KEY,
        JSON.stringify(Array.from(this.manualDisconnectPeers))
      );
    } catch {
      // Ignore storage quota errors
    }
  }

  private setManualDisconnect(peerId: string, manual: boolean) {
    this.loadManualDisconnectPeers();
    if (manual) {
      this.manualDisconnectPeers.add(peerId);
    } else {
      this.manualDisconnectPeers.delete(peerId);
    }
    this.persistManualDisconnectPeers();
  }

  private getAndroidWifiDirectBridge(): AndroidWifiDirectBridge | null {
    return getAndroidWifiDirectBridgeGlobal();
  }

  configure(params: {
    identity: NearbyPublicIdentity;
    settings: NearbySettings;
    events: NearbyTransportEvents;
  }) {
    this.loadManualDisconnectPeers();
    this.myIdentity = params.identity;
    this.settings = params.settings;
    this.events = params.events;
    this.initBroadcastChannel();
    this.attachLifecycleListeners();
    this.attachAndroidWifiDirectStatusListener();
    void this.attachNativeListeners();
    this.emitPeers();

    if (this.readyWaiters.length > 0) {
      const waiters = [...this.readyWaiters];
      this.readyWaiters = [];
      waiters.forEach((resolve) => resolve());
    }
  }

  /**
   * Detach React UI event callbacks on tab unmount WITHOUT dropping active
   * Bluetooth / Wi-Fi Direct / WebRTC offline peer connections.
   */
  detachEvents() {
    this.events = {};
  }

  private attachLifecycleListeners() {
    if (this.lifecycleListenersAttached || typeof window === 'undefined') return;
    this.lifecycleListenersAttached = true;

    const handleWakeOrOnline = () => {
      // Never disconnect on background/screen lock. On wake/return/Wi-Fi recovery,
      // grant heartbeat grace and immediately probe/reconnect paired peers.
      this.peersMap.forEach((peer) => {
        if (this.manualDisconnectPeers.has(peer.peerId) || peer.blocked) return;
        if (peer.state === 'connected') {
          this.missedHeartbeats.set(peer.peerId, 0);
          void this.sendRawPacket(peer.peerId, {
            kind: 'heartbeat-ping',
            seq: ++this.heartbeatSeq,
            sentAt: Date.now(),
          }).catch(() => {});
        } else if (isRecoveringPeerState(peer.state)) {
          this.cancelAutoReconnect(peer.peerId);
          void this.attemptAutoReconnect(peer.peerId);
        }
      });
      this.startHeartbeatMonitor();
    };

    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        handleWakeOrOnline();
      }
    };

    window.addEventListener('online', handleWakeOrOnline);
    window.addEventListener('focus', handleWakeOrOnline);
    window.addEventListener('pageshow', handleWakeOrOnline);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    this.lifecycleRemovers.push(() => {
      window.removeEventListener('online', handleWakeOrOnline);
      window.removeEventListener('focus', handleWakeOrOnline);
      window.removeEventListener('pageshow', handleWakeOrOnline);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    });
  }

  private attachAndroidWifiDirectStatusListener() {
    if (this.nativeWifiStatusListenerAttached || typeof window === 'undefined') return;
    this.nativeWifiStatusListenerAttached = true;

    const onNativeStatus = (ev: Event) => {
      const detail = (ev as CustomEvent<Record<string, unknown>>).detail || {};
      const nativeState = String(detail.state || '');
      const transportRaw = String(detail.transport || 'wifi-direct');
      const transport: NearbyTransportMethod =
        transportRaw === 'ble-gatt' ? 'ble-gatt' : 'wifi-direct';
      const deviceAddress =
        typeof detail.deviceAddress === 'string' && detail.deviceAddress
          ? detail.deviceAddress
          : undefined;
      const deviceName =
        typeof detail.deviceName === 'string' && detail.deviceName
          ? detail.deviceName
          : transport === 'ble-gatt'
            ? 'WAQAS BLE Device'
            : 'Nearby Device';
      const peerIdFromDetail =
        typeof detail.peerId === 'string' && detail.peerId ? detail.peerId : undefined;

      if (nativeState === 'discovering' || nativeState === 'discovery_failed') {
        return;
      }

      let targetPeers = Array.from(this.peersMap.values()).filter((p) => {
        if (peerIdFromDetail && p.peerId === peerIdFromDetail) return true;
        if (deviceAddress && p.nativeDeviceAddress === deviceAddress) return true;
        if (!deviceAddress && p.transport === transport) return true;
        return false;
      });

      // If an incoming BLE/Wi-Fi Direct peer connected to our server before appearing in scan list, register it honestly
      if (targetPeers.length === 0 && deviceAddress && nativeState === 'connected') {
        const peerId = `${transport}:${deviceAddress}`;
        const newPeer: NearbyPeer = {
          peerId,
          deviceName,
          username: deviceName.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24) || 'nearby_user',
          displayName: deviceName,
          platform: 'android',
          transport,
          transportStatusLabel: getTransportDisplayLabel(transport, 'connected'),
          state: 'connected',
          nativeDeviceAddress: deviceAddress,
          approxRangeLabel: getApproxRangeForTransport(transport),
          discoveredAt: Date.now(),
          lastSeenAt: Date.now(),
          lastConnectedAt: Date.now(),
          pairedAt: Date.now(),
          manuallyDisconnected: false,
          blocked: false,
        };
        void this.upsertPeer(newPeer);
        targetPeers = [newPeer];
      }
      if (targetPeers.length === 0) return;

      const now = Date.now();
      targetPeers.forEach((peer) => {
        if (peer.blocked) return;
        if (nativeState === 'connected') {
          this.setManualDisconnect(peer.peerId, false);
          this.cancelAutoReconnect(peer.peerId);
          this.markPeerAlive(peer.peerId);
          this.startHeartbeatMonitor();
          void this.upsertPeer({
            ...peer,
            nativeDeviceAddress: deviceAddress || peer.nativeDeviceAddress,
            transport,
            manuallyDisconnected: false,
            state: 'connected',
            transportStatusLabel: getTransportDisplayLabel(transport, 'connected'),
            pairedAt: peer.pairedAt || now,
            lastSeenAt: now,
            lastConnectedAt: now,
          });
        } else if (nativeState === 'manually_disconnected') {
          this.setManualDisconnect(peer.peerId, true);
          this.cancelAutoReconnect(peer.peerId);
          void this.upsertPeer({
            ...peer,
            nativeDeviceAddress: deviceAddress || peer.nativeDeviceAddress,
            manuallyDisconnected: true,
            state: 'manually-disconnected',
            transportStatusLabel: 'Manually Disconnected',
            lastSeenAt: now,
          });
          this.stopHeartbeatMonitorIfIdle();
        } else if (nativeState === 'reconnecting' || nativeState === 'connecting') {
          if (this.manualDisconnectPeers.has(peer.peerId)) return;
          void this.upsertPeer({
            ...peer,
            nativeDeviceAddress: deviceAddress || peer.nativeDeviceAddress,
            manuallyDisconnected: false,
            state: 'reconnecting',
            transportStatusLabel: 'Reconnecting',
            lastSeenAt: now,
          });
        } else if (nativeState === 'waiting_for_device') {
          if (this.manualDisconnectPeers.has(peer.peerId)) return;
          void this.upsertPeer({
            ...peer,
            nativeDeviceAddress: deviceAddress || peer.nativeDeviceAddress,
            manuallyDisconnected: false,
            state: 'waiting-for-device',
            transportStatusLabel: 'Waiting for Device',
            lastSeenAt: now,
          });
        } else if (
          nativeState === 'temporarily_disconnected' ||
          nativeState === 'disconnected' ||
          nativeState === 'connect_failed'
        ) {
          if (this.manualDisconnectPeers.has(peer.peerId)) return;
          void this.upsertPeer({
            ...peer,
            nativeDeviceAddress: deviceAddress || peer.nativeDeviceAddress,
            manuallyDisconnected: false,
            state: 'temporarily-disconnected',
            transportStatusLabel: 'Temporarily Disconnected',
            lastSeenAt: now,
          });
          this.scheduleAutoReconnect(peer.peerId, `Temporary ${transport} interruption`);
        }
      });
    };

    const onNativePeers = (ev: Event) => {
      const raw = (ev as CustomEvent<unknown>).detail;
      const list = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
      const now = Date.now();
      list.forEach((item) => {
        const addr = typeof item.deviceAddress === 'string' ? item.deviceAddress.trim() : '';
        if (!addr) return;
        const transportRaw = String(item.transport || 'wifi-direct');
        const transport: NearbyTransportMethod =
          transportRaw === 'ble-gatt' ? 'ble-gatt' : 'wifi-direct';
        const peerId = `${transport}:${addr}`;
        const existing = this.peersMap.get(peerId);
        if (existing?.blocked || this.settings?.blockedPeerIds.includes(peerId)) return;
        const preserveState = shouldPreservePeerStateOnDiscovery(existing?.state);
        const deviceName =
          typeof item.deviceName === 'string' && item.deviceName.trim()
            ? item.deviceName.trim()
            : existing?.deviceName || (transport === 'ble-gatt' ? 'WAQAS BLE Device' : 'Wi-Fi Direct Device');
        const nextState: NearbyConnectionState =
          preserveState && existing ? existing.state : item.status === 0 ? 'connected' : 'discovered';
        void this.upsertPeer({
          peerId,
          deviceName,
          username: existing?.username || deviceName.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24) || 'nearby_user',
          displayName: existing?.displayName || deviceName,
          platform: 'android',
          transport,
          transportStatusLabel:
            preserveState && existing
              ? existing.transportStatusLabel
              : getTransportDisplayLabel(transport, nextState),
          state: nextState,
          nativeDeviceAddress: addr,
          signalRssi: typeof item.rssi === 'number' ? item.rssi : existing?.signalRssi,
          approxRangeLabel: getApproxRangeForTransport(transport),
          discoveredAt: existing?.discoveredAt || now,
          lastSeenAt: now,
          lastConnectedAt: existing?.lastConnectedAt,
          pairedAt: existing?.pairedAt,
          manuallyDisconnected: existing?.manuallyDisconnected,
          blocked: false,
        });
      });
    };

    const onNativeMessage = (ev: Event) => {
      const detail = (ev as CustomEvent<Record<string, unknown>>).detail || {};
      const transportRaw = String(detail.transport || 'wifi-direct');
      const transport: NearbyTransportMethod =
        transportRaw === 'ble-gatt' ? 'ble-gatt' : 'wifi-direct';
      const deviceAddress =
        typeof detail.deviceAddress === 'string' ? detail.deviceAddress : '';
      const rawStr = typeof detail.raw === 'string' ? detail.raw : '';
      if (!rawStr) return;

      const peerId = deviceAddress ? `${transport}:${deviceAddress}` : `${transport}:peer`;
      const existingPeer = this.peersMap.get(peerId) ||
        Array.from(this.peersMap.values()).find(
          (p) => p.nativeDeviceAddress === deviceAddress || (p.transport === transport && p.state === 'connected')
        );
      const resolvedPeerId = existingPeer?.peerId || peerId;
      this.markPeerAlive(resolvedPeerId);

      void (async () => {
        try {
          const packet = JSON.parse(rawStr) as NearbyWirePacket;
          if (packet && typeof packet === 'object' && 'kind' in packet) {
            await this.handleIncomingWirePacket(resolvedPeerId, transport, packet);
            return;
          }
        } catch {
          // Plain text fallback handled below
        }
        const msg: NearbyMessage = {
          id: `nmsg_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`,
          conversationId: `dm:${resolvedPeerId}`,
          senderId: resolvedPeerId,
          senderName: existingPeer?.displayName || 'Nearby Device',
          type: 'text',
          text: rawStr,
          isEncrypted: false,
          timestamp: Date.now(),
          deliveryStatus: 'delivered',
          transportUsed: transport,
        };
        await saveNearbyMessage(msg);
        this.events.onMessageReceived?.(msg);
      })();
    };

    const onNativeMessageAck = (ev: Event) => {
      const detail = (ev as CustomEvent<Record<string, unknown>>).detail || {};
      const messageId = typeof detail.messageId === 'string' ? detail.messageId.trim() : '';
      if (!messageId) return;
      void updateNearbyMessageStatus(messageId, 'delivered');
      this.events.onMessageStatusChanged?.(messageId, 'delivered');
    };

    window.addEventListener('waqas:nearby-native-status', onNativeStatus);
    window.addEventListener('waqas:nearby-native-peers', onNativePeers);
    window.addEventListener('waqas:nearby-native-message', onNativeMessage);
    window.addEventListener('waqas:nearby-native-message-ack', onNativeMessageAck);
    this.nativeWifiStatusRemover = () => {
      window.removeEventListener('waqas:nearby-native-status', onNativeStatus);
      window.removeEventListener('waqas:nearby-native-peers', onNativePeers);
      window.removeEventListener('waqas:nearby-native-message', onNativeMessage);
      window.removeEventListener('waqas:nearby-native-message-ack', onNativeMessageAck);
    };
  }

  private markPeerAlive(peerId: string) {
    this.lastPeerActivityAt.set(peerId, Date.now());
    this.missedHeartbeats.set(peerId, 0);
  }

  private startHeartbeatMonitor() {
    if (this.heartbeatTimer !== null) return;
    if (typeof setInterval === 'undefined') return;
    this.heartbeatTimer = setInterval(() => {
      void this.runHeartbeatTick();
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeatMonitorIfIdle() {
    let hasActive = false;
    this.peersMap.forEach((peer) => {
      if (
        peer.state === 'connected' ||
        peer.state === 'reconnecting' ||
        peer.state === 'temporarily-disconnected'
      ) {
        hasActive = true;
      }
    });
    if (!hasActive && this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async runHeartbeatTick() {
    const now = Date.now();
    this.heartbeatSeq += 1;
    const seq = this.heartbeatSeq;

    for (const peer of Array.from(this.peersMap.values())) {
      if (peer.state !== 'connected') continue;
      if (this.manualDisconnectPeers.has(peer.peerId)) continue;

      const lastSeen = this.lastPeerActivityAt.get(peer.peerId) ?? peer.lastConnectedAt ?? peer.lastSeenAt;
      const idleMs = now - lastSeen;

      // Send a lightweight ping so both sides stay responsive through NAT/idle radio sleep.
      const sent = await this.sendRawPacket(peer.peerId, {
        kind: 'heartbeat-ping',
        seq,
        sentAt: now,
      }).catch(() => false);

      if (!sent && idleMs >= HEARTBEAT_INTERVAL_MS * 2) {
        const misses = (this.missedHeartbeats.get(peer.peerId) ?? 0) + 1;
        this.missedHeartbeats.set(peer.peerId, misses);
        if (misses >= HEARTBEAT_MISS_LIMIT) {
          this.handleUnexpectedDrop(peer.peerId, 'Connection heartbeat timed out');
        }
        continue;
      }

      // If no packet (chat/media/pong) has arrived within a generous window, increment miss count.
      if (idleMs >= HEARTBEAT_INTERVAL_MS * 2) {
        const misses = (this.missedHeartbeats.get(peer.peerId) ?? 0) + 1;
        this.missedHeartbeats.set(peer.peerId, misses);
        if (misses >= HEARTBEAT_MISS_LIMIT) {
          this.handleUnexpectedDrop(peer.peerId, 'No heartbeat response from peer');
        }
      }
    }

    this.stopHeartbeatMonitorIfIdle();
  }

  private cancelAutoReconnect(peerId: string) {
    const existingTimer = this.reconnectTimers.get(peerId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.reconnectTimers.delete(peerId);
    }
    this.reconnectAttempts.delete(peerId);
  }

  private handleUnexpectedDrop(peerId: string, reason?: string) {
    if (this.manualDisconnectPeers.has(peerId)) return;
    const existing = this.peersMap.get(peerId);
    if (!existing || existing.blocked) return;

    this.scheduleAutoReconnect(peerId, reason);
  }

  private scheduleAutoReconnect(peerId: string, reason?: string) {
    if (this.manualDisconnectPeers.has(peerId)) return;
    const existing = this.peersMap.get(peerId);
    if (!existing || existing.blocked) return;
    if (this.reconnectTimers.has(peerId)) return;

    const nextAttempt = (this.reconnectAttempts.get(peerId) ?? 0) + 1;
    this.reconnectAttempts.set(peerId, nextAttempt);

    // Never permanently give up or forget a paired peer!
    // During fast retries show "Reconnecting"; afterwards keep polling every MAX_RECONNECT_DELAY_MS
    // and show "Waiting for Device" honestly until either reconnected or manually disconnected.
    const nextState: NearbyConnectionState =
      nextAttempt <= FAST_RECONNECT_ATTEMPTS ? 'reconnecting' : 'waiting-for-device';
    const nextLabel =
      nextState === 'reconnecting' ? 'Reconnecting' : 'Waiting for Device';

    if (existing.state !== nextState) {
      void this.upsertPeer({
        ...existing,
        manuallyDisconnected: false,
        state: nextState,
        transportStatusLabel: nextLabel,
        lastSeenAt: Date.now(),
      });
      if (nextAttempt === 1 || nextAttempt === FAST_RECONNECT_ATTEMPTS + 1) {
        void appendNearbyHistory({
          id: `hist_${Date.now()}_${peerId}`,
          peerId,
          deviceName: existing.deviceName,
          username: existing.username,
          transport: existing.transport,
          event: nextState,
          note:
            reason ||
            (nextState === 'waiting-for-device'
              ? 'Waiting for paired device to return in range'
              : 'Temporary connection drop; reconnecting automatically'),
          timestamp: Date.now(),
        }).catch(() => {});
      }
    }

    const delayMs = getReconnectBackoffMs(nextAttempt);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(peerId);
      void this.attemptAutoReconnect(peerId);
    }, delayMs);
    this.reconnectTimers.set(peerId, timer);
  }

  private async attemptAutoReconnect(peerId: string) {
    if (this.manualDisconnectPeers.has(peerId)) return;
    const peer = this.peersMap.get(peerId);
    if (!peer || peer.blocked) return;
    if (peer.state === 'connected') {
      this.cancelAutoReconnect(peerId);
      return;
    }

    // 1. Native Android Wi-Fi Direct saved-peer reconnection (works across screen-off / range return)
    const androidWd = this.getAndroidWifiDirectBridge();
    if (peer.transport === 'wifi-direct' && androidWd?.reconnectSavedPeer && peer.nativeDeviceAddress) {
      try {
        androidWd.reconnectSavedPeer(peer.nativeDeviceAddress);
      } catch {
        // Keep retrying below
      }
      this.scheduleAutoReconnect(peerId, 'Waiting for Wi-Fi Direct peer to return in range');
      return;
    }

    // 2. Capacitor native Nearby / Multipeer bridge reconnection
    const bridge = getNativeBridge();
    if (bridge && peer.transport !== 'webrtc-local-p2p' && peer.transport !== 'web-bluetooth' && this.myIdentity) {
      try {
        await bridge.reconnectPeer({ peerId, identity: this.myIdentity });
      } catch {
        this.scheduleAutoReconnect(peerId, 'Temporary wireless drop');
        return;
      }
      // Keep monitoring in case native connect does not immediately emit connected
      this.scheduleAutoReconnect(peerId, 'Waiting for paired device response');
      return;
    }

    // 3. Web Bluetooth GATT automatic reconnect
    if (peer.transport === 'web-bluetooth') {
      const ble = this.bleSessions.get(peerId);
      if (ble?.device?.gatt) {
        try {
          if (!ble.device.gatt.connected) {
            await ble.device.gatt.connect();
          }
          if (ble.device.gatt.connected) {
            this.cancelAutoReconnect(peerId);
            this.markPeerAlive(peerId);
            await this.upsertPeer({
              ...peer,
              manuallyDisconnected: false,
              state: 'connected',
              transportStatusLabel: getTransportDisplayLabel('web-bluetooth', 'connected'),
              lastSeenAt: Date.now(),
              lastConnectedAt: Date.now(),
            });
            this.startHeartbeatMonitor();
            return;
          }
        } catch {
          // Retry with capped backoff
        }
        this.scheduleAutoReconnect(peerId, 'Bluetooth temporarily out of reach');
        return;
      }
    }

    // 4. WebRTC Local P2P ICE restart / recovery
    if (peer.transport === 'webrtc-local-p2p') {
      const rtc = this.webRtcSessions.get(peerId);
      if (rtc?.dc && rtc.dc.readyState === 'open') {
        this.cancelAutoReconnect(peerId);
        this.markPeerAlive(peerId);
        await this.upsertPeer({
          ...peer,
          manuallyDisconnected: false,
          state: 'connected',
          transportStatusLabel: getTransportDisplayLabel('webrtc-local-p2p', 'connected'),
          lastSeenAt: Date.now(),
          lastConnectedAt: Date.now(),
        });
        this.startHeartbeatMonitor();
        return;
      }
      if (rtc && rtc.pc.connectionState !== 'closed') {
        try {
          rtc.pc.restartIce?.();
        } catch {
          // ignore if unsupported
        }
        this.scheduleAutoReconnect(peerId, 'Local Wi-Fi P2P temporarily interrupted');
        return;
      }
    }

    // No live socket handle yet — keep the paired device remembered in "Waiting for Device"
    // and continue periodic checks (never forget the peer or stop retrying until manual Disconnect).
    const currentAttempts = this.reconnectAttempts.get(peerId) ?? 0;
    if (currentAttempts >= FAST_RECONNECT_ATTEMPTS && peer.state !== 'waiting-for-device') {
      await this.upsertPeer({
        ...peer,
        manuallyDisconnected: false,
        state: 'waiting-for-device',
        transportStatusLabel: 'Waiting for Device',
        lastSeenAt: Date.now(),
      });
    }
    this.scheduleAutoReconnect(peerId, 'Waiting for paired device to come back online/in range');
  }

  private async waitUntilReady(timeoutMs = 7000): Promise<NearbyPublicIdentity> {
    if (this.myIdentity) return this.myIdentity;
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.readyWaiters = this.readyWaiters.filter((fn) => fn !== onReady);
        reject(new Error('Device identity is still loading. Please try again in a moment.'));
      }, timeoutMs);
      const onReady = () => {
        window.clearTimeout(timer);
        resolve();
      };
      this.readyWaiters.push(onReady);
    });
    if (!this.myIdentity) {
      throw new Error('Device identity is not initialized yet.');
    }
    return this.myIdentity;
  }

  private trackSeenId(set: Set<string>, id: string): boolean {
    if (!id) return false;
    if (set.has(id)) return true;
    set.add(id);
    if (set.size > 2000) {
      const first = set.values().next().value;
      if (first) set.delete(first);
    }
    return false;
  }

  private initBroadcastChannel() {
    if (this.broadcastChannel || typeof BroadcastChannel === 'undefined') return;
    try {
      const ch = new BroadcastChannel(PAIRING_BROADCAST_CHANNEL);
      ch.onmessage = async (ev: MessageEvent<BroadcastPairingMessage>) => {
        const msg = ev.data;
        if (!msg || msg.channel !== PAIRING_BROADCAST_CHANNEL) return;
        const ctrl = this.activeInvite;
        if (!ctrl) return;
        const codeMatch =
          msg.pairingCode && normalizePairingCode(msg.pairingCode) === ctrl.invite.pairingCode;
        const idMatch = msg.inviteId && msg.inviteId === ctrl.invite.inviteId;
        if (!codeMatch && !idMatch) return;

        if (msg.type === 'resolve-request') {
          if (ctrl.invite.status === 'cancelled') {
            ch.postMessage({
              channel: PAIRING_BROADCAST_CHANNEL,
              type: 'resolve-response',
              nonce: msg.nonce,
              ok: false,
              error: 'This invitation was cancelled by the host.',
            } satisfies BroadcastPairingMessage);
            return;
          }
          if (Date.now() > ctrl.invite.expiresAt || ctrl.invite.status === 'expired') {
            this.markInviteExpired(ctrl.invite.inviteId);
            ch.postMessage({
              channel: PAIRING_BROADCAST_CHANNEL,
              type: 'resolve-response',
              nonce: msg.nonce,
              ok: false,
              error: 'This invitation has expired. Ask your friend to tap Refresh Code.',
            } satisfies BroadcastPairingMessage);
            return;
          }
          if (ctrl.invite.status === 'connected' || ctrl.invite.status === 'connecting') {
            ch.postMessage({
              channel: PAIRING_BROADCAST_CHANNEL,
              type: 'resolve-response',
              nonce: msg.nonce,
              ok: false,
              error: 'This pairing invitation has already been used.',
            } satisfies BroadcastPairingMessage);
            return;
          }
          if (this.myIdentity) {
            ch.postMessage({
              channel: PAIRING_BROADCAST_CHANNEL,
              type: 'resolve-response',
              nonce: msg.nonce,
              ok: true,
              inviteId: ctrl.invite.inviteId,
              pairingCode: ctrl.invite.pairingCode,
              hostIdentity: this.myIdentity,
              offerSdp: ctrl.offerSdp,
              expiresAt: ctrl.invite.expiresAt,
            } satisfies BroadcastPairingMessage);
          }
          return;
        }

        if (msg.type === 'accept-request' && msg.peerIdentity && msg.answerSdp) {
          if (
            ctrl.invite.status !== 'waiting' ||
            Date.now() > ctrl.invite.expiresAt
          ) {
            ch.postMessage({
              channel: PAIRING_BROADCAST_CHANNEL,
              type: 'accept-ack',
              nonce: msg.nonce,
              ok: false,
              error: 'Invitation is no longer active.',
            } satisfies BroadcastPairingMessage);
            return;
          }
          try {
            await this.handleAcceptedInvite(
              ctrl.invite.inviteId,
              msg.peerIdentity,
              msg.answerSdp
            );
            ch.postMessage({
              channel: PAIRING_BROADCAST_CHANNEL,
              type: 'accept-ack',
              nonce: msg.nonce,
              ok: true,
            } satisfies BroadcastPairingMessage);
          } catch (err) {
            ch.postMessage({
              channel: PAIRING_BROADCAST_CHANNEL,
              type: 'accept-ack',
              nonce: msg.nonce,
              ok: false,
              error: err instanceof Error ? err.message : 'Failed to complete pairing.',
            } satisfies BroadcastPairingMessage);
          }
          return;
        }

        if (msg.type === 'reject-request') {
          this.events.onStatusBanner?.({
            type: 'warn',
            text: 'Nearby peer declined the pairing invitation.',
          });
        }
      };
      this.broadcastChannel = ch;
    } catch {
      // BroadcastChannel optional
    }
  }

  seedStoredPeers(stored: NearbyPeer[]) {
    this.loadManualDisconnectPeers();
    stored.forEach((p) => {
      // Never overwrite an active or recovering live in-memory session when returning to the Nearby tab.
      const existing = this.peersMap.get(p.peerId);
      if (
        existing &&
        (existing.state === 'connected' ||
          existing.state === 'connecting' ||
          isRecoveringPeerState(existing.state))
      ) {
        return;
      }

      const isManual =
        Boolean(p.manuallyDisconnected) ||
        p.state === 'manually-disconnected' ||
        this.manualDisconnectPeers.has(p.peerId);

      if (isManual && !this.manualDisconnectPeers.has(p.peerId)) {
        this.manualDisconnectPeers.add(p.peerId);
      }

      const wasPaired = Boolean(p.pairedAt || p.lastConnectedAt);
      let nextState: NearbyConnectionState;
      if (p.blocked) {
        nextState = 'blocked';
      } else if (isManual) {
        nextState = 'manually-disconnected';
      } else if (
        wasPaired &&
        (p.state === 'connected' ||
          p.state === 'connecting' ||
          isRecoveringPeerState(p.state) ||
          p.state === 'disconnected')
      ) {
        nextState = 'waiting-for-device';
      } else {
        nextState = p.state;
      }

      const normalized: NearbyPeer = {
        ...p,
        manuallyDisconnected: isManual,
        state: nextState,
        transportStatusLabel: p.blocked
          ? 'Blocked'
          : getTransportDisplayLabel(p.transport, nextState),
      };
      this.peersMap.set(p.peerId, normalized);

      // Automatically attempt to restore remembered paired devices that were NOT manually disconnected.
      if (nextState === 'waiting-for-device' && !isManual && !p.blocked) {
        this.scheduleAutoReconnect(p.peerId, 'Restoring previous paired connection');
      }
    });
    this.emitPeers();
  }

  getPeers(): NearbyPeer[] {
    return Array.from(this.peersMap.values()).sort((a, b) => {
      if (a.state === 'connected' && b.state !== 'connected') return -1;
      if (b.state === 'connected' && a.state !== 'connected') return 1;
      return b.lastSeenAt - a.lastSeenAt;
    });
  }

  getScanningState(): boolean {
    return this.isScanning;
  }

  getActiveInvite(): OfflinePairingInvite | null {
    return this.activeInvite?.invite || null;
  }

  private emitPeers() {
    this.events.onPeersUpdated?.(this.getPeers());
  }

  private emitActiveInvite() {
    this.events.onInviteUpdated?.(this.activeInvite ? { ...this.activeInvite.invite } : null);
  }

  private async upsertPeer(peer: NearbyPeer) {
    if (this.settings?.blockedPeerIds.includes(peer.peerId)) {
      peer.blocked = true;
      peer.state = 'blocked';
      peer.transportStatusLabel = 'Blocked';
    }
    this.peersMap.set(peer.peerId, peer);
    await saveNearbyPeer(peer).catch(() => {});
    this.emitPeers();
  }

  async requestPlatformPermissions(): Promise<NearbyPlatformCapabilities> {
    const bridge = getNativeBridge();
    if (bridge) {
      try {
        const res = await bridge.requestPermissions();
        const anyDenied =
          res.bluetooth === 'denied' ||
          res.nearbyWifi === 'denied' ||
          res.camera === 'denied';
        if (res.message) {
          this.events.onStatusBanner?.({
            type: anyDenied ? 'error' : 'info',
            text: res.message,
          });
        } else {
          this.events.onStatusBanner?.({
            type: anyDenied ? 'error' : 'info',
            text: anyDenied
              ? 'Some wireless or camera permissions were denied. Tap Open App Settings to enable them.'
              : 'Nearby Devices, Wi-Fi, and Camera permissions updated.',
          });
        }
      } catch (err) {
        this.events.onStatusBanner?.({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'Could not request native Bluetooth / Nearby permissions.',
        });
      }
      const caps = await detectNearbyCapabilities();
      this.events.onCapabilitiesUpdated?.(caps);
      return caps;
    }

    const androidBridge = this.getAndroidWifiDirectBridge();
    if (androidBridge?.requestPermissions) {
      try {
        const payload = await new Promise<ParsedAndroidPermissionsPayload | null>((resolve) => {
          let settled = false;
          const finish = (data: ParsedAndroidPermissionsPayload | null) => {
            if (settled) return;
            settled = true;
            window.removeEventListener('waqas:nearby-native-permissions', onPermEvent);
            window.clearTimeout(timer);
            resolve(data);
          };
          const onPermEvent = (ev: Event) => {
            const detail = (ev as CustomEvent<unknown>).detail;
            finish(parseAndroidPermissionsPayload(detail));
          };
          const timer = window.setTimeout(() => {
            const fallback = androidBridge.getPermissionsJson
              ? parseAndroidPermissionsPayload(androidBridge.getPermissionsJson())
              : null;
            finish(fallback);
          }, 15000);
          window.addEventListener('waqas:nearby-native-permissions', onPermEvent);
          try {
            androidBridge.requestPermissions?.();
          } catch {
            finish(null);
          }
        });

        if (payload) {
          const anyDenied =
            payload.bluetooth === 'denied' ||
            payload.nearbyWifi === 'denied' ||
            payload.camera === 'denied';
          this.events.onStatusBanner?.({
            type: anyDenied ? 'error' : 'info',
            text:
              payload.message ||
              (anyDenied
                ? 'Some permissions were denied. Tap Open App Settings to enable them.'
                : 'Nearby Devices, Wi-Fi, and Camera permissions granted.'),
          });
        } else {
          this.events.onStatusBanner?.({
            type: 'warn',
            text: 'Permission prompt opened. If it did not appear, tap Open App Settings.',
          });
        }
      } catch (err) {
        this.events.onStatusBanner?.({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'Could not request Android wireless permissions.',
        });
      }
      const caps = await detectNearbyCapabilities();
      this.events.onCapabilitiesUpdated?.(caps);
      return caps;
    }

    // Pure web browser / Android Chrome / PWA: request real Camera permission for QR scanning
    // and clearly explain native Android Bluetooth / Wi-Fi Direct limitations.
    let cameraResult: 'granted' | 'denied' | 'unsupported' = 'unsupported';
    if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function') {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
        });
        stream.getTracks().forEach((track) => track.stop());
        cameraResult = 'granted';
      } catch (err) {
        const name = err instanceof DOMException ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          cameraResult = 'denied';
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          cameraResult = 'unsupported';
        } else {
          cameraResult = 'denied';
        }
      }
    }

    const caps = await detectNearbyCapabilities();
    // Reflect immediate getUserMedia result even if navigator.permissions lags on some browsers.
    if (cameraResult === 'granted' || cameraResult === 'denied') {
      caps.permissions.camera = cameraResult;
    }
    const btHint = caps.supportsWebBluetooth
      ? 'For Bluetooth devices, tap "Scan BLE Device" above to open the browser Bluetooth picker.'
      : 'Native Android Bluetooth / Wi-Fi Direct permissions require the installed WAQAS CHAT Android APK.';

    if (cameraResult === 'granted') {
      this.events.onStatusBanner?.({
        type: 'info',
        text: `Camera permission granted for QR scanning. ${btHint}`,
      });
    } else if (cameraResult === 'denied') {
      this.events.onStatusBanner?.({
        type: 'error',
        text: `Camera permission was denied in your browser. Open browser Site Settings (lock icon in address bar → Permissions) to allow Camera. ${btHint}`,
      });
    } else {
      this.events.onStatusBanner?.({
        type: 'warn',
        text: `No camera permission API available here. ${btHint}`,
      });
    }

    this.events.onCapabilitiesUpdated?.(caps);
    return caps;
  }

  async openAppSettings(): Promise<boolean> {
    const bridge = getNativeBridge();
    if (bridge?.openAppSettings) {
      try {
        const res = await bridge.openAppSettings();
        if (res.ok) return true;
      } catch {
        // Fall through to honest guidance
      }
    }

    const androidBridge = this.getAndroidWifiDirectBridge();
    if (androidBridge?.openAppSettings) {
      try {
        const opened = androidBridge.openAppSettings();
        if (opened) return true;
      } catch {
        // Fall through to honest guidance
      }
    }

    this.events.onStatusBanner?.({
      type: 'warn',
      text: 'Web browsers cannot open phone App Settings directly. Tap the lock/tune icon beside the address bar → Permissions → allow Camera, Nearby devices, and Location (or open Android Settings → Apps → Chrome / WAQAS CHAT → Permissions).',
    });
    return false;
  }

  private async attachNativeListeners() {
    const bridge = getNativeBridge();
    if (!bridge?.addListener || this.nativeListenersAttached) return;
    this.nativeListenersAttached = true;

    const r1 = await bridge.addListener('peerFound', (data) => {
      const peerId = String(data.peerId || '');
      if (!peerId || this.settings?.blockedPeerIds.includes(peerId)) return;
      const transport = (data.transport as NearbyTransportMethod) || 'nearby-connections';
      const existing = this.peersMap.get(peerId);
      const preserveState = shouldPreservePeerStateOnDiscovery(existing?.state);
      const nextState: NearbyConnectionState = preserveState && existing ? existing.state : 'discovered';
      const nextPeer: NearbyPeer = {
        peerId,
        deviceName: String(data.deviceName || existing?.deviceName || 'Nearby Device'),
        username: String(data.username || existing?.username || 'waqas_user'),
        displayName: String(data.displayName || data.deviceName || existing?.displayName || 'Nearby User'),
        photoUrl: typeof data.photoUrl === 'string' ? data.photoUrl : existing?.photoUrl,
        publicKeyJwk:
          typeof data.publicKeyJwk === 'string'
            ? data.publicKeyJwk
            : existing?.publicKeyJwk,
        platform: (data.platform as 'android' | 'ios' | 'web') || existing?.platform || 'android',
        transport,
        transportStatusLabel: preserveState && existing
          ? existing.transportStatusLabel
          : getTransportDisplayLabel(transport, nextState),
        state: nextState,
        signalRssi: typeof data.rssi === 'number' ? data.rssi : existing?.signalRssi,
        approxRangeLabel: getApproxRangeForTransport(transport),
        discoveredAt: existing?.discoveredAt || Date.now(),
        lastSeenAt: Date.now(),
        lastConnectedAt: existing?.lastConnectedAt,
        blocked: false,
      };
      this.upsertPeer(nextPeer);
    });

    const r2 = await bridge.addListener('connectionRequested', (data) => {
      const peerId = String(data.peerId || '');
      if (!peerId) return;
      if (this.settings?.blockedPeerIds.includes(peerId)) {
        bridge.rejectConnection({ requestId: String(data.requestId || peerId), peerId }).catch(() => {});
        return;
      }
      const existing = this.peersMap.get(peerId);
      if (existing?.state === 'connected') return;
      const transport = (data.transport as NearbyTransportMethod) || 'nearby-connections';
      const peer: NearbyPeer = {
        peerId,
        deviceName: String(data.deviceName || 'Nearby Device'),
        username: String(data.username || 'waqas_user'),
        displayName: String(data.displayName || data.deviceName || 'Nearby User'),
        photoUrl: typeof data.photoUrl === 'string' ? data.photoUrl : undefined,
        publicKeyJwk:
          typeof data.publicKeyJwk === 'string' ? data.publicKeyJwk : undefined,
        platform: (data.platform as 'android' | 'ios' | 'web') || 'android',
        transport,
        transportStatusLabel: 'Approval Required',
        state: 'request-received',
        approxRangeLabel: getApproxRangeForTransport(transport),
        discoveredAt: Date.now(),
        lastSeenAt: Date.now(),
        blocked: false,
      };
      this.upsertPeer(peer);
      this.events.onIncomingRequest?.({
        requestId: String(data.requestId || `${peerId}_${Date.now()}`),
        peer,
        direction: 'incoming',
        transport,
        receivedAt: Date.now(),
      });
    });

    const r3 = await bridge.addListener('connectionStateChanged', (data) => {
      const peerId = String(data.peerId || '');
      const state = (data.state as NearbyConnectionState) || 'disconnected';
      const transport = (data.transport as NearbyTransportMethod) || 'nearby-connections';
      const existing = this.peersMap.get(peerId);
      if (!existing) return;

      this.inFlightConnectPeers.delete(peerId);
      if (state === 'connected') {
        this.setManualDisconnect(peerId, false);
        this.cancelAutoReconnect(peerId);
        this.markPeerAlive(peerId);
        this.startHeartbeatMonitor();
      } else if (state === 'manually-disconnected') {
        this.setManualDisconnect(peerId, true);
        this.cancelAutoReconnect(peerId);
        this.stopHeartbeatMonitorIfIdle();
      } else if (state === 'disconnected' || state === 'temporarily-disconnected') {
        if (!this.manualDisconnectPeers.has(peerId)) {
          this.handleUnexpectedDrop(peerId, 'Temporary wireless interruption');
          return;
        }
        this.cancelAutoReconnect(peerId);
        this.stopHeartbeatMonitorIfIdle();
      } else if (isRecoveringPeerState(state)) {
        this.startHeartbeatMonitor();
      }

      if (existing.state === state && existing.transport === transport) {
        return;
      }

      const updated: NearbyPeer = {
        ...existing,
        transport,
        state,
        manuallyDisconnected: state === 'manually-disconnected' ? true : existing.manuallyDisconnected,
        pairedAt: state === 'connected' ? existing.pairedAt || Date.now() : existing.pairedAt,
        transportStatusLabel: getTransportDisplayLabel(transport, state),
        lastSeenAt: Date.now(),
        lastConnectedAt: state === 'connected' ? Date.now() : existing.lastConnectedAt,
      };
      this.upsertPeer(updated);
      appendNearbyHistory({
        id: `hist_${Date.now()}_${peerId}`,
        peerId,
        deviceName: updated.deviceName,
        username: updated.username,
        transport,
        event:
          state === 'connected'
            ? 'connected'
            : state === 'reconnecting'
              ? 'reconnecting'
              : state === 'temporarily-disconnected'
                ? 'temporarily-disconnected'
                : state === 'waiting-for-device'
                  ? 'waiting-for-device'
                  : state === 'manually-disconnected'
                    ? 'manually-disconnected'
                    : state === 'rejected'
                      ? 'request-rejected'
                      : 'disconnected',
        note: updated.transportStatusLabel,
        timestamp: Date.now(),
      }).catch(() => {});
    });

    const r4 = await bridge.addListener('payloadReceived', (data) => {
      const peerId = String(data.peerId || '');
      const rawPayload = String(data.payload || '');
      const transport = (data.transport as NearbyTransportMethod) || 'nearby-connections';
      if (!peerId || !rawPayload) return;
      try {
        const packet = JSON.parse(rawPayload) as NearbyWirePacket;
        this.handleIncomingWirePacket(peerId, transport, packet);
      } catch {
        // Ignore malformed packet
      }
    });

    const r5 = await bridge.addListener('invitationAccepted', (data) => {
      const inviteId = String(data.inviteId || '');
      const peerIdentity = data.peerIdentity as unknown as NearbyPublicIdentity | undefined;
      const answerSdp = data.answerSdp as unknown as RTCSessionDescriptionInit | undefined;
      if (inviteId && peerIdentity?.peerId && answerSdp?.sdp) {
        this.handleAcceptedInvite(inviteId, peerIdentity, answerSdp).catch(() => {});
      }
    });

    const r6 = await bridge.addListener('invitationRejected', (data) => {
      const inviteId = String(data.inviteId || '');
      if (this.activeInvite?.invite.inviteId === inviteId) {
        this.events.onStatusBanner?.({
          type: 'warn',
          text: 'Nearby device declined the invitation.',
        });
      }
    });

    this.nativeRemovers.push(
      r1.remove,
      r2.remove,
      r3.remove,
      r4.remove,
      r5.remove,
      r6.remove
    );
  }

  async startScanning(): Promise<void> {
    if (!this.myIdentity || !this.settings) return;
    if (!this.settings.discoveryEnabled) {
      this.events.onStatusBanner?.({
        type: 'warn',
        text: 'Nearby Discovery is turned OFF in Nearby Settings. Turn it ON to scan.',
      });
      return;
    }

    this.isScanning = true;
    const bridge = getNativeBridge();
    if (bridge) {
      try {
        await this.attachNativeListeners();
        await bridge.startDiscovery({
          identity: this.myIdentity,
          invisibleMode: this.settings.invisibleMode,
          autoSelectFastest: this.settings.autoSelectFastestTransport,
        });
        this.events.onStatusBanner?.({
          type: 'info',
          text: 'Native Nearby wireless discovery is active (Bluetooth / Wi-Fi Peer-to-Peer).',
        });
        return;
      } catch (err) {
        this.isScanning = false;
        this.events.onStatusBanner?.({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'Native nearby discovery could not start. Check Bluetooth & Location/Nearby permissions.',
        });
        return;
      }
    }

    const androidBridge = this.getAndroidWifiDirectBridge();
    if (androidBridge?.startDiscovery) {
      try {
        androidBridge.setLocalIdentityJson?.(JSON.stringify(this.myIdentity));
        const started = androidBridge.startDiscovery();
        if (started) {
          this.events.onStatusBanner?.({
            type: 'info',
            text: 'Scanning natively via Android Bluetooth LE & Wi-Fi Direct (no internet needed).',
          });
        } else {
          this.isScanning = false;
          this.events.onStatusBanner?.({
            type: 'warn',
            text: 'Turn ON Bluetooth / Wi-Fi and grant Nearby permissions to discover Android phones.',
          });
        }
      } catch (err) {
        this.isScanning = false;
        this.events.onStatusBanner?.({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'Could not start native Android Bluetooth LE / Wi-Fi Direct discovery.',
        });
      }
      const updatedCaps = await detectNearbyCapabilities();
      this.events.onCapabilitiesUpdated?.(updatedCaps);
      return;
    }

    const caps = await detectNearbyCapabilities();
    if (caps.supportsWebBluetooth) {
      this.events.onStatusBanner?.({
        type: 'info',
        text: 'Ready to connect. Tap "Invite Nearby Device" or "Join via QR / Code" to pair over local Wi-Fi or Hotspot.',
      });
    } else {
      this.events.onStatusBanner?.({
        type: 'info',
        text: 'Use "Invite Nearby Device" or "Join via QR / Code" to pair directly on the same Wi-Fi or Mobile Hotspot.',
      });
    }
  }

  async stopScanning(): Promise<void> {
    this.isScanning = false;
    const bridge = getNativeBridge();
    if (bridge) {
      await bridge.stopDiscovery().catch(() => {});
    }
    const androidBridge = this.getAndroidWifiDirectBridge();
    if (androidBridge?.stopDiscovery) {
      try {
        androidBridge.stopDiscovery();
      } catch {
        // ignore
      }
    }
  }

  // Real browser Web Bluetooth BLE scan (Chromium / Android Chrome)
  async scanWebBluetoothDevice(): Promise<NearbyPeer | null> {
    const navBt = navigator as NavigatorWithBluetooth;
    if (!navBt.bluetooth?.requestDevice) {
      this.events.onStatusBanner?.({
        type: 'error',
        text: 'Web Bluetooth is not supported in this browser. Use "Invite Nearby Device" / "Join via QR / Code" on Wi-Fi or Hotspot.',
      });
      return null;
    }

    try {
      const device = await navBt.bluetooth.requestDevice({
        filters: [{ services: [WAQAS_NEARBY_BLE_SERVICE] }],
        optionalServices: [WAQAS_NEARBY_BLE_SERVICE],
      });

      if (!device.gatt) {
        throw new Error('Selected Bluetooth device does not expose a GATT server.');
      }

      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(WAQAS_NEARBY_BLE_SERVICE);
      const idChar = await service.getCharacteristic(WAQAS_NEARBY_BLE_IDENTITY_CHAR);
      const txChar = await service.getCharacteristic(WAQAS_NEARBY_BLE_TX_CHAR);
      const rxChar = await service.getCharacteristic(WAQAS_NEARBY_BLE_RX_CHAR);

      const idBytes = await idChar.readValue();
      const idJson = new TextDecoder().decode(idBytes.buffer);
      const peerIdMeta = JSON.parse(idJson) as Partial<NearbyPublicIdentity>;

      const peerId = peerIdMeta.peerId || `ble_${device.id}`;
      if (this.settings?.blockedPeerIds.includes(peerId)) {
        device.gatt.disconnect();
        this.events.onStatusBanner?.({
          type: 'warn',
          text: 'This Bluetooth peer is in your blocked list.',
        });
        return null;
      }

      await rxChar.startNotifications();
      rxChar.addEventListener('characteristicvaluechanged', (ev) => {
        const val = ev.target.value;
        if (!val) return;
        const chunk = new TextDecoder().decode(val.buffer);
        const buf = `${this.bleTextBuffers.get(peerId) || ''}${chunk}`;
        const lines = buf.split('\n');
        const remainder = lines.pop() || '';
        this.bleTextBuffers.set(peerId, remainder);
        lines.forEach((line) => {
          if (!line.trim()) return;
          try {
            const packet = JSON.parse(line) as NearbyWirePacket;
            this.handleIncomingWirePacket(peerId, 'web-bluetooth', packet);
          } catch {
            // ignore partial frame
          }
        });
      });

      device.addEventListener('gattserverdisconnected', () => {
        const existing = this.peersMap.get(peerId);
        if (this.manualDisconnectPeers.has(peerId)) {
          this.bleSessions.delete(peerId);
          this.cancelAutoReconnect(peerId);
          if (existing) {
            this.upsertPeer({
              ...existing,
              manuallyDisconnected: true,
              state: 'manually-disconnected',
              transportStatusLabel: 'Manually Disconnected',
              lastSeenAt: Date.now(),
            });
          }
          this.stopHeartbeatMonitorIfIdle();
          return;
        }
        // Keep the BLE device reference so we can attempt automatic reconnection.
        this.handleUnexpectedDrop(peerId, 'Bluetooth link temporarily dropped');
      });

      this.setManualDisconnect(peerId, false);
      this.cancelAutoReconnect(peerId);
      this.markPeerAlive(peerId);
      this.startHeartbeatMonitor();

      this.bleSessions.set(peerId, { peerId, device, txChar, rxChar });

      const peer: NearbyPeer = {
        peerId,
        deviceName: peerIdMeta.deviceName || device.name || 'WAQAS BLE Peer',
        username: peerIdMeta.username || 'ble_peer',
        displayName: peerIdMeta.displayName || device.name || 'WAQAS BLE Peer',
        photoUrl: peerIdMeta.photoUrl,
        publicKeyJwk: peerIdMeta.publicKeyJwk,
        platform: peerIdMeta.platform || 'android',
        transport: 'web-bluetooth',
        transportStatusLabel: 'Bluetooth Connected',
        state: 'connected',
        approxRangeLabel: '~10m Bluetooth range',
        discoveredAt: Date.now(),
        lastSeenAt: Date.now(),
        lastConnectedAt: Date.now(),
        blocked: false,
      };
      await this.upsertPeer(peer);

      if (this.myIdentity) {
        await this.sendRawPacket(peerId, {
          kind: 'identity',
          identity: this.myIdentity,
          sentAt: Date.now(),
        });
      }

      await appendNearbyHistory({
        id: `hist_${Date.now()}_${peerId}`,
        peerId,
        deviceName: peer.deviceName,
        username: peer.username,
        transport: 'web-bluetooth',
        event: 'connected',
        note: 'Bluetooth Connected (Web Bluetooth GATT)',
        timestamp: Date.now(),
      });

      return peer;
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name || '';
      if (name === 'NotFoundError') {
        this.events.onStatusBanner?.({
          type: 'info',
          text: 'No WAQAS NEARBY Bluetooth devices selected.',
        });
      } else if (name === 'NotAllowedError' || name === 'SecurityError') {
        this.events.onStatusBanner?.({
          type: 'error',
          text: 'Bluetooth permission was denied. Allow Bluetooth access and retry.',
        });
      } else {
        this.events.onStatusBanner?.({
          type: 'error',
          text: err instanceof Error ? err.message : 'Web Bluetooth connection failed.',
        });
      }
      return null;
    }
  }

  // =========================================================================
  // NEW SIMPLE ZERO-INTERNET QR & 6-8 DIGIT PAIRING SYSTEM (WN2 COMPACT)
  // =========================================================================

  /**
   * Phone A — Invite Nearby Device:
   * Generates a compact WN2 QR reference (< 240 bytes — never overflows QR limit)
   * and an easy-to-read 8-digit pairing code backed by a local WebRTC offer session.
   */
  async createOfflineInvitation(): Promise<OfflinePairingInvite> {
    const identity = await this.waitUntilReady();

    // Cancel previous waiting invitation cleanly so old codes cannot be reused
    if (this.activeInvite && this.activeInvite.invite.status === 'waiting') {
      await this.cancelOfflineInvitation(this.activeInvite.invite.inviteId).catch(() => {});
    }

    const inviteId = `inv_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 4)}`;
    let pairingCode = generatePairingCode(8);
    const createdAt = Date.now();
    const expiresAt = createdAt + OFFLINE_INVITE_TTL_MS;

    const pc = new RTCPeerConnection({ iceServers: [] });
    const dc = pc.createDataChannel('waqas-nearby', { ordered: true });

    const session: WebRtcPeerSession = {
      peerId: `pending_${inviteId}`,
      requestId: inviteId,
      pc,
      dc,
      transport: 'webrtc-local-p2p',
    };
    this.pendingOfferSessions.set(inviteId, session);
    this.wireDataChannel(session, dc);

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await gatherLocalIceComplete(pc);

    if (!pc.localDescription?.sdp) {
      this.pendingOfferSessions.delete(inviteId);
      pc.close();
      throw new Error('Could not initialize local peer connection offer.');
    }

    const offerSdp: RTCSessionDescriptionInit = {
      type: pc.localDescription.type,
      sdp: pc.localDescription.sdp,
    };

    const isHttpsPage =
      typeof window !== 'undefined' && window.location?.protocol === 'https:';
    let hostOrigin: string | undefined;
    let hostSecret: string | undefined;
    let registrationMode: 'native' | 'lan-server' | 'local-only' = 'local-only';
    let registrationError: string | undefined;

    // 1. Register on Android Native Local Hotspot Signaling + NSD if available
    const bridge = getNativeBridge();
    if (bridge?.createOfflineInvitation) {
      try {
        await this.attachNativeListeners();
        const nativeRes = await bridge.createOfflineInvitation({
          inviteId,
          pairingCode,
          hostIdentity: identity,
          offerSdp,
          expiresAt,
        });
        if (nativeRes.localHostUrl) {
          hostOrigin = nativeRes.localHostUrl;
        }
        registrationMode = 'native';
      } catch (err) {
        registrationError = err instanceof Error ? err.message : undefined;
      }
    }

    // 2. Register on Local Hotspot / Wi-Fi Node Server (retry once on duplicate 8-digit code)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const resp = await fetchWithTimeout(
          '/api/nearby/invite',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              inviteId,
              pairingCode,
              hostIdentity: identity,
              offerSdp,
              expiresAt,
            }),
          },
          8000
        );
        if (resp.ok) {
          const json = (await resp.json()) as {
            hostSecret?: string;
            lanUrls?: string[];
          };
          hostSecret = json.hostSecret;
          if (
            !hostOrigin &&
            !isHttpsPage &&
            Array.isArray(json.lanUrls) &&
            json.lanUrls.length > 0
          ) {
            hostOrigin = json.lanUrls[0];
          }
          if (registrationMode === 'local-only') {
            registrationMode = 'lan-server';
          }
          registrationError = undefined;
          break;
        }
        const errJson = (await resp.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
        };
        if (resp.status === 409 && errJson.code === 'DUPLICATE_PAIRING_CODE' && attempt === 0) {
          pairingCode = generatePairingCode(8);
          continue;
        }
        registrationError = errJson.error || `Server registration failed (HTTP ${resp.status}).`;
        break;
      } catch (err) {
        registrationError =
          err instanceof Error && err.message
            ? err.message
            : 'Could not reach the pairing server.';
        break;
      }
    }

    const warningMessage =
      registrationMode === 'local-only'
        ? `Could not register this pairing code with the server${
            registrationError ? ` (${registrationError})` : ''
          }. Other phones will not be able to find this code until you tap Refresh Code while connected to the same Wi-Fi/Hotspot or server.`
        : undefined;

    const compactQrPayload = encodeCompactInviteToken({
      v: 2,
      inviteId,
      pairingCode,
      hostName: identity.displayName || identity.deviceName,
      hostOrigin,
      expiresAt,
    });

    const invite: OfflinePairingInvite = {
      inviteId,
      pairingCode,
      compactQrPayload,
      hostName: identity.displayName || identity.deviceName,
      hostOrigin,
      registrationMode,
      warningMessage,
      status: 'waiting',
      createdAt,
      expiresAt,
    };

    const controller: ActiveInviteController = {
      invite,
      offerSdp,
      hostSecret,
    };

    controller.expiryTimer = window.setTimeout(() => {
      this.markInviteExpired(inviteId);
    }, OFFLINE_INVITE_TTL_MS + 250);

    if (hostSecret) {
      controller.pollTimer = window.setInterval(() => {
        this.pollLanInvite(inviteId).catch(() => {});
      }, 1200);
    }

    this.activeInvite = controller;
    this.emitActiveInvite();
    return { ...invite };
  }

  private async pollLanInvite(inviteId: string): Promise<void> {
    const ctrl = this.activeInvite;
    if (!ctrl || ctrl.invite.inviteId !== inviteId || !ctrl.hostSecret) return;
    if (ctrl.invite.status !== 'waiting') return;

    const resp = await fetchWithTimeout(
      `/api/nearby/invite/poll/${encodeURIComponent(inviteId)}?hostSecret=${encodeURIComponent(
        ctrl.hostSecret
      )}`,
      { method: 'GET' },
      2500
    );
    if (!resp.ok) return;
    const data = (await resp.json()) as {
      status?: string;
      responderIdentity?: NearbyPublicIdentity;
      answerSdp?: RTCSessionDescriptionInit;
    };

    if (data.status === 'expired') {
      this.markInviteExpired(inviteId);
      return;
    }
    if (data.status === 'cancelled') {
      this.cleanupInviteTimers(ctrl);
      ctrl.invite.status = 'cancelled';
      this.emitActiveInvite();
      return;
    }
    if (data.status === 'accepted' && data.responderIdentity && data.answerSdp) {
      await this.handleAcceptedInvite(inviteId, data.responderIdentity, data.answerSdp);
    }
  }

  private async handleAcceptedInvite(
    inviteId: string,
    responderIdentity: NearbyPublicIdentity,
    answerSdp: RTCSessionDescriptionInit
  ): Promise<NearbyPeer> {
    const ctrl = this.activeInvite;
    const session = this.pendingOfferSessions.get(inviteId);
    if (!session) {
      throw new Error('This invitation session has expired or was cancelled.');
    }

    if (ctrl && ctrl.invite.inviteId === inviteId) {
      this.cleanupInviteTimers(ctrl);
      ctrl.invite.status = 'connecting';
      this.emitActiveInvite();
    }

    session.peerId = responderIdentity.peerId;
    this.pendingOfferSessions.delete(inviteId);
    this.webRtcSessions.set(responderIdentity.peerId, session);

    session.pc.onconnectionstatechange = () => {
      this.handleWebRtcStateChange(responderIdentity.peerId, session.pc.connectionState);
    };

    const peer: NearbyPeer = {
      peerId: responderIdentity.peerId,
      deviceName: responderIdentity.deviceName,
      username: responderIdentity.username,
      displayName: responderIdentity.displayName,
      photoUrl: responderIdentity.photoUrl,
      publicKeyJwk: responderIdentity.publicKeyJwk,
      platform: responderIdentity.platform,
      transport: 'webrtc-local-p2p',
      transportStatusLabel: 'Connecting...',
      state: 'connecting',
      approxRangeLabel: '~30-50m Local Wi-Fi / Hotspot range',
      discoveredAt: Date.now(),
      lastSeenAt: Date.now(),
      blocked: false,
    };
    await this.upsertPeer(peer);
    await session.pc.setRemoteDescription(answerSdp);

    if (this.activeInvite && this.activeInvite.invite.inviteId === inviteId) {
      this.activeInvite.invite.connectedPeer = peer;
      this.emitActiveInvite();
    }
    return peer;
  }

  private markInviteExpired(inviteId: string) {
    const ctrl = this.activeInvite;
    if (!ctrl || ctrl.invite.inviteId !== inviteId) return;
    if (ctrl.invite.status === 'connected' || ctrl.invite.status === 'cancelled') return;
    this.cleanupInviteTimers(ctrl);
    ctrl.invite.status = 'expired';
    ctrl.invite.errorMessage = 'Invitation expired. Tap Refresh Code to create a new one.';
    const pending = this.pendingOfferSessions.get(inviteId);
    if (pending) {
      pending.dc?.close();
      pending.pc.close();
      this.pendingOfferSessions.delete(inviteId);
    }
    this.emitActiveInvite();
  }

  private cleanupInviteTimers(ctrl: ActiveInviteController) {
    if (ctrl.pollTimer !== undefined) {
      window.clearInterval(ctrl.pollTimer);
      ctrl.pollTimer = undefined;
    }
    if (ctrl.expiryTimer !== undefined) {
      window.clearTimeout(ctrl.expiryTimer);
      ctrl.expiryTimer = undefined;
    }
  }

  async cancelOfflineInvitation(inviteId?: string): Promise<void> {
    const ctrl = this.activeInvite;
    const targetId = inviteId || ctrl?.invite.inviteId;
    if (!targetId) return;

    if (ctrl && ctrl.invite.inviteId === targetId) {
      this.cleanupInviteTimers(ctrl);
      ctrl.invite.status = 'cancelled';
      ctrl.invite.errorMessage = 'Invitation cancelled.';
      this.emitActiveInvite();
    }

    const pending = this.pendingOfferSessions.get(targetId);
    if (pending) {
      pending.dc?.close();
      pending.pc.close();
      this.pendingOfferSessions.delete(targetId);
    }

    const bridge = getNativeBridge();
    if (bridge?.cancelOfflineInvitation) {
      await bridge
        .cancelOfflineInvitation({
          inviteId: targetId,
          pairingCode: ctrl?.invite.pairingCode,
        })
        .catch(() => {});
    }

    await fetchWithTimeout(
      '/api/nearby/invite/cancel',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inviteId: targetId,
          pairingCode: ctrl?.invite.pairingCode,
          hostSecret: ctrl?.hostSecret,
        }),
      },
      1800
    ).catch(() => {});
  }

  /**
   * Phone B — Resolve Scanned Compact QR (`WN2:...`) or 6–8 Digit Pairing Code
   * Checks expiry, cancellation, invalid code, and blocked peer status cleanly.
   */
  async resolvePairingInput(rawInput: string): Promise<OfflinePairingPreview> {
    await this.waitUntilReady();
    const decoded = decodeOfflinePairingInput(rawInput);

    // Handle direct legacy WNC1 offer if ever supplied programmatically
    if (decoded.kind === 'legacy-wnc1') {
      if (decoded.payload.kind !== 'offer') {
        throw new Error('This code is not a host invitation.');
      }
      if (this.settings?.blockedPeerIds.includes(decoded.payload.identity.peerId)) {
        throw new Error(`Blocked user @${decoded.payload.identity.username} cannot connect.`);
      }
      const peer: NearbyPeer = {
        peerId: decoded.payload.identity.peerId,
        deviceName: decoded.payload.identity.deviceName,
        username: decoded.payload.identity.username,
        displayName: decoded.payload.identity.displayName,
        photoUrl: decoded.payload.identity.photoUrl,
        publicKeyJwk: decoded.payload.identity.publicKeyJwk,
        platform: decoded.payload.identity.platform,
        transport: 'webrtc-local-p2p',
        transportStatusLabel: 'Approval Required',
        state: 'request-received',
        approxRangeLabel: '~30-50m Local Wi-Fi / Hotspot range',
        discoveredAt: Date.now(),
        lastSeenAt: Date.now(),
        blocked: false,
      };
      return {
        inviteId: decoded.payload.requestId,
        pairingCode: '00000000',
        peer,
        expiresAt: decoded.payload.createdAt + OFFLINE_INVITE_TTL_MS,
        source: 'direct-offer',
        offerSdp: decoded.payload.sdp,
      };
    }

    const pairingCode =
      decoded.kind === 'invite-v2' ? decoded.invite.pairingCode : decoded.code;
    const inviteId = decoded.kind === 'invite-v2' ? decoded.invite.inviteId : '';
    const hostHint = decoded.kind === 'invite-v2' ? decoded.invite.hostOrigin : undefined;

    if (decoded.kind === 'invite-v2' && Date.now() > decoded.invite.expiresAt) {
      throw new Error('This QR invitation has expired. Ask your friend to tap Refresh Code.');
    }

    let resolvedData: {
      inviteId: string;
      pairingCode: string;
      expiresAt: number;
      hostIdentity: NearbyPublicIdentity;
      offerSdp: RTCSessionDescriptionInit;
      source: OfflinePairingPreview['source'];
      hostHint?: string;
    } | null = null;
    let lastSpecificError: string | null = null;

    // 1. Try Native Android Local Hotspot / NSD Resolver
    const bridge = getNativeBridge();
    if (bridge?.resolveOfflineInvitation) {
      try {
        const res = await bridge.resolveOfflineInvitation({
          pairingCode,
          inviteId,
          hostHint,
        });
        if (res?.ok && res.offerSdp?.sdp && res.hostIdentity?.peerId) {
          resolvedData = {
            inviteId: res.inviteId,
            pairingCode: res.pairingCode,
            expiresAt: res.expiresAt,
            hostIdentity: res.hostIdentity,
            offerSdp: res.offerSdp,
            source: 'native-local',
            hostHint: res.resolvedHostOrigin || hostHint,
          };
        }
      } catch (err) {
        if (err instanceof Error && err.message) {
          lastSpecificError = err.message;
        }
      }
    }

    // 2. Try Direct Host Origin (skip http:// direct fetches from HTTPS pages to avoid mixed-content stalls)
    const isHttpsOrigin =
      typeof window !== 'undefined' && window.location?.protocol === 'https:';
    const canFetchHostHint =
      Boolean(hostHint) && !(isHttpsOrigin && hostHint!.toLowerCase().startsWith('http://'));
    if (!resolvedData && canFetchHostHint && hostHint) {
      try {
        const isNativeHttpHost = !hostHint.endsWith(':3000') && !hostHint.endsWith(':5173');
        const targetUrl = isNativeHttpHost
          ? `${hostHint.replace(/\/$/, '')}/nearby-invite/${encodeURIComponent(
              pairingCode || inviteId
            )}`
          : `${hostHint.replace(/\/$/, '')}/api/nearby/invite/resolve?code=${encodeURIComponent(
              pairingCode
            )}&inviteId=${encodeURIComponent(inviteId)}`;

        const resp = await fetchWithTimeout(targetUrl, { method: 'GET' }, 4500);
        const json = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          inviteId?: string;
          pairingCode?: string;
          expiresAt?: number;
          hostIdentity?: NearbyPublicIdentity;
          offerSdp?: RTCSessionDescriptionInit;
        };
        if (resp.ok && json.offerSdp?.sdp && json.hostIdentity?.peerId) {
          resolvedData = {
            inviteId: json.inviteId || inviteId,
            pairingCode: json.pairingCode || pairingCode,
            expiresAt: json.expiresAt || Date.now() + OFFLINE_INVITE_TTL_MS,
            hostIdentity: json.hostIdentity,
            offerSdp: json.offerSdp,
            source: 'lan-server',
            hostHint,
          };
        } else if (json.error && (resp.status === 409 || resp.status === 410)) {
          throw new Error(json.error);
        } else if (json.error) {
          lastSpecificError = json.error;
        }
      } catch (err) {
        if (
          err instanceof Error &&
          /(expired|cancelled|already been used|declined)/i.test(err.message)
        ) {
          throw err;
        }
      }
    }

    // 3. Try Same-Origin LAN / Hotspot Express Endpoint (`/api/nearby/invite/resolve`)
    if (!resolvedData) {
      try {
        const resp = await fetchWithTimeout(
          `/api/nearby/invite/resolve?code=${encodeURIComponent(
            pairingCode
          )}&inviteId=${encodeURIComponent(inviteId)}`,
          { method: 'GET' },
          6500
        );
        const json = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          code?: string;
          inviteId?: string;
          pairingCode?: string;
          expiresAt?: number;
          hostIdentity?: NearbyPublicIdentity;
          offerSdp?: RTCSessionDescriptionInit;
        };
        if (resp.ok && json.offerSdp?.sdp && json.hostIdentity?.peerId) {
          resolvedData = {
            inviteId: json.inviteId || inviteId,
            pairingCode: json.pairingCode || pairingCode,
            expiresAt: json.expiresAt || Date.now() + OFFLINE_INVITE_TTL_MS,
            hostIdentity: json.hostIdentity,
            offerSdp: json.offerSdp,
            source: 'lan-server',
          };
        } else if (json.error) {
          if (resp.status === 409 || resp.status === 410) {
            lastSpecificError = json.error;
          } else if (resp.status === 404) {
            lastSpecificError =
              'Offer unavailable. Invalid pairing code or invitation not found. Make sure both phones are using the exact same WAQAS CHAT URL/app (same Wi-Fi/Hotspot), then tap Refresh Code on your friend’s phone and retry.';
          }
        }
      } catch {
        // Same-origin local server unreachable (e.g., offline cloud PWA origin)
      }
    }

    // 4. Try Local Same-Device BroadcastChannel (for multi-tab offline PWA / testing)
    if (!resolvedData && typeof BroadcastChannel !== 'undefined') {
      const bcResult = await this.resolveViaBroadcastChannel(pairingCode, inviteId);
      if (bcResult.ok && bcResult.hostIdentity && bcResult.offerSdp) {
        resolvedData = {
          inviteId: bcResult.inviteId || inviteId,
          pairingCode: bcResult.pairingCode || pairingCode,
          expiresAt: bcResult.expiresAt || Date.now() + OFFLINE_INVITE_TTL_MS,
          hostIdentity: bcResult.hostIdentity,
          offerSdp: bcResult.offerSdp,
          source: 'broadcast-channel',
        };
      } else if (bcResult.error) {
        lastSpecificError = bcResult.error;
      }
    }

    if (!resolvedData) {
      throw new Error(
        lastSpecificError ||
          'Offer unavailable. Check the pairing code, ensure both phones share the same Wi-Fi or Hotspot and exact same WAQAS CHAT link, and ask your friend to tap Refresh Code.'
      );
    }

    if (Date.now() > resolvedData.expiresAt) {
      throw new Error('This invitation has expired. Ask your friend to tap Refresh Code.');
    }

    if (this.settings?.blockedPeerIds.includes(resolvedData.hostIdentity.peerId)) {
      throw new Error(
        `Blocked user @${resolvedData.hostIdentity.username} cannot connect.`
      );
    }

    const peer: NearbyPeer = {
      peerId: resolvedData.hostIdentity.peerId,
      deviceName: resolvedData.hostIdentity.deviceName,
      username: resolvedData.hostIdentity.username,
      displayName: resolvedData.hostIdentity.displayName,
      photoUrl: resolvedData.hostIdentity.photoUrl,
      publicKeyJwk: resolvedData.hostIdentity.publicKeyJwk,
      platform: resolvedData.hostIdentity.platform,
      transport: 'webrtc-local-p2p',
      transportStatusLabel: 'Approval Required',
      state: 'request-received',
      approxRangeLabel: '~30-50m Local Wi-Fi / Hotspot range',
      discoveredAt: Date.now(),
      lastSeenAt: Date.now(),
      blocked: false,
    };
    await this.upsertPeer(peer);

    return {
      inviteId: resolvedData.inviteId,
      pairingCode: resolvedData.pairingCode,
      peer,
      expiresAt: resolvedData.expiresAt,
      source: resolvedData.source,
      hostHint: resolvedData.hostHint,
      offerSdp: resolvedData.offerSdp,
    };
  }

  private resolveViaBroadcastChannel(
    pairingCode: string,
    inviteId: string
  ): Promise<BroadcastPairingMessage> {
    return new Promise((resolve) => {
      const ch = new BroadcastChannel(PAIRING_BROADCAST_CHANNEL);
      const nonce = crypto.randomUUID();
      let settled = false;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        ch.close();
        resolve({ channel: PAIRING_BROADCAST_CHANNEL, type: 'resolve-response', nonce, ok: false });
      }, 650);

      ch.onmessage = (ev: MessageEvent<BroadcastPairingMessage>) => {
        const msg = ev.data;
        if (msg?.type === 'resolve-response' && msg.nonce === nonce) {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          ch.close();
          resolve(msg);
        }
      };

      ch.postMessage({
        channel: PAIRING_BROADCAST_CHANNEL,
        type: 'resolve-request',
        nonce,
        pairingCode,
        inviteId,
      } satisfies BroadcastPairingMessage);
    });
  }

  /**
   * Phone B — Accept Connection after reviewing Host Device Name:
   * Creates WebRTC Answer and delivers it back automatically to Phone A over local Wi-Fi/Hotspot.
   */
  async acceptPairingPreview(preview: OfflinePairingPreview): Promise<NearbyPeer> {
    const identity = await this.waitUntilReady();
    if (Date.now() > preview.expiresAt) {
      throw new Error('This invitation has expired. Ask your friend for a fresh code.');
    }
    if (!preview.offerSdp?.sdp) {
      throw new Error('Offer details missing. Please scan or enter the pairing code again.');
    }

    const pc = new RTCPeerConnection({ iceServers: [] });
    const session: WebRtcPeerSession = {
      peerId: preview.peer.peerId,
      requestId: preview.inviteId,
      pc,
      dc: null,
      transport: 'webrtc-local-p2p',
    };
    this.webRtcSessions.set(preview.peer.peerId, session);

    pc.ondatachannel = (ev) => {
      session.dc = ev.channel;
      this.wireDataChannel(session, ev.channel);
    };

    pc.onconnectionstatechange = () => {
      this.handleWebRtcStateChange(preview.peer.peerId, pc.connectionState);
    };

    await pc.setRemoteDescription(preview.offerSdp);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await gatherLocalIceComplete(pc);

    if (!pc.localDescription?.sdp) {
      this.webRtcSessions.delete(preview.peer.peerId);
      pc.close();
      throw new Error('Failed to create local peer answer.');
    }

    const answerSdp: RTCSessionDescriptionInit = {
      type: pc.localDescription.type,
      sdp: pc.localDescription.sdp,
    };

    // Deliver Answer back over the resolved local channel
    if (preview.source === 'native-local') {
      const bridge = getNativeBridge();
      if (!bridge?.submitOfflineAnswer) {
        throw new Error('Native local pairing bridge unavailable.');
      }
      await bridge.submitOfflineAnswer({
        pairingCode: preview.pairingCode,
        inviteId: preview.inviteId,
        hostHint: preview.hostHint,
        peerIdentity: identity,
        answerSdp,
      });
    } else if (preview.source === 'lan-server') {
      const isHttpsOrigin =
        typeof window !== 'undefined' && window.location?.protocol === 'https:';
      const rawHostHint = preview.hostHint;
      const hostHint =
        rawHostHint && !(isHttpsOrigin && rawHostHint.toLowerCase().startsWith('http://'))
          ? rawHostHint
          : undefined;
      const isNativeHttpHost =
        Boolean(hostHint) && !hostHint!.endsWith(':3000') && !hostHint!.endsWith(':5173');
      const acceptUrl = isNativeHttpHost
        ? `${hostHint!.replace(/\/$/, '')}/nearby-invite/${encodeURIComponent(
            preview.pairingCode || preview.inviteId
          )}/accept`
        : hostHint
          ? `${hostHint.replace(/\/$/, '')}/api/nearby/invite/accept`
          : '/api/nearby/invite/accept';

      const resp = await fetchWithTimeout(
        acceptUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            inviteId: preview.inviteId,
            pairingCode: preview.pairingCode,
            peerIdentity: identity,
            answerSdp,
          }),
        },
        8000
      );
      if (!resp.ok) {
        const errJson = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson.error || 'Could not deliver connection approval to host.');
      }
    } else if (preview.source === 'broadcast-channel') {
      const ack = await new Promise<BroadcastPairingMessage>((resolve) => {
        const ch = new BroadcastChannel(PAIRING_BROADCAST_CHANNEL);
        const nonce = crypto.randomUUID();
        let settled = false;
        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          ch.close();
          resolve({
            channel: PAIRING_BROADCAST_CHANNEL,
            type: 'accept-ack',
            nonce,
            ok: false,
            error: 'Host tab did not respond in time.',
          });
        }, 2500);
        ch.onmessage = (ev: MessageEvent<BroadcastPairingMessage>) => {
          const msg = ev.data;
          if (msg?.type === 'accept-ack' && msg.nonce === nonce) {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            ch.close();
            resolve(msg);
          }
        };
        ch.postMessage({
          channel: PAIRING_BROADCAST_CHANNEL,
          type: 'accept-request',
          nonce,
          inviteId: preview.inviteId,
          pairingCode: preview.pairingCode,
          peerIdentity: identity,
          answerSdp,
        } satisfies BroadcastPairingMessage);
      });
      if (!ack.ok) {
        throw new Error(ack.error || 'Host rejected or closed the invitation.');
      }
    }

    const peer: NearbyPeer = {
      ...preview.peer,
      state: 'connecting',
      transportStatusLabel: 'Connecting...',
      lastSeenAt: Date.now(),
    };
    await this.upsertPeer(peer);
    await appendNearbyHistory({
      id: `hist_${Date.now()}_${peer.peerId}`,
      peerId: peer.peerId,
      deviceName: peer.deviceName,
      username: peer.username,
      transport: 'webrtc-local-p2p',
      event: 'request-accepted',
      note: 'Accepted offline pairing invitation',
      timestamp: Date.now(),
    });

    return peer;
  }

  async rejectPairingPreview(preview: OfflinePairingPreview): Promise<void> {
    if (preview.source === 'lan-server') {
      await fetchWithTimeout(
        preview.hostHint
          ? `${preview.hostHint.replace(/\/$/, '')}/api/nearby/invite/reject`
          : '/api/nearby/invite/reject',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            inviteId: preview.inviteId,
            pairingCode: preview.pairingCode,
          }),
        },
        2000
      ).catch(() => {});
    } else if (preview.source === 'broadcast-channel' && typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(PAIRING_BROADCAST_CHANNEL);
      ch.postMessage({
        channel: PAIRING_BROADCAST_CHANNEL,
        type: 'reject-request',
        nonce: crypto.randomUUID(),
        inviteId: preview.inviteId,
        pairingCode: preview.pairingCode,
      } satisfies BroadcastPairingMessage);
      ch.close();
    }
    await this.upsertPeer({
      ...preview.peer,
      state: 'rejected',
      transportStatusLabel: 'Rejected',
    });
  }

  // Legacy offer/answer fallback retained internally for backwards compatibility tests
  async createOfflineOffer(): Promise<{ requestId: string; offerToken: string }> {
    const identity = await this.waitUntilReady();
    const requestId = `req_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const pc = new RTCPeerConnection({ iceServers: [] });
    const dc = pc.createDataChannel('waqas-nearby', { ordered: true });
    const session: WebRtcPeerSession = {
      peerId: `pending_${requestId}`,
      requestId,
      pc,
      dc,
      transport: 'webrtc-local-p2p',
    };
    this.pendingOfferSessions.set(requestId, session);
    this.wireDataChannel(session, dc);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await gatherLocalIceComplete(pc);
    if (!pc.localDescription) {
      throw new Error('Could not generate local WebRTC P2P session description.');
    }
    const offerToken = encodeOfflinePairingToken({
      v: 1,
      kind: 'offer',
      requestId,
      identity,
      sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
      createdAt: Date.now(),
    });
    return { requestId, offerToken };
  }

  async acceptOfflineOfferToken(rawToken: string): Promise<{
    peer: NearbyPeer;
    answerToken: string;
  }> {
    const identity = await this.waitUntilReady();
    const parsed = decodeOfflinePairingToken(rawToken);
    if (parsed.kind !== 'offer') {
      throw new Error('Expected an Offer token.');
    }
    const pc = new RTCPeerConnection({ iceServers: [] });
    const session: WebRtcPeerSession = {
      peerId: parsed.identity.peerId,
      requestId: parsed.requestId,
      pc,
      dc: null,
      transport: 'webrtc-local-p2p',
    };
    this.webRtcSessions.set(parsed.identity.peerId, session);
    pc.ondatachannel = (ev) => {
      session.dc = ev.channel;
      this.wireDataChannel(session, ev.channel);
    };
    pc.onconnectionstatechange = () => {
      this.handleWebRtcStateChange(parsed.identity.peerId, pc.connectionState);
    };
    await pc.setRemoteDescription(parsed.sdp);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await gatherLocalIceComplete(pc);
    if (!pc.localDescription) {
      throw new Error('Failed to create local WebRTC answer.');
    }
    const peer: NearbyPeer = {
      peerId: parsed.identity.peerId,
      deviceName: parsed.identity.deviceName,
      username: parsed.identity.username,
      displayName: parsed.identity.displayName,
      photoUrl: parsed.identity.photoUrl,
      publicKeyJwk: parsed.identity.publicKeyJwk,
      platform: parsed.identity.platform,
      transport: 'webrtc-local-p2p',
      transportStatusLabel: 'Connecting...',
      state: 'connecting',
      approxRangeLabel: '~30-50m Local Wi-Fi / Hotspot range',
      discoveredAt: Date.now(),
      lastSeenAt: Date.now(),
      blocked: false,
    };
    await this.upsertPeer(peer);
    const answerToken = encodeOfflinePairingToken({
      v: 1,
      kind: 'answer',
      requestId: parsed.requestId,
      identity,
      sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
      createdAt: Date.now(),
    });
    return { peer, answerToken };
  }

  private wireDataChannel(session: WebRtcPeerSession, dc: RTCDataChannel) {
    dc.onopen = async () => {
      const peerId = session.peerId;
      this.manualDisconnectPeers.delete(peerId);
      this.cancelAutoReconnect(peerId);
      this.markPeerAlive(peerId);
      this.startHeartbeatMonitor();

      const existing = this.peersMap.get(peerId);
      const updatedPeer: NearbyPeer | undefined = existing
        ? {
            ...existing,
            state: 'connected',
            transportStatusLabel: 'Local P2P Connected',
            lastSeenAt: Date.now(),
            lastConnectedAt: Date.now(),
          }
        : undefined;

      if (updatedPeer) {
        await this.upsertPeer(updatedPeer);
        await appendNearbyHistory({
          id: `hist_${Date.now()}_${peerId}`,
          peerId,
          deviceName: updatedPeer.deviceName,
          username: updatedPeer.username,
          transport: 'webrtc-local-p2p',
          event: 'connected',
          note: 'Local P2P Connected (Zero-Internet Wi-Fi/Hotspot)',
          timestamp: Date.now(),
        });
      }

      if (this.activeInvite && this.activeInvite.invite.inviteId === session.requestId) {
        this.cleanupInviteTimers(this.activeInvite);
        this.activeInvite.invite.status = 'connected';
        if (updatedPeer) this.activeInvite.invite.connectedPeer = updatedPeer;
        this.emitActiveInvite();
      }

      if (this.myIdentity) {
        dc.send(
          JSON.stringify({
            kind: 'identity',
            identity: this.myIdentity,
            sentAt: Date.now(),
          } satisfies NearbyWirePacket)
        );
      }
    };

    dc.onclose = () => {
      // Ignore stale channel close events after a replacement session has been established.
      if (this.webRtcSessions.get(session.peerId) !== session) return;
      const existing = this.peersMap.get(session.peerId);
      if (!existing || existing.state === 'blocked') return;

      if (this.manualDisconnectPeers.has(session.peerId)) {
        this.cancelAutoReconnect(session.peerId);
        this.upsertPeer({
          ...existing,
          manuallyDisconnected: true,
          state: 'manually-disconnected',
          transportStatusLabel: 'Manually Disconnected',
          lastSeenAt: Date.now(),
        });
        this.stopHeartbeatMonitorIfIdle();
      } else {
        this.handleUnexpectedDrop(session.peerId, 'Local P2P data channel dropped');
      }
    };

    dc.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        const packet = JSON.parse(ev.data) as NearbyWirePacket;
        this.handleIncomingWirePacket(session.peerId, session.transport, packet);
      } catch {
        // Ignore invalid frame
      }
    };
  }

  private handleWebRtcStateChange(peerId: string, rtcState: RTCPeerConnectionState) {
    const existing = this.peersMap.get(peerId);
    if (!existing) return;

    if (rtcState === 'connected') {
      this.setManualDisconnect(peerId, false);
      this.cancelAutoReconnect(peerId);
      this.markPeerAlive(peerId);
      this.startHeartbeatMonitor();
      if (existing.state !== 'connected') {
        this.upsertPeer({
          ...existing,
          manuallyDisconnected: false,
          pairedAt: existing.pairedAt || Date.now(),
          state: 'connected',
          transportStatusLabel: getTransportDisplayLabel(existing.transport, 'connected'),
          lastSeenAt: Date.now(),
          lastConnectedAt: Date.now(),
        });
      }
      return;
    }

    if (rtcState === 'connecting') {
      if (existing.state !== 'connecting' && existing.state !== 'connected') {
        this.upsertPeer({
          ...existing,
          state: 'connecting',
          transportStatusLabel: getTransportDisplayLabel(existing.transport, 'connecting'),
          lastSeenAt: Date.now(),
        });
      }
      return;
    }

    if (this.manualDisconnectPeers.has(peerId)) {
      this.cancelAutoReconnect(peerId);
      if (existing.state !== 'manually-disconnected') {
        this.upsertPeer({
          ...existing,
          manuallyDisconnected: true,
          state: 'manually-disconnected',
          transportStatusLabel: 'Manually Disconnected',
          lastSeenAt: Date.now(),
        });
      }
      this.stopHeartbeatMonitorIfIdle();
      return;
    }

    if (rtcState === 'disconnected' || rtcState === 'failed' || rtcState === 'closed') {
      this.handleUnexpectedDrop(peerId, `Local P2P state: ${rtcState}`);
    }
  }

  async sendConnectionRequestToPeer(peerId: string): Promise<void> {
    if (!this.myIdentity) return;
    const peer = this.peersMap.get(peerId);
    if (!peer) return;
    if (peer.state === 'connected' || this.inFlightConnectPeers.has(peerId)) return;

    this.manualDisconnectPeers.delete(peerId);
    this.cancelAutoReconnect(peerId);

    const bridge = getNativeBridge();
    if (bridge && peer.transport !== 'webrtc-local-p2p' && peer.transport !== 'web-bluetooth') {
      this.inFlightConnectPeers.add(peerId);
      await this.upsertPeer({
        ...peer,
        state: 'request-sent',
        transportStatusLabel: 'Request Sent',
      });
      try {
        await bridge.sendConnectionRequest({ peerId, identity: this.myIdentity });
      } finally {
        this.inFlightConnectPeers.delete(peerId);
      }
      await appendNearbyHistory({
        id: `hist_${Date.now()}_${peerId}`,
        peerId,
        deviceName: peer.deviceName,
        username: peer.username,
        transport: peer.transport,
        event: 'request-sent',
        note: 'Connection request sent',
        timestamp: Date.now(),
      });
      return;
    }

    const androidBridge = this.getAndroidWifiDirectBridge();
    if (
      androidBridge &&
      (peer.transport === 'wifi-direct' || peer.transport === 'ble-gatt') &&
      peer.nativeDeviceAddress
    ) {
      this.inFlightConnectPeers.add(peerId);
      await this.upsertPeer({
        ...peer,
        state: 'connecting',
        transportStatusLabel: 'Connecting…',
      });
      try {
        const started =
          peer.transport === 'ble-gatt'
            ? Boolean(androidBridge.connectBlePeer?.(peer.nativeDeviceAddress))
            : Boolean(androidBridge.connectWifiDirectPeer?.(peer.nativeDeviceAddress));
        if (!started) {
          await this.upsertPeer({
            ...peer,
            state: 'temporarily-disconnected',
            transportStatusLabel: 'Connection Failed',
          });
          this.events.onStatusBanner?.({
            type: 'error',
            text:
              peer.transport === 'ble-gatt'
                ? 'Could not initiate native Bluetooth LE connection. Ensure Bluetooth is ON and permissions are granted.'
                : 'Could not initiate Wi-Fi Direct connection. Ensure Wi-Fi and Nearby permissions are granted.',
          });
        }
      } finally {
        this.inFlightConnectPeers.delete(peerId);
      }
      return;
    }

    if (peer.transport === 'webrtc-local-p2p') {
      await this.sendRawPacket(peerId, {
        kind: 'connection-request',
        requestId: `req_${Date.now()}`,
        identity: this.myIdentity,
        transport: peer.transport,
        sentAt: Date.now(),
      });
      await this.upsertPeer({
        ...peer,
        state: 'request-sent',
        transportStatusLabel: 'Waiting for Peer Approval',
      });
    }
  }

  async respondToIncomingRequest(
    request: NearbyConnectionRequest,
    accept: boolean
  ): Promise<{ answerToken?: string }> {
    if (!this.myIdentity) return {};
    const bridge = getNativeBridge();

    if (
      bridge &&
      request.transport !== 'webrtc-local-p2p' &&
      request.transport !== 'web-bluetooth'
    ) {
      if (accept) {
        await bridge.acceptConnection({
          requestId: request.requestId,
          peerId: request.peer.peerId,
          identity: this.myIdentity,
        });
      } else {
        await bridge.rejectConnection({
          requestId: request.requestId,
          peerId: request.peer.peerId,
        });
        await this.upsertPeer({
          ...request.peer,
          state: 'rejected',
          transportStatusLabel: 'Rejected',
        });
      }
      return {};
    }

    if (request.pairingToken) {
      if (accept) {
        const res = await this.acceptOfflineOfferToken(request.pairingToken);
        return { answerToken: res.answerToken };
      } else {
        await this.upsertPeer({
          ...request.peer,
          state: 'rejected',
          transportStatusLabel: 'Rejected',
        });
      }
    }
    return {};
  }

  async disconnectPeer(peerId: string): Promise<void> {
    const peer = this.peersMap.get(peerId);
    if (!peer) return;

    // Mark manual disconnect (persisted) BEFORE closing sockets so onclose/state listeners do not auto-reconnect.
    this.setManualDisconnect(peerId, true);
    this.cancelAutoReconnect(peerId);
    this.inFlightConnectPeers.delete(peerId);
    this.lastPeerActivityAt.delete(peerId);
    this.missedHeartbeats.delete(peerId);

    await this.sendRawPacket(peerId, {
      kind: 'disconnect-notice',
      peerId: this.myIdentity?.peerId || '',
      reason: 'User disconnected manually',
    }).catch(() => {});

    const androidWd = this.getAndroidWifiDirectBridge();
    if (peer.transport === 'wifi-direct' && androidWd?.disconnectPeer) {
      try {
        androidWd.disconnectPeer();
      } catch {
        // ignore
      }
    }
    if (peer.transport === 'ble-gatt' && peer.nativeDeviceAddress && androidWd?.disconnectBlePeer) {
      try {
        androidWd.disconnectBlePeer(peer.nativeDeviceAddress);
      } catch {
        // ignore
      }
    }

    const bridge = getNativeBridge();
    if (bridge && peer.transport !== 'webrtc-local-p2p' && peer.transport !== 'web-bluetooth') {
      await bridge.disconnectPeer({ peerId }).catch(() => {});
    }

    const rtc = this.webRtcSessions.get(peerId);
    if (rtc) {
      this.webRtcSessions.delete(peerId);
      rtc.dc?.close();
      rtc.pc.close();
    }

    const ble = this.bleSessions.get(peerId);
    if (ble) {
      this.bleSessions.delete(peerId);
      ble.device.gatt?.disconnect();
    }

    // Keep the paired device remembered (never auto-forget) with state = 'manually-disconnected'.
    await this.upsertPeer({
      ...peer,
      manuallyDisconnected: true,
      state: 'manually-disconnected',
      transportStatusLabel: 'Manually Disconnected',
      lastSeenAt: Date.now(),
    });
    this.stopHeartbeatMonitorIfIdle();
    await appendNearbyHistory({
      id: `hist_${Date.now()}_${peerId}`,
      peerId,
      deviceName: peer.deviceName,
      username: peer.username,
      transport: peer.transport,
      event: 'manually-disconnected',
      note: 'Manually disconnected (device remains remembered)',
      timestamp: Date.now(),
    }).catch(() => {});
  }

  async reconnectPeer(peerId: string): Promise<{ needsPairing: boolean }> {
    if (!this.myIdentity) return { needsPairing: true };
    const peer = this.peersMap.get(peerId);
    if (!peer) return { needsPairing: true };

    this.setManualDisconnect(peerId, false);
    this.cancelAutoReconnect(peerId);

    await this.upsertPeer({
      ...peer,
      manuallyDisconnected: false,
      state: 'reconnecting',
      transportStatusLabel: 'Reconnecting',
    });

    const androidWd = this.getAndroidWifiDirectBridge();
    if (peer.transport === 'wifi-direct' && androidWd?.reconnectSavedPeer && peer.nativeDeviceAddress) {
      const ok = androidWd.reconnectSavedPeer(peer.nativeDeviceAddress);
      if (ok) {
        this.scheduleAutoReconnect(peerId, 'Reconnecting to paired Wi-Fi Direct device');
        return { needsPairing: false };
      }
    }

    const bridge = getNativeBridge();
    if (bridge && peer.transport !== 'webrtc-local-p2p' && peer.transport !== 'web-bluetooth') {
      await bridge.reconnectPeer({ peerId, identity: this.myIdentity });
      return { needsPairing: false };
    }

    if (peer.transport === 'web-bluetooth') {
      const ble = this.bleSessions.get(peerId);
      if (ble?.device?.gatt) {
        try {
          await ble.device.gatt.connect();
          this.markPeerAlive(peerId);
          this.startHeartbeatMonitor();
          await this.upsertPeer({
            ...peer,
            manuallyDisconnected: false,
            state: 'connected',
            transportStatusLabel: getTransportDisplayLabel('web-bluetooth', 'connected'),
            lastConnectedAt: Date.now(),
          });
          return { needsPairing: false };
        } catch {
          // Fall back to fresh BLE scan below
        }
      }
      await this.scanWebBluetoothDevice();
      return { needsPairing: false };
    }

    const existingSession = this.webRtcSessions.get(peerId);
    if (existingSession?.dc && existingSession.dc.readyState === 'open') {
      this.markPeerAlive(peerId);
      this.startHeartbeatMonitor();
      await this.upsertPeer({
        ...peer,
        manuallyDisconnected: false,
        state: 'connected',
        transportStatusLabel: 'Local P2P Connected',
        lastConnectedAt: Date.now(),
      });
      return { needsPairing: false };
    }

    await this.upsertPeer({
      ...peer,
      manuallyDisconnected: false,
      state: 'waiting-for-device',
      transportStatusLabel: 'Waiting for Device',
    });
    this.scheduleAutoReconnect(peerId, 'Waiting for paired device');
    return { needsPairing: true };
  }

  private async sendRawPacket(peerId: string, packet: NearbyWirePacket): Promise<boolean> {
    const serialized = JSON.stringify(packet);
    const bridge = getNativeBridge();
    const peer = this.peersMap.get(peerId);

    if (
      bridge &&
      peer &&
      peer.transport !== 'webrtc-local-p2p' &&
      peer.transport !== 'web-bluetooth'
    ) {
      await bridge.sendPayload({ peerId, payload: serialized });
      return true;
    }

    const androidBridge = this.getAndroidWifiDirectBridge();
    if (
      androidBridge?.sendOfflineMessage &&
      peer &&
      (peer.transport === 'wifi-direct' || peer.transport === 'ble-gatt') &&
      peer.nativeDeviceAddress
    ) {
      try {
        return Boolean(
          androidBridge.sendOfflineMessage(peer.nativeDeviceAddress, peer.transport, serialized)
        );
      } catch {
        return false;
      }
    }

    const rtc = this.webRtcSessions.get(peerId);
    if (rtc?.dc && rtc.dc.readyState === 'open') {
      await waitForDataChannelDrain(rtc.dc);
      rtc.dc.send(serialized);
      return true;
    }

    const ble = this.bleSessions.get(peerId);
    if (ble) {
      const encoded = new TextEncoder().encode(`${serialized}\n`);
      for (let i = 0; i < encoded.length; i += 180) {
        const slice = encoded.slice(i, i + 180);
        await ble.txChar.writeValue(slice);
      }
      return true;
    }

    return false;
  }

  async sendTextMessage(params: {
    targetPeerIds: string[];
    conversationId: string;
    text: string;
    groupName?: string;
    groupMemberIds?: string[];
    existingMessageId?: string;
  }): Promise<NearbyMessage> {
    const identity = await this.waitUntilReady();

    const messageId =
      params.existingMessageId || `nmsg_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const now = Date.now();
    const firstPeer = this.peersMap.get(params.targetPeerIds[0]);
    const transportUsed: NearbyTransportMethod =
      firstPeer?.transport || 'webrtc-local-p2p';

    const localMsg: NearbyMessage = {
      id: messageId,
      conversationId: params.conversationId,
      senderId: identity.peerId,
      senderName: identity.displayName,
      type: 'text',
      text: params.text,
      isEncrypted: Boolean(firstPeer?.publicKeyJwk),
      timestamp: now,
      deliveryStatus: 'sending',
      transportUsed,
    };
    await saveNearbyMessage(localMsg);

    const ok = await this.transmitTextPackets({
      messageId,
      targetPeerIds: params.targetPeerIds,
      conversationId: params.conversationId,
      text: params.text,
      timestamp: now,
      groupName: params.groupName,
      groupMemberIds: params.groupMemberIds,
    });

    const finalStatus: NearbyMessage['deliveryStatus'] = ok ? 'sent' : 'failed';
    const errorReason = ok ? undefined : 'Peer is disconnected. Reconnect and tap Retry.';
    localMsg.deliveryStatus = finalStatus;
    localMsg.errorReason = errorReason;
    await updateNearbyMessageStatus(messageId, finalStatus, errorReason);
    this.events.onMessageStatusChanged?.(messageId, finalStatus, errorReason);
    return localMsg;
  }

  private async transmitTextPackets(params: {
    messageId: string;
    targetPeerIds: string[];
    conversationId: string;
    text: string;
    timestamp: number;
    groupName?: string;
    groupMemberIds?: string[];
  }): Promise<boolean> {
    if (!this.myIdentity) return false;
    let sentCount = 0;
    for (const targetPeerId of params.targetPeerIds) {
      const peer = this.peersMap.get(targetPeerId);
      if (!peer || peer.state !== 'connected') continue;
      const sealed = await sealNearbyText(
        this.myIdentity.peerId,
        peer.publicKeyJwk,
        params.text
      );
      const ok = await this.sendRawPacket(targetPeerId, {
        kind: 'chat-message',
        messageId: params.messageId,
        conversationId: params.conversationId,
        groupName: params.groupName,
        groupMemberIds: params.groupMemberIds,
        senderId: this.myIdentity.peerId,
        senderName: this.myIdentity.displayName,
        msgType: 'text',
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        senderPublicKeyJwk: sealed.senderPublicKeyJwk,
        plaintextFallback: sealed.plaintextFallback,
        isEncrypted: sealed.isEncrypted,
        timestamp: params.timestamp,
      }).catch(() => false);
      if (ok) sentCount += 1;
    }
    return sentCount > 0;
  }

  async sendMediaMessage(params: {
    targetPeerIds: string[];
    conversationId: string;
    msgType: Exclude<NearbyMessageType, 'text'>;
    mediaName: string;
    mediaMime: string;
    mediaSize: number;
    mediaDataUrl: string;
    audioDuration?: number;
    caption: string;
    groupName?: string;
    groupMemberIds?: string[];
    existingMessageId?: string;
  }): Promise<NearbyMessage> {
    const identity = await this.waitUntilReady();

    const messageId =
      params.existingMessageId || `nmsg_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const now = Date.now();
    const firstPeer = this.peersMap.get(params.targetPeerIds[0]);
    const transportUsed: NearbyTransportMethod =
      firstPeer?.transport || 'webrtc-local-p2p';

    const localMsg: NearbyMessage = {
      id: messageId,
      conversationId: params.conversationId,
      senderId: identity.peerId,
      senderName: identity.displayName,
      type: params.msgType,
      text: params.caption,
      isEncrypted: Boolean(firstPeer?.publicKeyJwk),
      mediaName: params.mediaName,
      mediaMime: params.mediaMime,
      mediaSize: params.mediaSize,
      mediaDataUrl: params.mediaDataUrl,
      audioDuration: params.audioDuration,
      timestamp: now,
      deliveryStatus: 'sending',
      transportUsed,
    };
    await saveNearbyMessage(localMsg);

    const ok = await this.transmitMediaPackets({
      messageId,
      targetPeerIds: params.targetPeerIds,
      conversationId: params.conversationId,
      msgType: params.msgType,
      mediaName: params.mediaName,
      mediaMime: params.mediaMime,
      mediaSize: params.mediaSize,
      mediaDataUrl: params.mediaDataUrl,
      audioDuration: params.audioDuration,
      caption: params.caption,
      timestamp: now,
      groupName: params.groupName,
      groupMemberIds: params.groupMemberIds,
    });

    const finalStatus: NearbyMessage['deliveryStatus'] = ok ? 'sent' : 'failed';
    const errorReason = ok
      ? undefined
      : 'Transfer failed or device disconnected. Tap Retry to resend.';
    localMsg.deliveryStatus = finalStatus;
    localMsg.errorReason = errorReason;
    await updateNearbyMessageStatus(messageId, finalStatus, errorReason);
    this.events.onMessageStatusChanged?.(messageId, finalStatus, errorReason);
    return localMsg;
  }

  private async transmitMediaPackets(params: {
    messageId: string;
    targetPeerIds: string[];
    conversationId: string;
    msgType: Exclude<NearbyMessageType, 'text'>;
    mediaName: string;
    mediaMime: string;
    mediaSize: number;
    mediaDataUrl: string;
    audioDuration?: number;
    caption: string;
    timestamp: number;
    groupName?: string;
    groupMemberIds?: string[];
  }): Promise<boolean> {
    if (!this.myIdentity) return false;
    let sentCount = 0;

    for (const targetPeerId of params.targetPeerIds) {
      const peer = this.peersMap.get(targetPeerId);
      if (!peer || peer.state !== 'connected') continue;
      const transferId = `xfer_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
      const chunkSize =
        peer.transport === 'ble-gatt' || peer.transport === 'web-bluetooth'
          ? BLE_CHUNK_SIZE
          : WEBRTC_CHUNK_SIZE;
      const packets = await buildMediaTransferPackets({
        transferId,
        messageId: params.messageId,
        conversationId: params.conversationId,
        groupName: params.groupName,
        groupMemberIds: params.groupMemberIds,
        senderId: this.myIdentity.peerId,
        senderName: this.myIdentity.displayName,
        msgType: params.msgType,
        mediaName: params.mediaName,
        mediaMime: params.mediaMime,
        mediaSize: params.mediaSize,
        mediaDataUrl: params.mediaDataUrl,
        audioDuration: params.audioDuration,
        caption: params.caption,
        myPeerId: this.myIdentity.peerId,
        peerPublicKeyJwk: peer.publicKeyJwk,
        chunkSize,
        timestamp: params.timestamp,
      });

      const chunkPackets = packets.length - 2;
      let allOk = true;
      for (let idx = 0; idx < packets.length; idx += 1) {
        const pkt = packets[idx];
        const ok = await this.sendRawPacket(targetPeerId, pkt).catch(() => false);
        if (!ok) {
          allOk = false;
          this.events.onTransferProgress?.({
            transferId,
            messageId: params.messageId,
            peerId: targetPeerId,
            mediaName: params.mediaName,
            msgType: params.msgType,
            direction: 'send',
            bytesTransferred: 0,
            totalBytes: params.mediaSize,
            percent: Math.round((idx / Math.max(1, packets.length)) * 100),
            status: 'failed',
            updatedAt: Date.now(),
          });
          break;
        }
        if (pkt.kind === 'media-chunk' && (pkt.chunkIndex % 4 === 0 || pkt.chunkIndex === chunkPackets - 1)) {
          const ratio = (pkt.chunkIndex + 1) / Math.max(1, chunkPackets);
          this.events.onTransferProgress?.({
            transferId,
            messageId: params.messageId,
            peerId: targetPeerId,
            mediaName: params.mediaName,
            msgType: params.msgType,
            direction: 'send',
            bytesTransferred: Math.round(params.mediaSize * ratio),
            totalBytes: params.mediaSize,
            percent: Math.min(99, Math.round(ratio * 100)),
            status: 'transferring',
            updatedAt: Date.now(),
          });
        }
      }

      if (allOk) {
        sentCount += 1;
        this.events.onTransferProgress?.({
          transferId,
          messageId: params.messageId,
          peerId: targetPeerId,
          mediaName: params.mediaName,
          msgType: params.msgType,
          direction: 'send',
          bytesTransferred: params.mediaSize,
          totalBytes: params.mediaSize,
          percent: 100,
          status: 'completed',
          updatedAt: Date.now(),
        });
      }
    }
    return sentCount > 0;
  }

  /**
   * RAM-safe 256 KB streaming offline file sender (supports files up to 1 GB).
   * Reads one 256 KB slice at a time via File.slice(), encrypts per-chunk with ECDH + AES-GCM-256,
   * computes incremental SHA-256 in O(1) memory, and supports real Pause/Resume/Cancel/Retry.
   */
  async sendLargeFile(params: {
    targetPeerId: string;
    conversationId: string;
    msgType: Exclude<NearbyMessageType, 'text'>;
    file: File;
    groupName?: string;
    groupMemberIds?: string[];
  }): Promise<NearbyMessage> {
    const identity = await this.waitUntilReady();
    const peer = this.peersMap.get(params.targetPeerId);
    if (!peer || peer.state !== 'connected') {
      throw new Error('Connect to the nearby device before sending a large file.');
    }
    if (peer.transport === 'ble-gatt' || peer.transport === 'web-bluetooth') {
      throw new Error(
        'Bluetooth Low Energy cannot carry large files. Connect over Wi-Fi Direct or Local Wi-Fi P2P.'
      );
    }
    if (params.file.size > MAX_STREAM_FILE_BYTES) {
      throw new Error('File exceeds the 1 GB offline transfer limit.');
    }

    const safeName = sanitizeOfflineFilename(params.file.name);
    const mime = params.file.type || 'application/octet-stream';
    const messageId = `nmsg_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const transferId = `sxfer_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const now = Date.now();
    const totalChunks = calculateChunkCount(params.file.size, STREAM_CHUNK_BYTES);
    const aesKey = peer.publicKeyJwk
      ? await deriveSharedAesKeyForPeer(identity.peerId, peer.publicKeyJwk)
      : null;
    const isEncrypted = Boolean(aesKey);

    const localMsg: NearbyMessage = {
      id: messageId,
      conversationId: params.conversationId,
      senderId: identity.peerId,
      senderName: identity.displayName,
      type: params.msgType,
      text: '',
      isEncrypted,
      mediaName: safeName,
      mediaMime: mime,
      mediaSize: params.file.size,
      savedToDevice: true,
      timestamp: now,
      deliveryStatus: 'sending',
      transportUsed: peer.transport,
    };
    await saveNearbyMessage(localMsg);

    const state: OutgoingStreamState = {
      transferId,
      messageId,
      targetPeerId: params.targetPeerId,
      conversationId: params.conversationId,
      groupName: params.groupName,
      groupMemberIds: params.groupMemberIds,
      msgType: params.msgType,
      file: params.file,
      mediaName: safeName,
      mediaMime: mime,
      mediaSize: params.file.size,
      chunkSize: STREAM_CHUNK_BYTES,
      totalChunks,
      nextChunkIndex: 0,
      bytesTransferred: 0,
      activeElapsedMs: 0,
      segmentStartMs: now,
      isEncrypted,
      aesKey,
      hasher: new StreamingSha256(),
      paused: false,
      cancelled: false,
      running: false,
      timestamp: now,
    };
    this.outgoingStreams.set(transferId, state);

    const started = await this.sendRawPacket(params.targetPeerId, {
      kind: 'stream-start',
      transferId,
      messageId,
      conversationId: params.conversationId,
      groupName: params.groupName,
      groupMemberIds: params.groupMemberIds,
      senderId: identity.peerId,
      senderName: identity.displayName,
      msgType: params.msgType,
      mediaName: safeName,
      mediaMime: mime,
      mediaSize: params.file.size,
      chunkSize: STREAM_CHUNK_BYTES,
      totalChunks,
      isEncrypted,
      senderPublicKeyJwk: identity.publicKeyJwk,
      timestamp: now,
    }).catch(() => false);

    if (!started) {
      this.outgoingStreams.delete(transferId);
      const errMsg = 'Could not start offline stream transfer. Check device connection.';
      await updateNearbyMessageStatus(messageId, 'failed', errMsg);
      this.events.onMessageStatusChanged?.(messageId, 'failed', errMsg);
      this.events.onTransferProgress?.({
        transferId,
        messageId,
        peerId: params.targetPeerId,
        mediaName: safeName,
        msgType: params.msgType,
        direction: 'send',
        bytesTransferred: 0,
        totalBytes: params.file.size,
        percent: 0,
        status: 'failed',
        resumable: false,
        errorReason: errMsg,
        transport: peer.transport,
        updatedAt: Date.now(),
      });
      localMsg.deliveryStatus = 'failed';
      localMsg.errorReason = errMsg;
      return localMsg;
    }

    this.events.onTransferProgress?.({
      transferId,
      messageId,
      peerId: params.targetPeerId,
      mediaName: safeName,
      msgType: params.msgType,
      direction: 'send',
      bytesTransferred: 0,
      totalBytes: params.file.size,
      percent: 0,
      speedBytesPerSec: 0,
      etaSeconds: 0,
      status: 'transferring',
      resumable: true,
      chunkIndex: 0,
      totalChunks,
      transport: peer.transport,
      updatedAt: now,
    });

    // Pump chunks asynchronously without blocking the UI thread
    void this.pumpOutgoingStream(state);
    return localMsg;
  }

  private async pumpOutgoingStream(state: OutgoingStreamState): Promise<void> {
    if (state.running) return;
    state.running = true;
    state.segmentStartMs = Date.now();
    let lastEmitAt = 0;

    try {
      while (state.nextChunkIndex < state.totalChunks) {
        if (state.cancelled) {
          this.events.onTransferProgress?.({
            transferId: state.transferId,
            messageId: state.messageId,
            peerId: state.targetPeerId,
            mediaName: state.mediaName,
            msgType: state.msgType,
            direction: 'send',
            bytesTransferred: state.bytesTransferred,
            totalBytes: state.mediaSize,
            percent: Math.round((state.bytesTransferred / Math.max(1, state.mediaSize)) * 100),
            status: 'cancelled',
            resumable: false,
            updatedAt: Date.now(),
          });
          await updateNearbyMessageStatus(state.messageId, 'failed', 'Transfer cancelled.');
          this.events.onMessageStatusChanged?.(state.messageId, 'failed', 'Transfer cancelled.');
          this.outgoingStreams.delete(state.transferId);
          return;
        }

        if (state.paused) {
          state.activeElapsedMs += Date.now() - state.segmentStartMs;
          const rate = computeTransferRateAndEta(
            state.bytesTransferred,
            state.mediaSize,
            state.activeElapsedMs
          );
          this.events.onTransferProgress?.({
            transferId: state.transferId,
            messageId: state.messageId,
            peerId: state.targetPeerId,
            mediaName: state.mediaName,
            msgType: state.msgType,
            direction: 'send',
            bytesTransferred: state.bytesTransferred,
            totalBytes: state.mediaSize,
            percent: rate.percent,
            speedBytesPerSec: 0,
            etaSeconds: rate.etaSeconds,
            status: 'paused',
            resumable: true,
            chunkIndex: state.nextChunkIndex,
            totalChunks: state.totalChunks,
            updatedAt: Date.now(),
          });
          return;
        }

        const chunkIdx = state.nextChunkIndex;
        const start = chunkIdx * state.chunkSize;
        const end = Math.min(state.mediaSize, start + state.chunkSize);
        const sliceBuffer = await state.file.slice(start, end).arrayBuffer();
        const plainBytes = new Uint8Array(sliceBuffer);

        // Incremental O(1) RAM SHA-256 update
        state.hasher.update(plainBytes);

        let wireBytes: Uint8Array = plainBytes;
        let ivB64: string | undefined;
        if (state.isEncrypted && state.aesKey) {
          const encrypted = await encryptStreamChunk(
            state.aesKey,
            plainBytes,
            state.transferId,
            chunkIdx
          );
          wireBytes = encrypted.ciphertext;
          ivB64 = bytesToBase64Chunk(encrypted.iv);
        }

        const totalFrames = Math.max(1, Math.ceil(wireBytes.length / STREAM_FRAME_BYTES));
        for (let frameIdx = 0; frameIdx < totalFrames; frameIdx += 1) {
          if (state.cancelled) break;
          const fStart = frameIdx * STREAM_FRAME_BYTES;
          const fEnd = Math.min(wireBytes.length, fStart + STREAM_FRAME_BYTES);
          const frameSlice = wireBytes.subarray(fStart, fEnd);
          const ok = await this.sendRawPacket(state.targetPeerId, {
            kind: 'stream-chunk-frame',
            transferId: state.transferId,
            chunkIndex: chunkIdx,
            chunkByteLength: plainBytes.length,
            frameIndex: frameIdx,
            totalFrames,
            iv: frameIdx === 0 ? ivB64 : undefined,
            data: bytesToBase64Chunk(frameSlice),
          }).catch(() => false);

          if (!ok) {
            state.activeElapsedMs += Date.now() - state.segmentStartMs;
            state.paused = true;
            const errMsg =
              'Connection interrupted. Reconnect the devices and tap Resume or Retry.';
            this.events.onTransferProgress?.({
              transferId: state.transferId,
              messageId: state.messageId,
              peerId: state.targetPeerId,
              mediaName: state.mediaName,
              msgType: state.msgType,
              direction: 'send',
              bytesTransferred: state.bytesTransferred,
              totalBytes: state.mediaSize,
              percent: Math.round((state.bytesTransferred / Math.max(1, state.mediaSize)) * 100),
              status: 'failed',
              resumable: true,
              errorReason: errMsg,
              chunkIndex: state.nextChunkIndex,
              totalChunks: state.totalChunks,
              updatedAt: Date.now(),
            });
            await updateNearbyMessageStatus(state.messageId, 'failed', errMsg);
            this.events.onMessageStatusChanged?.(state.messageId, 'failed', errMsg);
            return;
          }
          // Refresh heartbeat activity so healthy large transfers never time out
          this.lastPeerActivityAt.set(state.targetPeerId, Date.now());
        }

        if (state.cancelled) continue;

        state.nextChunkIndex += 1;
        state.bytesTransferred += plainBytes.length;

        const now = Date.now();
        if (now - lastEmitAt >= 200 || state.nextChunkIndex === state.totalChunks) {
          lastEmitAt = now;
          const totalElapsed = state.activeElapsedMs + (now - state.segmentStartMs);
          const rate = computeTransferRateAndEta(
            state.bytesTransferred,
            state.mediaSize,
            totalElapsed
          );
          this.events.onTransferProgress?.({
            transferId: state.transferId,
            messageId: state.messageId,
            peerId: state.targetPeerId,
            mediaName: state.mediaName,
            msgType: state.msgType,
            direction: 'send',
            bytesTransferred: state.bytesTransferred,
            totalBytes: state.mediaSize,
            percent: Math.min(99, rate.percent),
            speedBytesPerSec: rate.speedBytesPerSec,
            etaSeconds: rate.etaSeconds,
            status: 'transferring',
            resumable: true,
            chunkIndex: state.nextChunkIndex,
            totalChunks: state.totalChunks,
            updatedAt: now,
          });
        }
      }

      const finalSha256 = state.hasher.digestHex();
      const sentComplete = await this.sendRawPacket(state.targetPeerId, {
        kind: 'stream-complete',
        transferId: state.transferId,
        sha256: finalSha256,
        totalBytes: state.mediaSize,
      }).catch(() => false);

      if (!sentComplete) {
        const errMsg = 'Final verification packet failed. Tap Retry to resend.';
        await updateNearbyMessageStatus(state.messageId, 'failed', errMsg);
        this.events.onMessageStatusChanged?.(state.messageId, 'failed', errMsg);
        this.events.onTransferProgress?.({
          transferId: state.transferId,
          messageId: state.messageId,
          peerId: state.targetPeerId,
          mediaName: state.mediaName,
          msgType: state.msgType,
          direction: 'send',
          bytesTransferred: state.bytesTransferred,
          totalBytes: state.mediaSize,
          percent: 99,
          status: 'failed',
          resumable: true,
          errorReason: errMsg,
          updatedAt: Date.now(),
        });
        return;
      }

      await updateNearbyMessageStatus(state.messageId, 'sent');
      this.events.onMessageStatusChanged?.(state.messageId, 'sent');
      this.events.onTransferProgress?.({
        transferId: state.transferId,
        messageId: state.messageId,
        peerId: state.targetPeerId,
        mediaName: state.mediaName,
        msgType: state.msgType,
        direction: 'send',
        bytesTransferred: state.mediaSize,
        totalBytes: state.mediaSize,
        percent: 100,
        speedBytesPerSec: 0,
        etaSeconds: 0,
        status: 'completed',
        resumable: false,
        sha256Verified: true,
        updatedAt: Date.now(),
      });
      this.outgoingStreams.delete(state.transferId);
    } finally {
      state.running = false;
    }
  }

  async pauseStreamTransfer(transferId: string): Promise<void> {
    const out = this.outgoingStreams.get(transferId);
    if (out) {
      out.paused = true;
      await this.sendRawPacket(out.targetPeerId, {
        kind: 'stream-control',
        transferId,
        action: 'pause',
      }).catch(() => {});
      return;
    }
    const inc = this.incomingStreams.get(transferId);
    if (inc) {
      inc.paused = true;
      inc.activeElapsedMs += Date.now() - inc.segmentStartMs;
      const rate = computeTransferRateAndEta(
        inc.bytesReceived,
        inc.header.mediaSize,
        inc.activeElapsedMs
      );
      this.events.onTransferProgress?.({
        transferId,
        messageId: inc.header.messageId,
        peerId: inc.header.senderId,
        mediaName: inc.header.mediaName,
        msgType: inc.header.msgType,
        direction: 'receive',
        bytesTransferred: inc.bytesReceived,
        totalBytes: inc.header.mediaSize,
        percent: rate.percent,
        speedBytesPerSec: 0,
        etaSeconds: rate.etaSeconds,
        status: 'paused',
        resumable: true,
        chunkIndex: inc.expectedChunkIndex,
        totalChunks: inc.header.totalChunks,
        updatedAt: Date.now(),
      });
      await this.sendRawPacket(inc.header.senderId, {
        kind: 'stream-control',
        transferId,
        action: 'pause',
      }).catch(() => {});
    }
  }

  async resumeStreamTransfer(transferId: string): Promise<void> {
    const out = this.outgoingStreams.get(transferId);
    if (out) {
      out.paused = false;
      out.cancelled = false;
      await updateNearbyMessageStatus(out.messageId, 'sending');
      this.events.onMessageStatusChanged?.(out.messageId, 'sending');
      await this.sendRawPacket(out.targetPeerId, {
        kind: 'stream-control',
        transferId,
        action: 'resume',
        resumeFromChunk: out.nextChunkIndex,
      }).catch(() => {});
      void this.pumpOutgoingStream(out);
      return;
    }
    const inc = this.incomingStreams.get(transferId);
    if (inc) {
      inc.paused = false;
      inc.segmentStartMs = Date.now();
      await this.sendRawPacket(inc.header.senderId, {
        kind: 'stream-control',
        transferId,
        action: 'resume',
        resumeFromChunk: inc.expectedChunkIndex,
      }).catch(() => {});
    }
  }

  async cancelStreamTransfer(transferId: string): Promise<void> {
    const out = this.outgoingStreams.get(transferId);
    if (out) {
      out.cancelled = true;
      out.paused = false;
      await this.sendRawPacket(out.targetPeerId, {
        kind: 'stream-control',
        transferId,
        action: 'cancel',
      }).catch(() => {});
      return;
    }
    const inc = this.incomingStreams.get(transferId);
    if (inc) {
      inc.cancelled = true;
      await inc.writer.cleanup();
      this.incomingStreams.delete(transferId);
      this.events.onTransferProgress?.({
        transferId,
        messageId: inc.header.messageId,
        peerId: inc.header.senderId,
        mediaName: inc.header.mediaName,
        msgType: inc.header.msgType,
        direction: 'receive',
        bytesTransferred: inc.bytesReceived,
        totalBytes: inc.header.mediaSize,
        percent: Math.round((inc.bytesReceived / Math.max(1, inc.header.mediaSize)) * 100),
        status: 'cancelled',
        resumable: false,
        updatedAt: Date.now(),
      });
      await this.sendRawPacket(inc.header.senderId, {
        kind: 'stream-control',
        transferId,
        action: 'cancel',
      }).catch(() => {});
    }
  }

  async retryStreamTransfer(transferId: string): Promise<boolean> {
    const out = this.outgoingStreams.get(transferId);
    if (!out) return false;
    await this.resumeStreamTransfer(transferId);
    return true;
  }

  async retryFailedMessage(
    messageId: string,
    targetPeerIds: string[]
  ): Promise<NearbyMessage | null> {
    await this.waitUntilReady();
    const existing = await getNearbyMessageById(messageId);
    if (!existing) return null;

    await updateNearbyMessageStatus(messageId, 'sending');
    this.events.onMessageStatusChanged?.(messageId, 'sending');

    let ok = false;
    if (existing.type === 'text') {
      ok = await this.transmitTextPackets({
        messageId: existing.id,
        targetPeerIds,
        conversationId: existing.conversationId,
        text: existing.text,
        timestamp: existing.timestamp,
      });
    } else if (existing.mediaDataUrl) {
      ok = await this.transmitMediaPackets({
        messageId: existing.id,
        targetPeerIds,
        conversationId: existing.conversationId,
        msgType: existing.type,
        mediaName: existing.mediaName || 'attachment',
        mediaMime: existing.mediaMime || 'application/octet-stream',
        mediaSize: existing.mediaSize || existing.mediaDataUrl.length,
        mediaDataUrl: existing.mediaDataUrl,
        audioDuration: existing.audioDuration,
        caption: existing.text,
        timestamp: existing.timestamp,
      });
    }

    const nextStatus: NearbyMessage['deliveryStatus'] = ok ? 'sent' : 'failed';
    const nextErr = ok ? undefined : 'Still unable to reach peer. Reconnect and try again.';
    await updateNearbyMessageStatus(messageId, nextStatus, nextErr);
    this.events.onMessageStatusChanged?.(messageId, nextStatus, nextErr);
    return {
      ...existing,
      deliveryStatus: nextStatus,
      errorReason: nextErr,
    };
  }

  private async handleIncomingWirePacket(
    fromPeerId: string,
    transport: NearbyTransportMethod,
    packet: NearbyWirePacket
  ) {
    if (this.settings?.blockedPeerIds.includes(fromPeerId)) return;
    if (!this.myIdentity) return;

    // Any valid incoming packet proves the link is alive.
    this.markPeerAlive(fromPeerId);

    if (isHeartbeatPacket(packet)) {
      if (packet.kind === 'heartbeat-ping') {
        await this.sendRawPacket(fromPeerId, {
          kind: 'heartbeat-pong',
          seq: packet.seq,
          sentAt: Date.now(),
        }).catch(() => {});
      }
      const existing = this.peersMap.get(fromPeerId);
      if (
        existing &&
        isRecoveringPeerState(existing.state) &&
        !this.manualDisconnectPeers.has(fromPeerId)
      ) {
        this.cancelAutoReconnect(fromPeerId);
        await this.upsertPeer({
          ...existing,
          manuallyDisconnected: false,
          state: 'connected',
          transportStatusLabel: getTransportDisplayLabel(transport, 'connected'),
          lastSeenAt: Date.now(),
          lastConnectedAt: Date.now(),
        });
      }
      return;
    }

    if (packet.kind === 'identity') {
      const existing = this.peersMap.get(fromPeerId);
      await this.upsertPeer({
        peerId: packet.identity.peerId || fromPeerId,
        deviceName: packet.identity.deviceName,
        username: packet.identity.username,
        displayName: packet.identity.displayName,
        photoUrl: packet.identity.photoUrl,
        publicKeyJwk: packet.identity.publicKeyJwk,
        platform: packet.identity.platform,
        transport,
        transportStatusLabel: getTransportDisplayLabel(
          transport,
          existing?.state || 'connected'
        ),
        state: existing?.state || 'connected',
        approxRangeLabel: getApproxRangeForTransport(transport),
        discoveredAt: existing?.discoveredAt || Date.now(),
        lastSeenAt: Date.now(),
        lastConnectedAt: existing?.lastConnectedAt || Date.now(),
        blocked: false,
      });
      return;
    }

    if (packet.kind === 'chat-message') {
      if (this.trackSeenId(this.seenMessageIds, packet.messageId)) {
        // Duplicate delivery; still ACK so sender doesn't stay stuck
        await this.sendRawPacket(fromPeerId, {
          kind: 'delivery-ack',
          messageId: packet.messageId,
          conversationId: packet.conversationId,
          receivedAt: Date.now(),
        }).catch(() => {});
        return;
      }

      const convId = packet.conversationId.startsWith('group:')
        ? packet.conversationId
        : `dm:${fromPeerId}`;
      const plaintext = await unsealNearbyText(this.myIdentity.peerId, {
        ciphertext: packet.ciphertext,
        iv: packet.iv,
        senderPublicKeyJwk: packet.senderPublicKeyJwk,
        plaintextFallback: packet.plaintextFallback,
        isEncrypted: packet.isEncrypted,
      });
      const msg: NearbyMessage = {
        id: packet.messageId,
        conversationId: convId,
        senderId: fromPeerId,
        senderName: packet.senderName,
        type: packet.msgType,
        text: plaintext,
        isEncrypted: packet.isEncrypted,
        timestamp: packet.timestamp,
        deliveryStatus: 'delivered',
        transportUsed: transport,
      };
      await saveNearbyMessage(msg);
      this.events.onMessageReceived?.(msg);
      await this.sendRawPacket(fromPeerId, {
        kind: 'delivery-ack',
        messageId: packet.messageId,
        conversationId: packet.conversationId,
        receivedAt: Date.now(),
      }).catch(() => {});
      return;
    }

    if (packet.kind === 'media-start') {
      if (
        this.seenTransferIds.has(packet.transferId) ||
        this.seenMessageIds.has(packet.messageId)
      ) {
        return;
      }
      this.transferBuffers.set(packet.transferId, {
        header: packet,
        chunks: new Array<string>(packet.totalChunks).fill(''),
        receivedCount: 0,
        lastProgressEmitAt: Date.now(),
      });
      this.events.onTransferProgress?.({
        transferId: packet.transferId,
        messageId: packet.messageId,
        peerId: fromPeerId,
        mediaName: packet.mediaName,
        msgType: packet.msgType,
        direction: 'receive',
        bytesTransferred: 0,
        totalBytes: packet.mediaSize,
        percent: 0,
        status: 'transferring',
        updatedAt: Date.now(),
      });
      return;
    }

    if (packet.kind === 'media-chunk') {
      const buf = this.transferBuffers.get(packet.transferId);
      if (!buf) return;
      if (packet.chunkIndex >= 0 && packet.chunkIndex < buf.header.totalChunks) {
        if (!buf.chunks[packet.chunkIndex]) buf.receivedCount += 1;
        buf.chunks[packet.chunkIndex] = packet.data;
        const now = Date.now();
        if (
          now - buf.lastProgressEmitAt >= 180 ||
          buf.receivedCount === buf.header.totalChunks
        ) {
          buf.lastProgressEmitAt = now;
          const ratio = buf.receivedCount / Math.max(1, buf.header.totalChunks);
          this.events.onTransferProgress?.({
            transferId: packet.transferId,
            messageId: buf.header.messageId,
            peerId: fromPeerId,
            mediaName: buf.header.mediaName,
            msgType: buf.header.msgType,
            direction: 'receive',
            bytesTransferred: Math.round(buf.header.mediaSize * ratio),
            totalBytes: buf.header.mediaSize,
            percent: Math.min(99, Math.round(ratio * 100)),
            status: 'transferring',
            updatedAt: now,
          });
        }
      }
      return;
    }

    if (packet.kind === 'media-complete') {
      const buf = this.transferBuffers.get(packet.transferId);
      this.transferBuffers.delete(packet.transferId);
      if (!buf) return;
      if (
        this.trackSeenId(this.seenTransferIds, packet.transferId) ||
        this.trackSeenId(this.seenMessageIds, buf.header.messageId)
      ) {
        return;
      }

      const res = await reassembleMediaPayload(
        this.myIdentity.peerId,
        buf.chunks,
        buf.header.sha256,
        buf.header.isEncrypted
      );
      if (!res.ok || !res.dataUrl) {
        this.events.onTransferProgress?.({
          transferId: packet.transferId,
          messageId: buf.header.messageId,
          peerId: fromPeerId,
          mediaName: buf.header.mediaName,
          msgType: buf.header.msgType,
          direction: 'receive',
          bytesTransferred: 0,
          totalBytes: buf.header.mediaSize,
          percent: 0,
          status: 'failed',
          updatedAt: Date.now(),
        });
        this.events.onStatusBanner?.({
          type: 'error',
          text: res.error || 'Failed to verify offline media transfer.',
        });
        return;
      }

      const caption =
        buf.header.captionCiphertext &&
        buf.header.captionIv &&
        buf.header.senderPublicKeyJwk
          ? await unsealNearbyText(this.myIdentity.peerId, {
              ciphertext: buf.header.captionCiphertext,
              iv: buf.header.captionIv,
              senderPublicKeyJwk: buf.header.senderPublicKeyJwk,
              isEncrypted: true,
            })
          : '';

      const convId = buf.header.conversationId.startsWith('group:')
        ? buf.header.conversationId
        : `dm:${fromPeerId}`;
      const msg: NearbyMessage = {
        id: buf.header.messageId,
        conversationId: convId,
        senderId: fromPeerId,
        senderName: buf.header.senderName,
        type: buf.header.msgType,
        text: caption,
        isEncrypted: buf.header.isEncrypted,
        mediaName: buf.header.mediaName,
        mediaMime: buf.header.mediaMime,
        mediaSize: buf.header.mediaSize,
        mediaDataUrl: res.dataUrl,
        audioDuration: buf.header.audioDuration,
        timestamp: buf.header.timestamp,
        deliveryStatus: 'delivered',
        transportUsed: transport,
      };
      await saveNearbyMessage(msg);
      this.events.onTransferProgress?.({
        transferId: packet.transferId,
        messageId: buf.header.messageId,
        peerId: fromPeerId,
        mediaName: buf.header.mediaName,
        msgType: buf.header.msgType,
        direction: 'receive',
        bytesTransferred: buf.header.mediaSize,
        totalBytes: buf.header.mediaSize,
        percent: 100,
        status: 'completed',
        updatedAt: Date.now(),
      });
      this.events.onMessageReceived?.(msg);
      await this.sendRawPacket(fromPeerId, {
        kind: 'delivery-ack',
        messageId: buf.header.messageId,
        conversationId: buf.header.conversationId,
        receivedAt: Date.now(),
      }).catch(() => {});
      return;
    }

    if (packet.kind === 'stream-start') {
      if (this.seenTransferIds.has(packet.transferId) || this.incomingStreams.has(packet.transferId)) {
        return;
      }
      if (packet.mediaSize > MAX_STREAM_FILE_BYTES) {
        await this.sendRawPacket(fromPeerId, {
          kind: 'stream-verified',
          transferId: packet.transferId,
          messageId: packet.messageId,
          conversationId: packet.conversationId,
          ok: false,
          error: 'File exceeds 1 GB offline transfer limit.',
        }).catch(() => {});
        return;
      }
      const writer = new OfflineStreamFileWriter(
        packet.transferId,
        packet.mediaName,
        packet.mediaMime
      );
      const initPromise = writer.init();
      const peerKey = packet.senderPublicKeyJwk || this.peersMap.get(fromPeerId)?.publicKeyJwk;
      const aesKey =
        packet.isEncrypted && peerKey
          ? await deriveSharedAesKeyForPeer(this.myIdentity.peerId, peerKey)
          : null;
      this.incomingStreams.set(packet.transferId, {
        header: packet,
        writer,
        hasher: new StreamingSha256(),
        aesKey,
        expectedChunkIndex: 0,
        currentChunkFrames: [],
        currentChunkReceived: 0,
        currentChunkByteLength: 0,
        bytesReceived: 0,
        activeElapsedMs: 0,
        segmentStartMs: Date.now(),
        lastProgressEmitAt: Date.now(),
        paused: false,
        cancelled: false,
        initPromise,
      });
      this.events.onTransferProgress?.({
        transferId: packet.transferId,
        messageId: packet.messageId,
        peerId: fromPeerId,
        mediaName: packet.mediaName,
        msgType: packet.msgType,
        direction: 'receive',
        bytesTransferred: 0,
        totalBytes: packet.mediaSize,
        percent: 0,
        speedBytesPerSec: 0,
        etaSeconds: 0,
        status: 'transferring',
        resumable: true,
        chunkIndex: 0,
        totalChunks: packet.totalChunks,
        transport,
        updatedAt: Date.now(),
      });
      return;
    }

    if (packet.kind === 'stream-chunk-frame') {
      const inc = this.incomingStreams.get(packet.transferId);
      if (!inc || inc.cancelled) return;
      if (packet.chunkIndex < inc.expectedChunkIndex) return; // Duplicate chunk already written
      if (packet.chunkIndex > inc.expectedChunkIndex) return; // Ordered channel safety

      if (inc.currentChunkFrames.length !== packet.totalFrames) {
        inc.currentChunkFrames = new Array<string>(packet.totalFrames).fill('');
        inc.currentChunkReceived = 0;
        inc.currentChunkByteLength = packet.chunkByteLength;
        inc.currentChunkIv = undefined;
      }
      if (packet.frameIndex === 0 && packet.iv) {
        inc.currentChunkIv = packet.iv;
      }
      if (!inc.currentChunkFrames[packet.frameIndex]) {
        inc.currentChunkReceived += 1;
      }
      inc.currentChunkFrames[packet.frameIndex] = packet.data;

      if (inc.currentChunkReceived === packet.totalFrames) {
        await inc.initPromise;
        const frameBytes = inc.currentChunkFrames.map((f) => base64ToBytesChunk(f));
        const totalWireLen = frameBytes.reduce((sum, b) => sum + b.length, 0);
        const combined = new Uint8Array(totalWireLen);
        let off = 0;
        for (const fb of frameBytes) {
          combined.set(fb, off);
          off += fb.length;
        }
        inc.currentChunkFrames = [];
        inc.currentChunkReceived = 0;

        let plainBytes: Uint8Array;
        if (inc.header.isEncrypted) {
          if (!inc.aesKey || !inc.currentChunkIv) {
            await inc.writer.cleanup();
            this.incomingStreams.delete(packet.transferId);
            this.events.onTransferProgress?.({
              transferId: packet.transferId,
              messageId: inc.header.messageId,
              peerId: fromPeerId,
              mediaName: inc.header.mediaName,
              msgType: inc.header.msgType,
              direction: 'receive',
              bytesTransferred: inc.bytesReceived,
              totalBytes: inc.header.mediaSize,
              percent: Math.round((inc.bytesReceived / Math.max(1, inc.header.mediaSize)) * 100),
              status: 'failed',
              resumable: true,
              errorReason: 'Missing encryption key/IV for chunk decryption.',
              updatedAt: Date.now(),
            });
            return;
          }
          try {
            plainBytes = await decryptStreamChunk(
              inc.aesKey,
              base64ToBytesChunk(inc.currentChunkIv),
              combined,
              packet.transferId,
              packet.chunkIndex
            );
          } catch {
            await inc.writer.cleanup();
            this.incomingStreams.delete(packet.transferId);
            this.events.onTransferProgress?.({
              transferId: packet.transferId,
              messageId: inc.header.messageId,
              peerId: fromPeerId,
              mediaName: inc.header.mediaName,
              msgType: inc.header.msgType,
              direction: 'receive',
              bytesTransferred: inc.bytesReceived,
              totalBytes: inc.header.mediaSize,
              percent: Math.round((inc.bytesReceived / Math.max(1, inc.header.mediaSize)) * 100),
              status: 'failed',
              resumable: true,
              errorReason: 'Encrypted chunk integrity verification failed.',
              updatedAt: Date.now(),
            });
            return;
          }
        } else {
          plainBytes = combined;
        }

        inc.hasher.update(plainBytes);
        await inc.writer.append(plainBytes);
        inc.expectedChunkIndex += 1;
        inc.bytesReceived += plainBytes.length;

        const now = Date.now();
        if (now - inc.lastProgressEmitAt >= 200 || inc.expectedChunkIndex === inc.header.totalChunks) {
          inc.lastProgressEmitAt = now;
          const elapsed = inc.activeElapsedMs + (now - inc.segmentStartMs);
          const rate = computeTransferRateAndEta(inc.bytesReceived, inc.header.mediaSize, elapsed);
          this.events.onTransferProgress?.({
            transferId: packet.transferId,
            messageId: inc.header.messageId,
            peerId: fromPeerId,
            mediaName: inc.header.mediaName,
            msgType: inc.header.msgType,
            direction: 'receive',
            bytesTransferred: inc.bytesReceived,
            totalBytes: inc.header.mediaSize,
            percent: Math.min(99, rate.percent),
            speedBytesPerSec: rate.speedBytesPerSec,
            etaSeconds: rate.etaSeconds,
            status: 'transferring',
            resumable: true,
            chunkIndex: inc.expectedChunkIndex,
            totalChunks: inc.header.totalChunks,
            transport,
            updatedAt: now,
          });
        }
      }
      return;
    }

    if (packet.kind === 'stream-control') {
      if (packet.action === 'pause') {
        const out = this.outgoingStreams.get(packet.transferId);
        if (out) out.paused = true;
        const inc = this.incomingStreams.get(packet.transferId);
        if (inc && !inc.paused) {
          inc.paused = true;
          inc.activeElapsedMs += Date.now() - inc.segmentStartMs;
          this.events.onTransferProgress?.({
            transferId: packet.transferId,
            messageId: inc.header.messageId,
            peerId: fromPeerId,
            mediaName: inc.header.mediaName,
            msgType: inc.header.msgType,
            direction: 'receive',
            bytesTransferred: inc.bytesReceived,
            totalBytes: inc.header.mediaSize,
            percent: Math.round((inc.bytesReceived / Math.max(1, inc.header.mediaSize)) * 100),
            speedBytesPerSec: 0,
            status: 'paused',
            resumable: true,
            chunkIndex: inc.expectedChunkIndex,
            totalChunks: inc.header.totalChunks,
            updatedAt: Date.now(),
          });
        }
      } else if (packet.action === 'resume') {
        const out = this.outgoingStreams.get(packet.transferId);
        if (out) {
          if (typeof packet.resumeFromChunk === 'number' && packet.resumeFromChunk >= 0) {
            out.nextChunkIndex = Math.min(packet.resumeFromChunk, out.totalChunks);
          }
          out.paused = false;
          void this.pumpOutgoingStream(out);
        }
        const inc = this.incomingStreams.get(packet.transferId);
        if (inc) {
          inc.paused = false;
          inc.segmentStartMs = Date.now();
        }
      } else if (packet.action === 'cancel') {
        const out = this.outgoingStreams.get(packet.transferId);
        if (out) out.cancelled = true;
        const inc = this.incomingStreams.get(packet.transferId);
        if (inc) {
          inc.cancelled = true;
          await inc.writer.cleanup();
          this.incomingStreams.delete(packet.transferId);
          this.events.onTransferProgress?.({
            transferId: packet.transferId,
            messageId: inc.header.messageId,
            peerId: fromPeerId,
            mediaName: inc.header.mediaName,
            msgType: inc.header.msgType,
            direction: 'receive',
            bytesTransferred: inc.bytesReceived,
            totalBytes: inc.header.mediaSize,
            percent: Math.round((inc.bytesReceived / Math.max(1, inc.header.mediaSize)) * 100),
            status: 'cancelled',
            resumable: false,
            updatedAt: Date.now(),
          });
        }
      }
      return;
    }

    if (packet.kind === 'stream-complete') {
      const inc = this.incomingStreams.get(packet.transferId);
      if (!inc) return;
      this.incomingStreams.delete(packet.transferId);
      if (this.trackSeenId(this.seenTransferIds, packet.transferId)) {
        await inc.writer.cleanup();
        return;
      }

      await inc.initPromise;
      const actualSha = inc.hasher.digestHex();
      const verified = actualSha === packet.sha256 && inc.bytesReceived === packet.totalBytes;
      if (!verified) {
        await inc.writer.cleanup();
        const errText = 'SHA-256 integrity check failed on received offline file.';
        this.events.onTransferProgress?.({
          transferId: packet.transferId,
          messageId: inc.header.messageId,
          peerId: fromPeerId,
          mediaName: inc.header.mediaName,
          msgType: inc.header.msgType,
          direction: 'receive',
          bytesTransferred: inc.bytesReceived,
          totalBytes: inc.header.mediaSize,
          percent: 0,
          status: 'failed',
          sha256Verified: false,
          errorReason: errText,
          updatedAt: Date.now(),
        });
        await this.sendRawPacket(fromPeerId, {
          kind: 'stream-verified',
          transferId: packet.transferId,
          messageId: inc.header.messageId,
          conversationId: inc.header.conversationId,
          ok: false,
          error: errText,
        }).catch(() => {});
        return;
      }

      const blob = await inc.writer.finalizeAsBlob();
      const blobUrl = triggerLocalBlobDownload(blob, inc.writer.filename);
      await inc.writer.cleanup();

      const convId = inc.header.conversationId.startsWith('group:')
        ? inc.header.conversationId
        : `dm:${fromPeerId}`;
      const msg: NearbyMessage = {
        id: inc.header.messageId,
        conversationId: convId,
        senderId: fromPeerId,
        senderName: inc.header.senderName,
        type: inc.header.msgType,
        text: '',
        isEncrypted: inc.header.isEncrypted,
        mediaName: inc.writer.filename,
        mediaMime: inc.header.mediaMime,
        mediaSize: inc.header.mediaSize,
        savedToDevice: true,
        savedPath: `Downloads/${inc.writer.filename}`,
        sha256: actualSha,
        sha256Verified: true,
        timestamp: inc.header.timestamp,
        deliveryStatus: 'delivered',
        transportUsed: transport,
      };
      // Only attach transient blobUrl in-memory for instant preview; never bloat IndexedDB with base64
      await saveNearbyMessage(msg);
      msg.mediaDataUrl = blobUrl;

      this.events.onTransferProgress?.({
        transferId: packet.transferId,
        messageId: inc.header.messageId,
        peerId: fromPeerId,
        mediaName: inc.writer.filename,
        msgType: inc.header.msgType,
        direction: 'receive',
        bytesTransferred: inc.header.mediaSize,
        totalBytes: inc.header.mediaSize,
        percent: 100,
        speedBytesPerSec: 0,
        etaSeconds: 0,
        status: 'completed',
        savedToDevice: true,
        savedPath: `Downloads/${inc.writer.filename}`,
        sha256Verified: true,
        transport,
        updatedAt: Date.now(),
      });
      this.events.onMessageReceived?.(msg);
      await this.sendRawPacket(fromPeerId, {
        kind: 'stream-verified',
        transferId: packet.transferId,
        messageId: inc.header.messageId,
        conversationId: inc.header.conversationId,
        ok: true,
        savedPath: `Downloads/${inc.writer.filename}`,
      }).catch(() => {});
      return;
    }

    if (packet.kind === 'stream-verified') {
      if (packet.ok) {
        await updateNearbyMessageStatus(packet.messageId, 'delivered');
        this.events.onMessageStatusChanged?.(packet.messageId, 'delivered');
      } else {
        await updateNearbyMessageStatus(packet.messageId, 'failed', packet.error);
        this.events.onMessageStatusChanged?.(packet.messageId, 'failed', packet.error);
      }
      return;
    }

    if (packet.kind === 'delivery-ack') {
      await updateNearbyMessageStatus(packet.messageId, 'delivered');
      this.events.onMessageStatusChanged?.(packet.messageId, 'delivered');
      return;
    }

    if (packet.kind === 'disconnect-notice') {
      // Remote peer explicitly pressed Disconnect — persist flag & do NOT auto-reconnect.
      this.setManualDisconnect(fromPeerId, true);
      this.cancelAutoReconnect(fromPeerId);
      this.lastPeerActivityAt.delete(fromPeerId);
      this.missedHeartbeats.delete(fromPeerId);
      const rtc = this.webRtcSessions.get(fromPeerId);
      if (rtc) {
        this.webRtcSessions.delete(fromPeerId);
        rtc.dc?.close();
        rtc.pc.close();
      }
      const existing = this.peersMap.get(fromPeerId);
      if (existing) {
        await this.upsertPeer({
          ...existing,
          manuallyDisconnected: true,
          state: 'manually-disconnected',
          transportStatusLabel: 'Manually Disconnected',
          lastSeenAt: Date.now(),
        });
      }
      this.stopHeartbeatMonitorIfIdle();
      return;
    }

    if (packet.kind === 'call-signal') {
      if (isValidCallSignalPacket(packet)) {
        this.events.onCallSignal?.(fromPeerId, packet, transport);
      }
    }
  }

  async sendCallSignal(
    peerId: string,
    packet: Extract<NearbyWirePacket, { kind: 'call-signal' }>
  ): Promise<boolean> {
    try {
      await this.sendRawPacket(peerId, packet);
      return true;
    } catch {
      return false;
    }
  }

  async setNativeSpeakerphone(speaker: boolean): Promise<{ ok: boolean; usedNative: boolean }> {
    const bridge = getNativeBridge();
    if (!bridge?.setAudioRoute) {
      return { ok: false, usedNative: false };
    }
    try {
      const res = await bridge.setAudioRoute({ speaker });
      return { ok: Boolean(res?.ok), usedNative: true };
    } catch {
      return { ok: false, usedNative: true };
    }
  }

  async resetNativeSpeakerphone(): Promise<void> {
    const bridge = getNativeBridge();
    if (!bridge?.resetAudioRoute) return;
    try {
      await bridge.resetAudioRoute();
    } catch {
      // ignore cleanup failure
    }
  }

  dispose() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.reconnectTimers.forEach((timer) => clearTimeout(timer));
    this.reconnectTimers.clear();
    this.reconnectAttempts.clear();
    this.inFlightConnectPeers.clear();
    this.lastPeerActivityAt.clear();
    this.missedHeartbeats.clear();

    if (this.activeInvite) {
      this.cleanupInviteTimers(this.activeInvite);
      this.activeInvite = null;
    }
    if (this.broadcastChannel) {
      this.broadcastChannel.close();
      this.broadcastChannel = null;
    }
    this.nativeRemovers.forEach((rm) => rm());
    this.nativeRemovers = [];
    this.nativeListenersAttached = false;
    this.lifecycleRemovers.forEach((rm) => rm());
    this.lifecycleRemovers = [];
    this.lifecycleListenersAttached = false;
    if (this.nativeWifiStatusRemover) {
      this.nativeWifiStatusRemover();
      this.nativeWifiStatusRemover = null;
    }
    this.nativeWifiStatusListenerAttached = false;
    this.webRtcSessions.forEach((s) => {
      s.dc?.close();
      s.pc.close();
    });
    this.webRtcSessions.clear();
    this.pendingOfferSessions.forEach((s) => {
      s.dc?.close();
      s.pc.close();
    });
    this.pendingOfferSessions.clear();
    this.bleSessions.forEach((b) => b.device.gatt?.disconnect());
    this.bleSessions.clear();
  }
}

let sharedNearbyTransportManager: NearbyTransportManager | null = null;

/**
 * Returns a single shared transport manager so switching away from the Nearby Chat
 * tab inside WAQAS CHAT does not close active offline connections.
 */
export function getSharedNearbyTransportManager(): NearbyTransportManager {
  if (!sharedNearbyTransportManager) {
    sharedNearbyTransportManager = new NearbyTransportManager();
  }
  return sharedNearbyTransportManager;
}
