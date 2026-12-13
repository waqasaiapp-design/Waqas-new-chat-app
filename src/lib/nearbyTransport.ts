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
  NearbyTransportMethod,
} from '../types/nearby';
import {
  BLE_CHUNK_SIZE,
  buildMediaTransferPackets,
  decodeOfflinePairingToken,
  encodeOfflinePairingToken,
  getApproxRangeForTransport,
  getTransportDisplayLabel,
  NearbyWirePacket,
  reassembleMediaPayload,
  sealNearbyText,
  unsealNearbyText,
  WAQAS_NEARBY_BLE_IDENTITY_CHAR,
  WAQAS_NEARBY_BLE_RX_CHAR,
  WAQAS_NEARBY_BLE_SERVICE,
  WAQAS_NEARBY_BLE_TX_CHAR,
  WEBRTC_CHUNK_SIZE,
} from './nearbyProtocol';
import {
  appendNearbyHistory,
  saveNearbyMessage,
  saveNearbyPeer,
  updateNearbyMessageStatus,
} from './nearbyStore';

export interface WaqasNearbyNativeBridge {
  getPlatformInfo(): Promise<{
    platform: 'android' | 'ios';
    supportsNearbyConnections?: boolean;
    supportsWifiDirect?: boolean;
    supportsMultipeer?: boolean;
    supportsBleGatt?: boolean;
  }>;
  checkPermissions(): Promise<{
    bluetooth: NearbyPermissionState;
    nearbyWifi: NearbyPermissionState;
  }>;
  requestPermissions(): Promise<{
    bluetooth: NearbyPermissionState;
    nearbyWifi: NearbyPermissionState;
    message?: string;
  }>;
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
  addListener?(
    eventName: string,
    listener: (data: Record<string, unknown>) => void
  ): Promise<{ remove: () => void }>;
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
}

export interface NearbyTransportEvents {
  onPeersUpdated?: (peers: NearbyPeer[]) => void;
  onIncomingRequest?: (req: NearbyConnectionRequest) => void;
  onMessageReceived?: (msg: NearbyMessage) => void;
  onMessageStatusChanged?: (
    messageId: string,
    status: NearbyMessage['deliveryStatus']
  ) => void;
  onStatusBanner?: (banner: { type: 'info' | 'error' | 'warn'; text: string }) => void;
  onCapabilitiesUpdated?: (caps: NearbyPlatformCapabilities) => void;
}

function getNativeBridge(): WaqasNearbyNativeBridge | null {
  return (
    window.Capacitor?.Plugins?.WaqasNearby || window.WaqasNearbyNative || null
  );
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
      const cameraPerm = hasCamera ? await queryBrowserPermission('camera') : 'unsupported';
      const micPerm = hasMic ? await queryBrowserPermission('microphone') : 'unsupported';
      return {
        runtime: info.platform === 'ios' ? 'capacitor-ios' : 'capacitor-android',
        platformLabel:
          info.platform === 'ios'
            ? 'Native iOS (Multipeer + CoreBluetooth)'
            : 'Native Android (Nearby Connections + BLE + Wi-Fi Direct)',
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
        },
      };
    } catch {
      // Fallback to web capabilities if bridge probe failed
    }
  }

  const navBt = navigator as NavigatorWithBluetooth;
  const hasWebBluetooth = typeof navBt.bluetooth?.requestDevice === 'function';
  const btAvailable =
    hasWebBluetooth && typeof navBt.bluetooth?.getAvailability === 'function'
      ? await navBt.bluetooth.getAvailability().catch(() => true)
      : hasWebBluetooth;

  const isChromium = /Chrome|Edg|Android/i.test(navigator.userAgent);
  const cameraPerm = hasCamera ? await queryBrowserPermission('camera') : 'unsupported';
  const micPerm = hasMic ? await queryBrowserPermission('microphone') : 'unsupported';

  return {
    runtime: isChromium ? 'browser-chromium' : 'browser-standard',
    platformLabel: btAvailable
      ? 'Web Browser (Web Bluetooth BLE Client + Offline Local WebRTC P2P)'
      : 'Web Browser (Offline Local WebRTC P2P via Hotspot / Wi-Fi)',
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

export class NearbyTransportManager {
  private peersMap = new Map<string, NearbyPeer>();
  private webRtcSessions = new Map<string, WebRtcPeerSession>();
  private pendingOfferSessions = new Map<string, WebRtcPeerSession>();
  private bleSessions = new Map<string, BleGattSession>();
  private transferBuffers = new Map<string, IncomingTransferBuffer>();
  private bleTextBuffers = new Map<string, string>();
  private nativeListenersAttached = false;
  private nativeRemovers: Array<() => void> = [];
  private isScanning = false;

  private events: NearbyTransportEvents = {};
  private myIdentity: NearbyPublicIdentity | null = null;
  private settings: NearbySettings | null = null;

  configure(params: {
    identity: NearbyPublicIdentity;
    settings: NearbySettings;
    events: NearbyTransportEvents;
  }) {
    this.myIdentity = params.identity;
    this.settings = params.settings;
    this.events = params.events;
  }

  seedStoredPeers(stored: NearbyPeer[]) {
    stored.forEach((p) => {
      const normalized: NearbyPeer = {
        ...p,
        state:
          p.blocked
            ? 'blocked'
            : p.state === 'connected' || p.state === 'connecting' || p.state === 'reconnecting'
              ? 'disconnected'
              : p.state,
        transportStatusLabel: p.blocked
          ? 'Blocked'
          : getTransportDisplayLabel(p.transport, 'disconnected'),
      };
      this.peersMap.set(p.peerId, normalized);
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

  private emitPeers() {
    this.events.onPeersUpdated?.(this.getPeers());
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
        if (res.message) {
          this.events.onStatusBanner?.({
            type: res.bluetooth === 'denied' ? 'error' : 'info',
            text: res.message,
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
    }
    const caps = await detectNearbyCapabilities();
    this.events.onCapabilitiesUpdated?.(caps);
    return caps;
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
      const nextPeer: NearbyPeer = {
        peerId,
        deviceName: String(data.deviceName || existing?.deviceName || 'Nearby Device'),
        username: String(data.username || existing?.username || 'waqas_user'),
        displayName: String(data.displayName || data.deviceName || 'Nearby User'),
        photoUrl: typeof data.photoUrl === 'string' ? data.photoUrl : existing?.photoUrl,
        publicKeyJwk:
          typeof data.publicKeyJwk === 'string'
            ? data.publicKeyJwk
            : existing?.publicKeyJwk,
        platform: (data.platform as 'android' | 'ios' | 'web') || 'android',
        transport,
        transportStatusLabel: getTransportDisplayLabel(transport, 'discovered'),
        state: existing?.state === 'connected' ? 'connected' : 'discovered',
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
      const updated: NearbyPeer = {
        ...existing,
        transport,
        state,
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

    this.nativeRemovers.push(r1.remove, r2.remove, r3.remove, r4.remove);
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

    // Standard Web / PWA browser: honest status (never generates fake nearby users!)
    const caps = await detectNearbyCapabilities();
    if (caps.supportsWebBluetooth) {
      this.events.onStatusBanner?.({
        type: 'info',
        text: 'Scanner active in browser mode. Use "Scan BLE Device" for Web Bluetooth or "Pair via Offline QR / Hotspot" for direct Android ↔ iPhone local Wi-Fi P2P.',
      });
    } else {
      this.events.onStatusBanner?.({
        type: 'warn',
        text: 'This browser does not expose native Bluetooth/Wi-Fi Direct radios. Use "Pair via Offline QR / Hotspot" for genuine zero-internet WebRTC P2P, or run the WAQAS CHAT Android/iOS native wrapper.',
      });
    }
  }

  async stopScanning(): Promise<void> {
    this.isScanning = false;
    const bridge = getNativeBridge();
    if (bridge) {
      await bridge.stopDiscovery().catch(() => {});
    }
  }

  // Real browser Web Bluetooth BLE scan (Chromium / Android Chrome)
  async scanWebBluetoothDevice(): Promise<NearbyPeer | null> {
    const navBt = navigator as NavigatorWithBluetooth;
    if (!navBt.bluetooth?.requestDevice) {
      this.events.onStatusBanner?.({
        type: 'error',
        text: 'Web Bluetooth is not supported in this browser (e.g. iOS Safari or Firefox). Use Offline QR / Local Hotspot P2P or the native iOS/Android app.',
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
        this.bleSessions.delete(peerId);
        const existing = this.peersMap.get(peerId);
        if (existing) {
          this.upsertPeer({
            ...existing,
            state: 'disconnected',
            transportStatusLabel: 'Disconnected',
          });
        }
      });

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
          text: 'No WAQAS NEARBY BLE advertisers selected. (Browsers only discover peripherals actively advertising WAQAS GATT UUID.)',
        });
      } else if (name === 'NotAllowedError' || name === 'SecurityError') {
        this.events.onStatusBanner?.({
          type: 'error',
          text: 'Bluetooth permission was denied by the browser or OS. Allow Bluetooth access in site settings and retry.',
        });
      } else {
        this.events.onStatusBanner?.({
          type: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'Web Bluetooth connection failed.',
        });
      }
      return null;
    }
  }

  // Real Offline P2P WebRTC Offer (zero internet servers: iceServers: [])
  async createOfflineOffer(): Promise<{ requestId: string; offerToken: string }> {
    if (!this.myIdentity) {
      throw new Error('Nearby identity is not initialized yet.');
    }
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
      identity: this.myIdentity,
      sdp: {
        type: pc.localDescription.type,
        sdp: pc.localDescription.sdp,
      },
      createdAt: Date.now(),
    });

    return { requestId, offerToken };
  }

  // Step 1 on Receiver: Parse Offer and show Accept/Reject approval card first
  async receiveOfflineOfferToken(rawToken: string): Promise<NearbyConnectionRequest> {
    const parsed = decodeOfflinePairingToken(rawToken);
    if (parsed.kind !== 'offer') {
      throw new Error('This token is an Answer token, not an Offer. Paste it in "Complete Pairing".');
    }
    if (this.settings?.blockedPeerIds.includes(parsed.identity.peerId)) {
      throw new Error(`Blocked peer @${parsed.identity.username} cannot connect.`);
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
      transportStatusLabel: 'Approval Required',
      state: 'request-received',
      approxRangeLabel: '~30-50m Local Wi-Fi / Hotspot range',
      discoveredAt: Date.now(),
      lastSeenAt: Date.now(),
      blocked: false,
    };
    await this.upsertPeer(peer);

    const req: NearbyConnectionRequest = {
      requestId: parsed.requestId,
      peer,
      direction: 'incoming',
      transport: 'webrtc-local-p2p',
      receivedAt: Date.now(),
      pairingToken: rawToken.trim(),
    };
    this.events.onIncomingRequest?.(req);
    return req;
  }

  // Step 2 on Receiver: User explicitly clicks Accept -> creates Answer token
  async acceptOfflineOfferToken(rawToken: string): Promise<{
    peer: NearbyPeer;
    answerToken: string;
  }> {
    if (!this.myIdentity) {
      throw new Error('Nearby identity is not initialized yet.');
    }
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
    await appendNearbyHistory({
      id: `hist_${Date.now()}_${peer.peerId}`,
      peerId: peer.peerId,
      deviceName: peer.deviceName,
      username: peer.username,
      transport: 'webrtc-local-p2p',
      event: 'request-accepted',
      note: 'Accepted incoming local P2P connection request',
      timestamp: Date.now(),
    });

    const answerToken = encodeOfflinePairingToken({
      v: 1,
      kind: 'answer',
      requestId: parsed.requestId,
      identity: this.myIdentity,
      sdp: {
        type: pc.localDescription.type,
        sdp: pc.localDescription.sdp,
      },
      createdAt: Date.now(),
    });

    return { peer, answerToken };
  }

  // Step 3 on Initiator: Apply Receiver's Answer token -> P2P DataChannel opens!
  async completeOfflineAnswer(answerRawToken: string): Promise<NearbyPeer> {
    const parsed = decodeOfflinePairingToken(answerRawToken);
    if (parsed.kind !== 'answer') {
      throw new Error('Expected an Answer token (WNC1:) from the peer device.');
    }
    const session = this.pendingOfferSessions.get(parsed.requestId);
    if (!session) {
      throw new Error('No matching pending Offer session found for this Answer. Create a new Offer and retry.');
    }

    session.peerId = parsed.identity.peerId;
    this.pendingOfferSessions.delete(parsed.requestId);
    this.webRtcSessions.set(parsed.identity.peerId, session);

    session.pc.onconnectionstatechange = () => {
      this.handleWebRtcStateChange(parsed.identity.peerId, session.pc.connectionState);
    };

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
    await session.pc.setRemoteDescription(parsed.sdp);
    return peer;
  }

  private wireDataChannel(session: WebRtcPeerSession, dc: RTCDataChannel) {
    dc.onopen = async () => {
      const peerId = session.peerId;
      const existing = this.peersMap.get(peerId);
      if (existing) {
        await this.upsertPeer({
          ...existing,
          state: 'connected',
          transportStatusLabel: 'Local P2P Connected',
          lastSeenAt: Date.now(),
          lastConnectedAt: Date.now(),
        });
        await appendNearbyHistory({
          id: `hist_${Date.now()}_${peerId}`,
          peerId,
          deviceName: existing.deviceName,
          username: existing.username,
          transport: 'webrtc-local-p2p',
          event: 'connected',
          note: 'Local P2P Connected (Offline WebRTC DataChannel)',
          timestamp: Date.now(),
        });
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
      const existing = this.peersMap.get(session.peerId);
      if (existing && existing.state !== 'blocked') {
        this.upsertPeer({
          ...existing,
          state: 'disconnected',
          transportStatusLabel: 'Disconnected',
          lastSeenAt: Date.now(),
        });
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
    let nextState: NearbyConnectionState = existing.state;
    if (rtcState === 'connected') nextState = 'connected';
    else if (rtcState === 'connecting') nextState = 'connecting';
    else if (rtcState === 'disconnected') nextState = 'reconnecting';
    else if (rtcState === 'failed' || rtcState === 'closed') nextState = 'disconnected';

    if (nextState !== existing.state) {
      this.upsertPeer({
        ...existing,
        state: nextState,
        transportStatusLabel: getTransportDisplayLabel(existing.transport, nextState),
        lastSeenAt: Date.now(),
      });
    }
  }

  async sendConnectionRequestToPeer(peerId: string): Promise<void> {
    if (!this.myIdentity) return;
    const peer = this.peersMap.get(peerId);
    if (!peer) return;

    const bridge = getNativeBridge();
    if (bridge && peer.transport !== 'webrtc-local-p2p' && peer.transport !== 'web-bluetooth') {
      await this.upsertPeer({
        ...peer,
        state: 'request-sent',
        transportStatusLabel: 'Request Sent',
      });
      await bridge.sendConnectionRequest({ peerId, identity: this.myIdentity });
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
        await appendNearbyHistory({
          id: `hist_${Date.now()}_${request.peer.peerId}`,
          peerId: request.peer.peerId,
          deviceName: request.peer.deviceName,
          username: request.peer.username,
          transport: request.transport,
          event: 'request-rejected',
          note: 'Rejected offline pairing request',
          timestamp: Date.now(),
        });
      }
    }
    return {};
  }

  async disconnectPeer(peerId: string): Promise<void> {
    const peer = this.peersMap.get(peerId);
    if (!peer) return;

    await this.sendRawPacket(peerId, {
      kind: 'disconnect-notice',
      peerId: this.myIdentity?.peerId || '',
      reason: 'User disconnected manually',
    }).catch(() => {});

    const bridge = getNativeBridge();
    if (bridge && peer.transport !== 'webrtc-local-p2p' && peer.transport !== 'web-bluetooth') {
      await bridge.disconnectPeer({ peerId }).catch(() => {});
    }

    const rtc = this.webRtcSessions.get(peerId);
    if (rtc) {
      rtc.dc?.close();
      rtc.pc.close();
      this.webRtcSessions.delete(peerId);
    }

    const ble = this.bleSessions.get(peerId);
    if (ble) {
      ble.device.gatt?.disconnect();
      this.bleSessions.delete(peerId);
    }

    await this.upsertPeer({
      ...peer,
      state: 'disconnected',
      transportStatusLabel: 'Disconnected',
      lastSeenAt: Date.now(),
    });
    await appendNearbyHistory({
      id: `hist_${Date.now()}_${peerId}`,
      peerId,
      deviceName: peer.deviceName,
      username: peer.username,
      transport: peer.transport,
      event: 'disconnected',
      note: 'Disconnected manually',
      timestamp: Date.now(),
    });
  }

  async reconnectPeer(peerId: string): Promise<void> {
    if (!this.myIdentity) return;
    const peer = this.peersMap.get(peerId);
    if (!peer) return;

    await this.upsertPeer({
      ...peer,
      state: 'reconnecting',
      transportStatusLabel: 'Reconnecting',
    });

    const bridge = getNativeBridge();
    if (bridge && peer.transport !== 'webrtc-local-p2p' && peer.transport !== 'web-bluetooth') {
      await bridge.reconnectPeer({ peerId, identity: this.myIdentity });
      return;
    }

    if (peer.transport === 'web-bluetooth') {
      await this.scanWebBluetoothDevice();
      return;
    }

    this.events.onStatusBanner?.({
      type: 'info',
      text: 'WebRTC offline peers require a fresh local Offer/Answer QR scan to re-establish direct DataChannel after closing.',
    });
    await this.upsertPeer({
      ...peer,
      state: 'disconnected',
      transportStatusLabel: 'Disconnected',
    });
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

    const rtc = this.webRtcSessions.get(peerId);
    if (rtc?.dc && rtc.dc.readyState === 'open') {
      rtc.dc.send(serialized);
      return true;
    }

    const ble = this.bleSessions.get(peerId);
    if (ble) {
      const encoded = new TextEncoder().encode(`${serialized}\n`);
      // Write in small BLE GATT MTU slices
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
  }): Promise<NearbyMessage> {
    if (!this.myIdentity) {
      throw new Error('Nearby identity not ready.');
    }

    const messageId = `nmsg_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const now = Date.now();
    const firstPeer = this.peersMap.get(params.targetPeerIds[0]);
    const transportUsed: NearbyTransportMethod =
      firstPeer?.transport || 'webrtc-local-p2p';

    const localMsg: NearbyMessage = {
      id: messageId,
      conversationId: params.conversationId,
      senderId: this.myIdentity.peerId,
      senderName: this.myIdentity.displayName,
      type: 'text',
      text: params.text,
      isEncrypted: Boolean(firstPeer?.publicKeyJwk),
      timestamp: now,
      deliveryStatus: 'sending',
      transportUsed,
    };
    await saveNearbyMessage(localMsg);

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
        messageId,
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
        timestamp: now,
      });
      if (ok) sentCount += 1;
    }

    const finalStatus: NearbyMessage['deliveryStatus'] =
      sentCount > 0 ? 'sent' : 'failed';
    localMsg.deliveryStatus = finalStatus;
    await updateNearbyMessageStatus(messageId, finalStatus);
    this.events.onMessageStatusChanged?.(messageId, finalStatus);
    return localMsg;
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
  }): Promise<NearbyMessage> {
    if (!this.myIdentity) {
      throw new Error('Nearby identity not ready.');
    }

    const messageId = `nmsg_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
    const now = Date.now();
    const firstPeer = this.peersMap.get(params.targetPeerIds[0]);
    const transportUsed: NearbyTransportMethod =
      firstPeer?.transport || 'webrtc-local-p2p';

    const localMsg: NearbyMessage = {
      id: messageId,
      conversationId: params.conversationId,
      senderId: this.myIdentity.peerId,
      senderName: this.myIdentity.displayName,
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

    let sentCount = 0;
    for (const targetPeerId of params.targetPeerIds) {
      const peer = this.peersMap.get(targetPeerId);
      if (!peer || peer.state !== 'connected') continue;
      const chunkSize =
        peer.transport === 'ble-gatt' || peer.transport === 'web-bluetooth'
          ? BLE_CHUNK_SIZE
          : WEBRTC_CHUNK_SIZE;
      const packets = await buildMediaTransferPackets({
        transferId: `xfer_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`,
        messageId,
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
        timestamp: now,
      });

      let allOk = true;
      for (const pkt of packets) {
        const ok = await this.sendRawPacket(targetPeerId, pkt);
        if (!ok) {
          allOk = false;
          break;
        }
      }
      if (allOk) sentCount += 1;
    }

    const finalStatus: NearbyMessage['deliveryStatus'] =
      sentCount > 0 ? 'sent' : 'failed';
    localMsg.deliveryStatus = finalStatus;
    await updateNearbyMessageStatus(messageId, finalStatus);
    this.events.onMessageStatusChanged?.(messageId, finalStatus);
    return localMsg;
  }

  private async handleIncomingWirePacket(
    fromPeerId: string,
    transport: NearbyTransportMethod,
    packet: NearbyWirePacket
  ) {
    if (this.settings?.blockedPeerIds.includes(fromPeerId)) return;
    if (!this.myIdentity) return;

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
      this.transferBuffers.set(packet.transferId, {
        header: packet,
        chunks: new Array<string>(packet.totalChunks).fill(''),
        receivedCount: 0,
      });
      return;
    }

    if (packet.kind === 'media-chunk') {
      const buf = this.transferBuffers.get(packet.transferId);
      if (!buf) return;
      if (packet.chunkIndex >= 0 && packet.chunkIndex < buf.header.totalChunks) {
        if (!buf.chunks[packet.chunkIndex]) buf.receivedCount += 1;
        buf.chunks[packet.chunkIndex] = packet.data;
      }
      return;
    }

    if (packet.kind === 'media-complete') {
      const buf = this.transferBuffers.get(packet.transferId);
      this.transferBuffers.delete(packet.transferId);
      if (!buf) return;

      const res = await reassembleMediaPayload(
        this.myIdentity.peerId,
        buf.chunks,
        buf.header.sha256,
        buf.header.isEncrypted
      );
      if (!res.ok || !res.dataUrl) {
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
      this.events.onMessageReceived?.(msg);
      await this.sendRawPacket(fromPeerId, {
        kind: 'delivery-ack',
        messageId: buf.header.messageId,
        conversationId: buf.header.conversationId,
        receivedAt: Date.now(),
      }).catch(() => {});
      return;
    }

    if (packet.kind === 'delivery-ack') {
      await updateNearbyMessageStatus(packet.messageId, 'delivered');
      this.events.onMessageStatusChanged?.(packet.messageId, 'delivered');
      return;
    }

    if (packet.kind === 'disconnect-notice') {
      const existing = this.peersMap.get(fromPeerId);
      if (existing) {
        await this.upsertPeer({
          ...existing,
          state: 'disconnected',
          transportStatusLabel: 'Disconnected',
        });
      }
    }
  }

  dispose() {
    this.nativeRemovers.forEach((rm) => rm());
    this.nativeRemovers = [];
    this.nativeListenersAttached = false;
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
