import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bluetooth,
  Camera,
  Check,
  CheckCheck,
  Download,
  ExternalLink,
  EyeOff,
  FileText,
  FolderOpen,
  History,
  Image as ImageIcon,
  Loader2,
  Lock,
  MessageSquare,
  Mic,
  Music,
  Paperclip,
  Pause,
  Phone,
  Play,
  QrCode,
  Radio,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  Shield,
  ShieldAlert,
  Slash,
  Smile,
  Square,
  Trash2,
  UserPlus,
  Users,
  Video,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import { ensureIdentityKeyPair } from '../lib/crypto';
import {
  canTransportSupportLiveCalls,
  getConnectionStateLabel,
  INLINE_DATAURL_THRESHOLD_BYTES,
  isRecoveringPeerState,
  MAX_NEARBY_FILE_BYTES,
} from '../lib/nearbyProtocol';
import { formatEtaSeconds, formatTransferSpeed } from '../lib/nearbyLargeTransfer';
import { OfflineCallEngine } from '../lib/offlineCallEngine';
import {
  appendNearbyHistory,
  clearNearbyHistory,
  defaultNearbySettings,
  deleteNearbyConversationMessages,
  listNearbyGroups,
  listNearbyHistory,
  listNearbyMessages,
  listNearbyPeers,
  loadNearbySettings,
  saveNearbyGroup,
  saveNearbyPeer,
  saveNearbySettings,
} from '../lib/nearbyStore';
import {
  detectNearbyCapabilities,
  getSharedNearbyTransportManager,
  NearbyTransportManager,
} from '../lib/nearbyTransport';
import { Language, UserProfile } from '../types/chat';
import {
  NearbyCallSession,
  NearbyCallType,
  NearbyConnectionRequest,
  NearbyGroup,
  NearbyHistoryEntry,
  NearbyMessage,
  NearbyPeer,
  NearbyPlatformCapabilities,
  NearbyPublicIdentity,
  NearbySettings,
  NearbySubTab,
  NearbyTransferProgress,
  NearbyTransportMethod,
  OfflinePairingInvite,
} from '../types/nearby';
import { OfflineCallOverlay } from './OfflineCallOverlay';
import { OfflineQrPairingModal } from './OfflineQrPairingModal';

interface NearbyChatPanelProps {
  myProfile: UserProfile;
  language: Language;
}

const QUICK_EMOJIS = ['👍', '❤️', '😊', '🙏', '✅', '📍', '📶', '🎉', '🔥', '😂'];

function formatMsgTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function getPeerStateColorClass(state: string): string {
  switch (state) {
    case 'connected':
      return 'text-emerald-700 dark:text-emerald-400 font-semibold';
    case 'reconnecting':
      return 'text-amber-600 dark:text-amber-400 font-semibold';
    case 'temporarily-disconnected':
      return 'text-orange-600 dark:text-orange-400 font-semibold';
    case 'waiting-for-device':
      return 'text-sky-600 dark:text-sky-400 font-semibold';
    case 'manually-disconnected':
    default:
      return 'text-slate-500 dark:text-slate-400';
  }
}

function formatBytes(bytes?: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileToDataUrl(file: File | Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

export const NearbyChatPanel: React.FC<NearbyChatPanelProps> = ({
  myProfile,
  language,
}) => {
  const [subTab, setSubTab] = useState<NearbySubTab>('scan');
  const [capabilities, setCapabilities] = useState<NearbyPlatformCapabilities | null>(null);
  const [settings, setSettings] = useState<NearbySettings>(() =>
    defaultNearbySettings(`${myProfile.fullName}'s Device`)
  );
  const [myIdentity, setMyIdentity] = useState<NearbyPublicIdentity | null>(null);

  const [peers, setPeers] = useState<NearbyPeer[]>([]);
  const [incomingRequests, setIncomingRequests] = useState<NearbyConnectionRequest[]>([]);
  const [groups, setGroups] = useState<NearbyGroup[]>([]);
  const [history, setHistory] = useState<NearbyHistoryEntry[]>([]);
  const [messages, setMessages] = useState<NearbyMessage[]>([]);

  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [requestingPerms, setRequestingPerms] = useState(false);
  const [permFeedback, setPermFeedback] = useState<{
    type: 'info' | 'error' | 'warn';
    text: string;
  } | null>(null);
  const [banner, setBanner] = useState<{ type: 'info' | 'error' | 'warn'; text: string } | null>(null);
  const [showQrModal, setShowQrModal] = useState(false);
  const [qrModalMode, setQrModalMode] = useState<'invite' | 'join'>('invite');
  const [activeInvite, setActiveInvite] = useState<OfflinePairingInvite | null>(null);
  const [transferProgressMap, setTransferProgressMap] = useState<
    Record<string, NearbyTransferProgress>
  >({});
  const [galleryFilter, setGalleryFilter] = useState<
    'all' | 'image' | 'video' | 'audio' | 'file' | 'transfers'
  >('all');
  const [showNewGroupModal, setShowNewGroupModal] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [selectedGroupMemberIds, setSelectedGroupMemberIds] = useState<string[]>([]);

  // Composer state
  const [draftText, setDraftText] = useState('');
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [sending, setSending] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [voiceSeconds, setVoiceSeconds] = useState(0);

  // Offline P2P Audio & Video Call state
  const [callSession, setCallSession] = useState<NearbyCallSession | null>(null);
  const [localCallStream, setLocalCallStream] = useState<MediaStream | null>(null);
  const [remoteCallStream, setRemoteCallStream] = useState<MediaStream | null>(null);

  const transportRef = useRef<NearbyTransportManager | null>(null);
  const callEngineRef = useRef<OfflineCallEngine | null>(null);
  const peersRef = useRef<NearbyPeer[]>([]);
  const mediaInputRef = useRef<HTMLInputElement | null>(null);
  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const voiceRecorderRef = useRef<MediaRecorder | null>(null);
  const voiceChunksRef = useRef<Blob[]>([]);
  const voiceTimerRef = useRef<number | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    peersRef.current = peers;
  }, [peers]);

  // Initialize local identity, IndexedDB data, capabilities, and shared P2P manager
  useEffect(() => {
    let active = true;
    const manager = getSharedNearbyTransportManager();
    transportRef.current = manager;

    const callEngine = new OfflineCallEngine({
      sendSignal: (peerId, packet) => manager.sendCallSignal(peerId, packet),
      setNativeSpeakerphone: (speaker) => manager.setNativeSpeakerphone(speaker),
      resetNativeSpeakerphone: () => manager.resetNativeSpeakerphone(),
      onSessionChanged: (session) => {
        if (!active) return;
        setCallSession(session);
        if (session === null) {
          listNearbyHistory()
            .then((h) => {
              if (active) setHistory(h);
            })
            .catch(() => {});
        }
      },
      onLocalStreamChanged: (stream) => {
        if (active) setLocalCallStream(stream);
      },
      onRemoteStreamChanged: (stream) => {
        if (active) setRemoteCallStream(stream);
      },
      onError: (msg) => {
        if (active) setBanner({ type: 'error', text: msg });
      },
    });
    callEngineRef.current = callEngine;

    const resolvePeerForCall = (
      fromPeerId: string,
      transport: NearbyTransportMethod
    ): NearbyPeer => {
      const existing = peersRef.current.find((p) => p.peerId === fromPeerId);
      if (existing) return existing;
      const now = Date.now();
      return {
        peerId: fromPeerId,
        deviceName: 'Nearby Device',
        username: 'nearby_peer',
        displayName: 'Nearby Device',
        platform: 'web',
        transport,
        transportStatusLabel: 'Connected locally',
        approxRangeLabel: 'Direct P2P',
        state: 'connected',
        discoveredAt: now,
        lastSeenAt: now,
        blocked: false,
      };
    };

    (async () => {
      const [caps, loadedSettings, storedPeers, storedMsgs, storedGroups, storedHist, pubJwk] =
        await Promise.all([
          detectNearbyCapabilities(),
          loadNearbySettings(myProfile.uid, `${myProfile.fullName}'s Device`),
          listNearbyPeers(),
          listNearbyMessages(),
          listNearbyGroups(),
          listNearbyHistory(),
          ensureIdentityKeyPair(myProfile.uid),
        ]);

      if (!active) return;

      const detectedPlatform: 'android' | 'ios' | 'web' =
        caps.runtime === 'capacitor-android'
          ? 'android'
          : caps.runtime === 'capacitor-ios'
            ? 'ios'
            : /Android/i.test(navigator.userAgent)
              ? 'android'
              : /iPhone|iPad|iPod/i.test(navigator.userAgent)
                ? 'ios'
                : 'web';

      const identity: NearbyPublicIdentity = {
        peerId: myProfile.uid,
        deviceName: loadedSettings.deviceAlias || `${myProfile.fullName}'s Device`,
        username: myProfile.username,
        displayName: myProfile.fullName,
        photoUrl: loadedSettings.shareProfilePhoto ? myProfile.photoUrl : undefined,
        publicKeyJwk: pubJwk,
        platform: detectedPlatform,
      };

      setCapabilities(caps);
      setSettings(loadedSettings);
      setMyIdentity(identity);
      setMessages(storedMsgs);
      setGroups(storedGroups);
      setHistory(storedHist);

      manager.configure({
        identity,
        settings: loadedSettings,
        events: {
          onPeersUpdated: (updated) => {
            if (active) setPeers(updated);
          },
          onIncomingRequest: (req) => {
            if (!active) return;
            setIncomingRequests((prev) => {
              if (prev.some((r) => r.requestId === req.requestId)) return prev;
              return [req, ...prev];
            });
          },
          onMessageReceived: (msg) => {
            if (!active) return;
            setMessages((prev) => {
              if (prev.some((m) => m.id === msg.id)) return prev;
              return [...prev, msg];
            });
          },
          onMessageStatusChanged: (messageId, status, errorReason) => {
            if (!active) return;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === messageId ? { ...m, deliveryStatus: status, errorReason } : m
              )
            );
          },
          onTransferProgress: (prog) => {
            if (!active) return;
            setTransferProgressMap((prev) => ({
              ...prev,
              [prog.transferId]: prog,
            }));
          },
          onInviteUpdated: (inv) => {
            if (active) setActiveInvite(inv);
          },
          onStatusBanner: (b) => {
            if (active) setBanner(b);
          },
          onCapabilitiesUpdated: (c) => {
            if (active) setCapabilities(c);
          },
          onCallSignal: (fromPeerId, packet, transport) => {
            if (!active) return;
            const peer = resolvePeerForCall(fromPeerId, transport);
            void callEngine.handleIncomingSignal(peer, packet, transport);
          },
        },
      });

      manager.seedStoredPeers(storedPeers);
    })();

    const onNativeTransfer = (event: Event) => {
      if (!active) return;
      const d = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!d || typeof d.transferId !== 'string') return;
      const status = (d.status as NearbyTransferProgress['status']) || 'transferring';
      const totalBytes = typeof d.totalBytes === 'number' ? d.totalBytes : 0;
      const bytesTransferred = typeof d.bytesTransferred === 'number' ? d.bytesTransferred : 0;
      const prog: NearbyTransferProgress = {
        transferId: d.transferId,
        messageId: String(d.transferId),
        peerId: 'wifi-direct-peer',
        mediaName: String(d.mediaName || 'Offline file'),
        msgType: 'file',
        direction: d.direction === 'receive' ? 'receive' : 'send',
        bytesTransferred,
        totalBytes,
        percent: typeof d.percent === 'number' ? d.percent : 0,
        speedBytesPerSec:
          typeof d.speedBytesPerSec === 'number' ? d.speedBytesPerSec : undefined,
        etaSeconds: typeof d.etaSeconds === 'number' ? d.etaSeconds : undefined,
        status,
        resumable: status === 'paused' || status === 'failed',
        savedToDevice: Boolean(d.savedPath),
        savedPath: typeof d.savedPath === 'string' ? d.savedPath : undefined,
        sha256Verified: Boolean(d.sha256Verified),
        errorReason: typeof d.errorReason === 'string' ? d.errorReason : undefined,
        transport: 'wifi-direct',
        updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : Date.now(),
      };
      setTransferProgressMap((prev) => ({
        ...prev,
        [prog.transferId]: prog,
      }));
    };
    window.addEventListener('waqas:nearby-native-transfer', onNativeTransfer);

    return () => {
      active = false;
      window.removeEventListener('waqas:nearby-native-transfer', onNativeTransfer);
      if (voiceTimerRef.current !== null) {
        window.clearInterval(voiceTimerRef.current);
      }
      callEngine.dispose();
      callEngineRef.current = null;
      // Keep active offline connections alive across tab switches until the user taps Disconnect.
      manager.detachEvents();
    };
  }, [myProfile.uid]);

  // Keep transport manager synced when settings change
  useEffect(() => {
    if (!transportRef.current || !myIdentity) return;
    const nextIdentity: NearbyPublicIdentity = {
      ...myIdentity,
      deviceName: settings.deviceAlias || myIdentity.deviceName,
      photoUrl: settings.shareProfilePhoto ? myProfile.photoUrl : undefined,
    };
    transportRef.current.configure({
      identity: nextIdentity,
      settings,
      events: {
        onPeersUpdated: setPeers,
        onIncomingRequest: (req) =>
          setIncomingRequests((prev) =>
            prev.some((r) => r.requestId === req.requestId) ? prev : [req, ...prev]
          ),
        onMessageReceived: (msg) =>
          setMessages((prev) =>
            prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]
          ),
        onMessageStatusChanged: (messageId, status, errorReason) =>
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId ? { ...m, deliveryStatus: status, errorReason } : m
            )
          ),
        onTransferProgress: (prog) =>
          setTransferProgressMap((prev) => ({
            ...prev,
            [prog.transferId]: prog,
          })),
        onInviteUpdated: setActiveInvite,
        onStatusBanner: setBanner,
        onCapabilitiesUpdated: setCapabilities,
        onCallSignal: (fromPeerId, packet, transport) => {
          const existing = peersRef.current.find((p) => p.peerId === fromPeerId);
          const now = Date.now();
          const peer: NearbyPeer = existing || {
            peerId: fromPeerId,
            deviceName: 'Nearby Device',
            username: 'nearby_peer',
            displayName: 'Nearby Device',
            platform: 'web',
            transport,
            transportStatusLabel: 'Connected locally',
            approxRangeLabel: 'Direct P2P',
            state: 'connected',
            discoveredAt: now,
            lastSeenAt: now,
            blocked: false,
          };
          void callEngineRef.current?.handleIncomingSignal(peer, packet, transport);
        },
      },
    });
  }, [settings, myProfile.photoUrl]);

  const handleStartOfflineCall = (peer: NearbyPeer, callType: NearbyCallType) => {
    setBanner(null);
    void callEngineRef.current?.startCall(peer, callType);
  };

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, activeConvId]);

  const updateSettings = async (patch: Partial<NearbySettings>) => {
    const next = { ...settings, ...patch, requireApproval: true };
    setSettings(next);
    await saveNearbySettings(myProfile.uid, next);
    if (patch.discoveryEnabled === false && isScanning) {
      await transportRef.current?.stopScanning();
      setIsScanning(false);
    }
  };

  const refreshHistory = async () => {
    setHistory(await listNearbyHistory());
  };

  const handleStartScan = async () => {
    setBanner(null);
    setIsScanning(true);
    await transportRef.current?.startScanning();
    setIsScanning(transportRef.current?.getScanningState() ?? false);
  };

  const handleStopScan = async () => {
    await transportRef.current?.stopScanning();
    setIsScanning(false);
  };

  const handleRefreshDevices = async () => {
    setBanner(null);
    const caps = await detectNearbyCapabilities();
    setCapabilities(caps);
    const stored = await listNearbyPeers();
    transportRef.current?.seedStoredPeers(stored);
    if (settings.discoveryEnabled && isScanning) {
      await transportRef.current?.stopScanning();
      await transportRef.current?.startScanning();
    }
    await refreshHistory();
  };

  const handleBleScan = async () => {
    setBanner(null);
    const peer = await transportRef.current?.scanWebBluetoothDevice();
    if (peer) {
      setActiveConvId(`dm:${peer.peerId}`);
      setSubTab('conversations');
      await refreshHistory();
    }
  };

  const handleRequestPermissions = async () => {
    if (!transportRef.current || requestingPerms) return;
    setRequestingPerms(true);
    setPermFeedback(null);
    setBanner(null);
    try {
      const caps = await transportRef.current.requestPlatformPermissions();
      setCapabilities(caps);
      const anyDenied =
        caps.permissions.bluetooth === 'denied' ||
        caps.permissions.nearbyWifi === 'denied' ||
        caps.permissions.camera === 'denied';
      if (anyDenied) {
        setPermFeedback({
          type: 'error',
          text: caps.canOpenSettings
            ? 'One or more permissions were denied. Tap "Open App Settings" below to enable them.'
            : 'Camera or wireless permission was denied. Tap "Open App Settings" below for instructions.',
        });
      } else if (caps.runtime === 'capacitor-android' || caps.runtime === 'capacitor-ios') {
        setPermFeedback({
          type: 'info',
          text: 'Permissions checked and updated from Android system settings.',
        });
      } else if (caps.permissions.camera === 'granted') {
        setPermFeedback({
          type: 'info',
          text: 'Camera is granted for QR scanning. Native Bluetooth / Wi-Fi Direct permissions apply inside the Android APK.',
        });
      } else {
        setPermFeedback({
          type: 'warn',
          text: 'Web browsers only allow Camera/Web Bluetooth prompts here. Install the Android APK for native Nearby Devices & Wi-Fi Direct permissions.',
        });
      }
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Could not open the permissions prompt.';
      setPermFeedback({ type: 'error', text: msg });
      setBanner({ type: 'error', text: msg });
    } finally {
      setRequestingPerms(false);
    }
  };

  const handleOpenAppSettings = async () => {
    if (!transportRef.current) return;
    const opened = await transportRef.current.openAppSettings();
    if (!opened) {
      setPermFeedback({
        type: 'warn',
        text: 'Open your browser lock/tune icon → Permissions → allow Camera, Nearby devices, and Location, or open Android Settings → Apps → Permissions.',
      });
    }
  };

  const openPairingModal = (mode: 'invite' | 'join') => {
    setQrModalMode(mode);
    setShowQrModal(true);
  };

  const handleConnectPeer = async (peer: NearbyPeer) => {
    setBanner(null);
    if (peer.transport === 'webrtc-local-p2p') {
      openPairingModal('invite');
      return;
    }
    if (peer.transport === 'web-bluetooth') {
      await handleBleScan();
      return;
    }
    await transportRef.current?.sendConnectionRequestToPeer(peer.peerId);
    await refreshHistory();
  };

  const handleRespondRequest = async (req: NearbyConnectionRequest, accept: boolean) => {
    setIncomingRequests((prev) => prev.filter((r) => r.requestId !== req.requestId));
    await transportRef.current?.respondToIncomingRequest(req, accept);
    if (accept) {
      setActiveConvId(`dm:${req.peer.peerId}`);
      setSubTab('conversations');
    }
    await refreshHistory();
  };

  const handleBlockPeer = async (peer: NearbyPeer) => {
    if (peer.state === 'connected') {
      await transportRef.current?.disconnectPeer(peer.peerId);
    }
    const blockedList = Array.from(new Set([...settings.blockedPeerIds, peer.peerId]));
    await updateSettings({ blockedPeerIds: blockedList });
    const updated: NearbyPeer = {
      ...peer,
      blocked: true,
      state: 'blocked',
      transportStatusLabel: 'Blocked',
    };
    await saveNearbyPeer(updated);
    setPeers((prev) => prev.map((p) => (p.peerId === peer.peerId ? updated : p)));
    await appendNearbyHistory({
      id: `hist_${Date.now()}_${peer.peerId}`,
      peerId: peer.peerId,
      deviceName: peer.deviceName,
      username: peer.username,
      transport: peer.transport,
      event: 'blocked',
      note: 'Blocked unwanted nearby requests',
      timestamp: Date.now(),
    });
    await refreshHistory();
  };

  const handleUnblockPeer = async (peerId: string) => {
    const blockedList = settings.blockedPeerIds.filter((id) => id !== peerId);
    await updateSettings({ blockedPeerIds: blockedList });
    const target = peers.find((p) => p.peerId === peerId);
    if (target) {
      const restored: NearbyPeer = {
        ...target,
        blocked: false,
        state: 'disconnected',
        transportStatusLabel: 'Disconnected',
      };
      await saveNearbyPeer(restored);
      setPeers((prev) => prev.map((p) => (p.peerId === peerId ? restored : p)));
    }
  };

  const visiblePeers = useMemo(
    () => peers.filter((p) => !p.blocked),
    [peers]
  );

  const connectedPeers = useMemo(
    () => visiblePeers.filter((p) => p.state === 'connected'),
    [visiblePeers]
  );

  const conversationList = useMemo(() => {
    const dms = visiblePeers
      .filter((p) => p.state === 'connected' || messages.some((m) => m.conversationId === `dm:${p.peerId}`))
      .map((peer) => {
        const convId = `dm:${peer.peerId}`;
        const convMsgs = messages.filter((m) => m.conversationId === convId);
        const last = convMsgs[convMsgs.length - 1];
        return {
          convId,
          kind: 'dm' as const,
          title: peer.displayName,
          subtitle: `${peer.transportStatusLabel} · ${peer.approxRangeLabel}`,
          photoUrl: peer.photoUrl,
          peer,
          lastText: last
            ? last.type === 'text'
              ? last.text
              : `[${last.type.toUpperCase()}] ${last.mediaName || ''}`
            : 'Encrypted offline P2P ready',
          lastAt: last?.timestamp || peer.lastConnectedAt || peer.lastSeenAt,
        };
      });

    const grpItems = groups.map((g) => {
      const convId = `group:${g.groupId}`;
      const convMsgs = messages.filter((m) => m.conversationId === convId);
      const last = convMsgs[convMsgs.length - 1];
      return {
        convId,
        kind: 'group' as const,
        title: g.name,
        subtitle: `${g.memberPeerIds.length} nearby devices`,
        photoUrl: undefined,
        group: g,
        lastText: last
          ? `${last.senderName}: ${last.type === 'text' ? last.text : `[${last.type}]`}`
          : g.lastMessagePreview,
        lastAt: last?.timestamp || g.lastMessageAt,
      };
    });

    return [...dms, ...grpItems].sort((a, b) => b.lastAt - a.lastAt);
  }, [visiblePeers, groups, messages]);

  const activeConversation = useMemo(
    () => conversationList.find((c) => c.convId === activeConvId) || null,
    [conversationList, activeConvId]
  );

  const activeMessages = useMemo(
    () =>
      activeConvId
        ? messages.filter((m) => m.conversationId === activeConvId)
        : [],
    [messages, activeConvId]
  );

  const getActiveTargetPeers = (): {
    targetPeerIds: string[];
    groupName?: string;
    groupMemberIds?: string[];
  } => {
    if (!activeConversation) return { targetPeerIds: [] };
    if (activeConversation.kind === 'dm') {
      return { targetPeerIds: [activeConversation.peer.peerId] };
    }
    return {
      targetPeerIds: activeConversation.group.memberPeerIds,
      groupName: activeConversation.group.name,
      groupMemberIds: activeConversation.group.memberPeerIds,
    };
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draftText.trim();
    if (!text || !activeConvId || !transportRef.current || sending) return;
    const { targetPeerIds, groupName, groupMemberIds } = getActiveTargetPeers();
    const activeConnectedCount = targetPeerIds.filter((id) =>
      connectedPeers.some((p) => p.peerId === id)
    ).length;

    if (activeConnectedCount === 0) {
      setBanner({
        type: 'error',
        text: 'Peer is currently disconnected. Reconnect first to send offline messages.',
      });
      return;
    }

    setSending(true);
    setDraftText('');
    setShowEmojiPicker(false);
    try {
      const msg = await transportRef.current.sendTextMessage({
        targetPeerIds,
        conversationId: activeConvId,
        text,
        groupName,
        groupMemberIds,
      });
      setMessages((prev) =>
        prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]
      );
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to send offline message.',
      });
    } finally {
      setSending(false);
    }
  };

  const handlePickMediaOrFile = async (
    e: React.ChangeEvent<HTMLInputElement>,
    kind: 'media' | 'audio' | 'file'
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !activeConvId || !transportRef.current) return;

    if (file.size > MAX_NEARBY_FILE_BYTES) {
      setBanner({
        type: 'error',
        text: `File exceeds ${formatBytes(MAX_NEARBY_FILE_BYTES)} offline P2P transfer limit.`,
      });
      return;
    }

    const { targetPeerIds, groupName, groupMemberIds } = getActiveTargetPeers();
    const firstConnectedPeer = targetPeerIds.find((id) =>
      connectedPeers.some((p) => p.peerId === id)
    );
    if (!firstConnectedPeer) {
      setBanner({
        type: 'error',
        text: 'Connect to the nearby peer before sharing photos, videos, audio, or files.',
      });
      return;
    }

    setSending(true);
    try {
      const mime = file.type || 'application/octet-stream';
      const resolvedType: Exclude<NearbyMessage['type'], 'text'> =
        mime.startsWith('image/')
          ? 'image'
          : mime.startsWith('video/')
            ? 'video'
            : mime.startsWith('audio/') || kind === 'audio'
              ? 'audio'
              : kind === 'media'
                ? 'image'
                : 'file';

      // Never load files > 4 MB into RAM as base64 DataURL! Stream in 256 KB encrypted chunks.
      if (file.size > INLINE_DATAURL_THRESHOLD_BYTES || targetPeerIds.length === 1 && file.size > 1024 * 1024) {
        const connectedTargets = targetPeerIds.filter((id) =>
          connectedPeers.some((p) => p.peerId === id)
        );
        for (const peerId of connectedTargets) {
          const msg = await transportRef.current.sendLargeFile({
            targetPeerId: peerId,
            conversationId: activeConvId,
            msgType: resolvedType,
            file,
            groupName,
            groupMemberIds,
          });
          setMessages((prev) =>
            prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]
          );
        }
        setBanner({
          type: 'info',
          text: `Streaming ${file.name} (${formatBytes(file.size)}) in 256 KB encrypted offline chunks.`,
        });
        return;
      }

      const dataUrl = await fileToDataUrl(file);
      const msg = await transportRef.current.sendMediaMessage({
        targetPeerIds,
        conversationId: activeConvId,
        msgType: resolvedType,
        mediaName: file.name,
        mediaMime: mime,
        mediaSize: file.size,
        mediaDataUrl: dataUrl,
        caption: '',
        groupName,
        groupMemberIds,
      });
      setMessages((prev) =>
        prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]
      );
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Offline file transfer failed.',
      });
    } finally {
      setSending(false);
    }
  };

  const handleRetryFailedMessage = async (msg: NearbyMessage) => {
    if (!transportRef.current || retryingId) return;
    const { targetPeerIds } = getActiveTargetPeers();
    const activeConnected = targetPeerIds.filter((id) =>
      connectedPeers.some((p) => p.peerId === id)
    );
    if (activeConnected.length === 0) {
      setBanner({
        type: 'error',
        text: 'Device is disconnected. Connect again before retrying.',
      });
      return;
    }
    setRetryingId(msg.id);
    try {
      const updated = await transportRef.current.retryFailedMessage(
        msg.id,
        targetPeerIds
      );
      if (updated) {
        setMessages((prev) =>
          prev.map((m) => (m.id === updated.id ? updated : m))
        );
      }
    } finally {
      setRetryingId(null);
    }
  };

  const toggleVoiceRecording = async () => {
    if (isRecordingVoice) {
      voiceRecorderRef.current?.stop();
      if (voiceTimerRef.current !== null) {
        window.clearInterval(voiceTimerRef.current);
        voiceTimerRef.current = null;
      }
      setIsRecordingVoice(false);
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setBanner({
        type: 'error',
        text: 'Voice recording is not supported in this browser environment.',
      });
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      voiceChunksRef.current = [];
      let duration = 0;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) voiceChunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((tr) => tr.stop());
        const blob = new Blob(voiceChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        if (!activeConvId || !transportRef.current || blob.size === 0) return;

        const { targetPeerIds, groupName, groupMemberIds } = getActiveTargetPeers();
        setSending(true);
        try {
          const dataUrl = await fileToDataUrl(blob);
          const msg = await transportRef.current.sendMediaMessage({
            targetPeerIds,
            conversationId: activeConvId,
            msgType: 'voice',
            mediaName: `voice_${Date.now()}.webm`,
            mediaMime: blob.type || 'audio/webm',
            mediaSize: blob.size,
            mediaDataUrl: dataUrl,
            audioDuration: Math.max(1, duration),
            caption: '',
            groupName,
            groupMemberIds,
          });
          setMessages((prev) =>
            prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]
          );
        } catch (err) {
          setBanner({
            type: 'error',
            text: err instanceof Error ? err.message : 'Could not send voice note.',
          });
        } finally {
          setSending(false);
        }
      };

      voiceRecorderRef.current = recorder;
      setVoiceSeconds(0);
      setIsRecordingVoice(true);
      recorder.start();
      voiceTimerRef.current = window.setInterval(() => {
        duration += 1;
        setVoiceSeconds((prev) => prev + 1);
      }, 1000);
    } catch {
      setBanner({
        type: 'error',
        text: 'Microphone permission was denied. Enable microphone access in settings to send voice notes.',
      });
      setIsRecordingVoice(false);
    }
  };

  const handleCreateNearbyGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newGroupName.trim();
    if (!title || selectedGroupMemberIds.length === 0) return;
    const grp: NearbyGroup = {
      groupId: `ngrp_${Date.now()}`,
      name: title,
      memberPeerIds: selectedGroupMemberIds,
      createdBy: myProfile.uid,
      createdAt: Date.now(),
      lastMessageAt: Date.now(),
      lastMessagePreview: `Offline nearby group (${selectedGroupMemberIds.length} peers)`,
    };
    await saveNearbyGroup(grp);
    setGroups((prev) => [grp, ...prev]);
    setShowNewGroupModal(false);
    setNewGroupName('');
    setSelectedGroupMemberIds([]);
    setActiveConvId(`group:${grp.groupId}`);
    setSubTab('conversations');
  };

  const offlineMediaItems = useMemo(
    () =>
      messages
        .filter((m) => m.type !== 'text' && Boolean(m.mediaDataUrl))
        .sort((a, b) => b.timestamp - a.timestamp),
    [messages]
  );

  const transferHistoryList = useMemo(
    () =>
      Object.values(transferProgressMap).sort((a, b) => b.updatedAt - a.updatedAt),
    [transferProgressMap]
  );

  const activeTransfers = useMemo(
    () =>
      transferHistoryList.filter(
        (tr) => tr.status === 'transferring' || tr.status === 'paused' || (tr.status === 'failed' && tr.resumable)
      ),
    [transferHistoryList]
  );

  const handleTransferControl = async (
    tr: NearbyTransferProgress,
    action: 'pause' | 'resume' | 'cancel' | 'retry'
  ) => {
    const nativeWd = (
      window as unknown as {
        WaqasWifiDirectBridge?: {
          pauseTransfer?: (id: string) => boolean;
          resumeTransfer?: (id: string) => boolean;
          cancelTransfer?: (id: string) => boolean;
          retryTransfer?: (id: string) => boolean;
        };
      }
    ).WaqasWifiDirectBridge;

    if (tr.transport === 'wifi-direct' && nativeWd) {
      if (action === 'pause') nativeWd.pauseTransfer?.(tr.transferId);
      if (action === 'resume') nativeWd.resumeTransfer?.(tr.transferId);
      if (action === 'cancel') nativeWd.cancelTransfer?.(tr.transferId);
      if (action === 'retry') nativeWd.retryTransfer?.(tr.transferId);
      return;
    }

    const mgr = transportRef.current;
    if (!mgr) return;
    if (action === 'pause') await mgr.pauseStreamTransfer(tr.transferId);
    if (action === 'resume') await mgr.resumeStreamTransfer(tr.transferId);
    if (action === 'cancel') await mgr.cancelStreamTransfer(tr.transferId);
    if (action === 'retry') await mgr.retryStreamTransfer(tr.transferId);
  };

  const subTabs: Array<{ id: NearbySubTab; label: string; icon: React.ReactNode }> = [
    { id: 'scan', label: t(language, 'nearbyScanTab'), icon: <Radio className="w-4 h-4" /> },
    { id: 'connected', label: t(language, 'nearbyConnectedTab'), icon: <Wifi className="w-4 h-4" /> },
    { id: 'conversations', label: t(language, 'nearbyConversationsTab'), icon: <MessageSquare className="w-4 h-4" /> },
    { id: 'gallery', label: t(language, 'nearbyGalleryTab'), icon: <FolderOpen className="w-4 h-4" /> },
    { id: 'history', label: t(language, 'nearbyHistoryTab'), icon: <History className="w-4 h-4" /> },
    { id: 'settings', label: t(language, 'nearbySettingsTab'), icon: <Settings className="w-4 h-4" /> },
  ];

  return (
    <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-white dark:bg-[#0B141A]">
      {/* WAQAS NEARBY CHAT Header */}
      <header className="px-4 md:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-emerald-50/40 dark:bg-[#111B21] shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="font-display font-bold text-lg md:text-xl text-slate-900 dark:text-white">
              {t(language, 'nearbyBrand')}
            </h1>
            <p className="text-xs text-emerald-700 dark:text-emerald-400">
              {t(language, 'nearbyTagline')}
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => openPairingModal('invite')}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <QrCode className="w-4 h-4" />
              <span>{t(language, 'pairOfflineQr')}</span>
            </button>
            <button
              type="button"
              onClick={() => openPairingModal('join')}
              className="min-h-[44px] px-4 py-2 rounded-xl border border-emerald-600 text-emerald-700 dark:text-emerald-300 bg-white dark:bg-slate-900 hover:bg-emerald-50 dark:hover:bg-slate-800 text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Wifi className="w-4 h-4" />
              <span>{t(language, 'joinOfflineQr')}</span>
            </button>
          </div>
        </div>

        {/* Sub-navigation tabs */}
        <div className="mt-3 flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {subTabs.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setSubTab(item.id)}
              className={`min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
                subTab === item.id
                  ? 'bg-emerald-600 text-white'
                  : 'bg-white dark:bg-[#0B141A] border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-emerald-50 dark:hover:bg-slate-800'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.id === 'connected' && connectedPeers.length > 0 && (
                <span className="tabular-nums opacity-90">({connectedPeers.length})</span>
              )}
              {item.id === 'scan' && incomingRequests.length > 0 && (
                <span className="tabular-nums text-amber-200">({incomingRequests.length})</span>
              )}
            </button>
          ))}
        </div>
      </header>

      {/* Alert Banner */}
      {banner && (
        <div
          className={`mx-4 md:mx-6 mt-3 px-4 py-3 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            banner.type === 'error'
              ? 'border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300'
              : banner.type === 'warn'
                ? 'border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300'
                : 'border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300'
          }`}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="min-w-[32px] min-h-[32px] flex items-center justify-center rounded-lg hover:bg-black/5"
            aria-label="Dismiss"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 overflow-y-auto p-4 md:p-6">
        {/* TAB 1: SCAN NEARBY & NEARBY DEVICES */}
        {subTab === 'scan' && (
          <div className="max-w-5xl mx-auto grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Radar Scanner & Hardware Capabilities Column */}
            <section className="lg:col-span-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-5 space-y-5 h-fit">
              <div className="text-center space-y-2">
                <div className="relative w-44 h-44 mx-auto flex items-center justify-center">
                  {/* Concentric Radar Rings */}
                  <div
                    className={`absolute inset-0 rounded-full border border-emerald-200 dark:border-emerald-900/70 ${
                      isScanning ? 'animate-ping motion-reduce:animate-none opacity-40' : 'opacity-60'
                    }`}
                  />
                  <div className="absolute inset-5 rounded-full border border-emerald-300/70 dark:border-emerald-800/70" />
                  <div className="absolute inset-10 rounded-full border border-emerald-400/70 dark:border-emerald-700/70 bg-emerald-50/40 dark:bg-emerald-950/20" />
                  {isScanning && (
                    <div
                      className="absolute inset-2 rounded-full animate-spin motion-reduce:animate-none"
                      style={{
                        background:
                          'conic-gradient(from 0deg, rgba(16,185,129,0.28) 0deg, rgba(16,185,129,0) 75deg)',
                      }}
                    />
                  )}
                  <div className="relative z-10 w-16 h-16 rounded-full bg-emerald-600 text-white flex items-center justify-center shadow-lg shadow-emerald-600/20">
                    <Radio className="w-7 h-7" />
                  </div>
                </div>

                <h2 className="font-display text-base font-bold">
                  {isScanning ? 'Scanning Nearby Devices...' : 'Nearby Radar Idle'}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {capabilities?.platformLabel || 'Detecting local wireless radios...'}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {!isScanning ? (
                  <button
                    type="button"
                    onClick={handleStartScan}
                    className="min-h-[44px] py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap"
                  >
                    <Radio className="w-4 h-4" />
                    <span>{t(language, 'startScanning')}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleStopScan}
                    className="min-h-[44px] py-2.5 px-4 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap"
                  >
                    <Square className="w-3.5 h-3.5" />
                    <span>{t(language, 'stopScanning')}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleRefreshDevices}
                  className="min-h-[44px] py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-slate-800 text-xs font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap"
                >
                  <RefreshCw className="w-4 h-4" />
                  <span>{t(language, 'refreshNearby')}</span>
                </button>
              </div>

              <div className="space-y-2 pt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={handleBleScan}
                  disabled={!capabilities?.supportsWebBluetooth}
                  className="w-full min-h-[44px] py-2.5 px-4 rounded-xl border border-emerald-600 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 disabled:opacity-45 text-xs font-semibold flex items-center justify-center gap-2"
                >
                  <Bluetooth className="w-4 h-4" />
                  <span>
                    {capabilities?.supportsWebBluetooth
                      ? t(language, 'scanBleDevice')
                      : 'Web Bluetooth Unsupported on This Browser'}
                  </span>
                </button>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => openPairingModal('invite')}
                    className="min-h-[44px] py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
                  >
                    <QrCode className="w-4 h-4" />
                    <span>{t(language, 'pairOfflineQr')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openPairingModal('join')}
                    className="min-h-[44px] py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-emerald-50/70 dark:hover:bg-slate-800 text-xs font-semibold flex items-center justify-center gap-1.5"
                  >
                    <Wifi className="w-4 h-4 text-emerald-600" />
                    <span>{t(language, 'joinOfflineQr')}</span>
                  </button>
                </div>

                {capabilities && (() => {
                  const p = capabilities.permissions;
                  const needsPermission =
                    p.bluetooth === 'prompt' ||
                    p.bluetooth === 'denied' ||
                    p.nearbyWifi === 'prompt' ||
                    p.nearbyWifi === 'denied' ||
                    p.camera === 'prompt' ||
                    p.camera === 'denied';
                  const anyDenied =
                    p.bluetooth === 'denied' ||
                    p.nearbyWifi === 'denied' ||
                    p.camera === 'denied';

                  const badgeClass = (state: string) =>
                    state === 'granted'
                      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                      : state === 'denied'
                        ? 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300'
                        : state === 'prompt'
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                          : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400';

                  const badgeLabel = (state: string, key?: 'bluetooth' | 'nearbyWifi' | 'camera') =>
                    state === 'granted'
                      ? 'Granted'
                      : state === 'denied'
                        ? 'Denied'
                        : state === 'prompt'
                          ? 'Needed'
                          : key === 'bluetooth' && capabilities.runtime !== 'capacitor-android'
                            ? capabilities.embeddedPreview
                              ? 'Preview Blocked'
                              : 'APK Required'
                            : 'Unsupported';

                  const showBrowserBtNote =
                    p.bluetooth === 'unsupported' && capabilities.runtime !== 'capacitor-android';

                  return (
                    <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B141A]/70 p-3 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                          <Shield className="w-3.5 h-3.5 text-emerald-600" />
                          Wireless & Camera Permissions
                        </span>
                      </div>
                      <div className="grid grid-cols-1 gap-1.5 text-[11px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
                            <Bluetooth className="w-3.5 h-3.5" />
                            Nearby Devices / Bluetooth
                          </span>
                          <span className={`px-2 py-0.5 rounded-full font-semibold ${badgeClass(p.bluetooth)}`}>
                            {badgeLabel(p.bluetooth, 'bluetooth')}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
                            <Wifi className="w-3.5 h-3.5" />
                            Nearby Wi-Fi / Wi-Fi Direct
                          </span>
                          <span className={`px-2 py-0.5 rounded-full font-semibold ${badgeClass(p.nearbyWifi)}`}>
                            {badgeLabel(p.nearbyWifi, 'nearbyWifi')}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
                            <Camera className="w-3.5 h-3.5" />
                            Camera (QR Scanning)
                          </span>
                          <span className={`px-2 py-0.5 rounded-full font-semibold ${badgeClass(p.camera)}`}>
                            {badgeLabel(p.camera, 'camera')}
                          </span>
                        </div>
                      </div>

                      {showBrowserBtNote && (
                        <div className="rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50/80 dark:bg-blue-950/30 p-2.5 text-[11px] text-blue-900 dark:text-blue-200 leading-relaxed space-y-1">
                          <p className="font-semibold">
                            {capabilities.embeddedPreview
                              ? 'Opened inside Browser Preview (Not Android APK)'
                              : 'Opened in Web Browser (Not Android APK)'}
                          </p>
                          <p>
                            Native Android Bluetooth LE & Wi-Fi Direct are already implemented in{' '}
                            <span className="font-mono font-semibold">android-companion/</span>, but browsers block them outside the installed APK. Here in the preview, use{' '}
                            <span className="font-semibold">Invite Nearby Device</span> or{' '}
                            <span className="font-semibold">Scan / Enter Code</span> (2-minute QR) on the same Wi-Fi or Hotspot.
                          </p>
                        </div>
                      )}

                      {needsPermission && (
                        <button
                          type="button"
                          onClick={handleRequestPermissions}
                          disabled={requestingPerms}
                          className="w-full min-h-[42px] py-2 px-3 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-60 text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
                        >
                          {requestingPerms ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>Requesting Permissions…</span>
                            </>
                          ) : (
                            <span>Grant Wireless / Nearby Permissions</span>
                          )}
                        </button>
                      )}

                      {anyDenied && (
                        <button
                          type="button"
                          onClick={handleOpenAppSettings}
                          className="w-full min-h-[40px] py-2 px-3 rounded-xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/30 hover:bg-red-100 dark:hover:bg-red-950/50 text-red-700 dark:text-red-300 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>Open App Settings</span>
                        </button>
                      )}

                      {permFeedback && (
                        <p
                          className={`text-[11px] rounded-lg px-2.5 py-2 border ${
                            permFeedback.type === 'error'
                              ? 'bg-red-50 border-red-200 text-red-700 dark:bg-red-950/30 dark:border-red-900 dark:text-red-300'
                              : permFeedback.type === 'warn'
                                ? 'bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/30 dark:border-amber-900 dark:text-amber-300'
                                : 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/30 dark:border-emerald-900 dark:text-emerald-300'
                          }`}
                        >
                          {permFeedback.text}
                        </p>
                      )}
                    </div>
                  );
                })()}
              </div>

              {/* Honest Platform Capability Breakdown */}
              <div className="p-3.5 rounded-xl bg-emerald-50/40 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800 space-y-1.5 text-[11px] text-slate-600 dark:text-slate-400">
                <p className="font-semibold text-slate-800 dark:text-slate-200">
                  Real Transport & Range Status
                </p>
                <p>
                  Android Native Bluetooth LE (GATT):{' '}
                  {capabilities?.supportsNativeBleGatt
                    ? capabilities.bluetoothEnabled === false
                      ? 'Hardware Ready — Turn ON Bluetooth'
                      : capabilities.permissions.bluetooth === 'granted'
                        ? 'Active (Real Hardware Ready)'
                        : 'Hardware Ready — Grant Permission'
                    : capabilities?.runtime === 'capacitor-android'
                      ? 'BLE Hardware Unavailable on Device'
                      : 'Requires Android APK'}
                </p>
                <p>
                  Android Native Wi-Fi Direct:{' '}
                  {capabilities?.supportsNativeWifiDirect
                    ? capabilities.wifiEnabled === false
                      ? 'Hardware Ready — Turn ON Wi-Fi'
                      : capabilities.permissions.nearbyWifi === 'granted'
                        ? 'Active (Foreground Keep-Alive Ready)'
                        : 'Hardware Ready — Grant Permission'
                    : capabilities?.supportsNativeNearbyConnections
                      ? 'Active (Nearby Connections)'
                      : capabilities?.runtime === 'capacitor-android'
                        ? 'Wi-Fi Direct Unavailable on Device'
                        : 'Requires Android APK'}
                </p>
                <p>
                  iPhone Multipeer / CoreBluetooth:{' '}
                  {capabilities?.supportsNativeMultipeer ? 'Active' : 'Requires iOS Build'}
                </p>
                <p>
                  Offline Local Wi-Fi / Hotspot P2P (2-min QR):{' '}
                  {capabilities?.supportsOfflineWebRtc ? 'Available (Zero Internet Needed)' : 'Unavailable'}
                </p>
                <p className="text-slate-500">
                  Wireless range is physically limited (~10m Bluetooth, ~30–60m Wi-Fi P2P). No GPS tracking or Firebase relay is used.
                </p>
              </div>
            </section>

            {/* Incoming Requests + Real Discovered Devices Column */}
            <section className="lg:col-span-7 space-y-4">
              {incomingRequests.length > 0 && (
                <div className="rounded-2xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-950/20 p-4 space-y-3">
                  <h3 className="text-sm font-bold text-emerald-900 dark:text-emerald-200">
                    Incoming Connection Requests ({incomingRequests.length})
                  </h3>
                  <div className="space-y-2.5">
                    {incomingRequests.map((req) => (
                      <div
                        key={req.requestId}
                        className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex flex-wrap items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <p className="text-sm font-bold truncate">{req.peer.displayName}</p>
                          <p className="text-xs text-slate-500 truncate">
                            @{req.peer.username} · {req.peer.deviceName} · {req.peer.transportStatusLabel}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleRespondRequest(req, true)}
                            className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                          >
                            {t(language, 'accept')}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRespondRequest(req, false)}
                            className="min-h-[40px] px-4 py-2 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 text-xs font-semibold"
                          >
                            {t(language, 'decline')}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleBlockPeer(req.peer)}
                            className="min-h-[40px] px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300"
                          >
                            {t(language, 'blockPeer')}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-display text-base font-bold">
                    {t(language, 'nearbyDevicesTitle')} ({visiblePeers.length})
                  </h2>
                  <span className="text-xs text-slate-500 tabular-nums">
                    {connectedPeers.length} connected
                  </span>
                </div>

                {visiblePeers.length === 0 ? (
                  <div className="py-10 px-4 text-center space-y-3 border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">
                    <WifiOff className="w-8 h-8 text-slate-400 mx-auto" />
                    <p className="text-sm font-semibold">{t(language, 'noNearbyDevices')}</p>
                    <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
                      WAQAS NEARBY CHAT only lists genuine discovered hardware peers—never simulated users. Tap <strong>Start Scanning</strong> on native Android/iOS, <strong>Scan BLE Device</strong> in supported Chromium browsers, or <strong>Offline QR / Hotspot Pair</strong> to link two nearby phones without internet.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {visiblePeers.map((peer) => (
                      <div
                        key={peer.peerId}
                        className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-11 h-11 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center overflow-hidden shrink-0">
                            {peer.photoUrl ? (
                              <img
                                src={peer.photoUrl}
                                alt={peer.displayName}
                                referrerPolicy="no-referrer"
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              peer.displayName.slice(0, 1).toUpperCase()
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-bold truncate">
                              {peer.displayName}
                            </p>
                            <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                              @{peer.username} · {peer.deviceName}
                            </p>
                            <p className={`text-[11px] truncate mt-0.5 ${getPeerStateColorClass(peer.state)}`}>
                              {getConnectionStateLabel(peer.state)} · {peer.approxRangeLabel}
                              {typeof peer.signalRssi === 'number' ? ` · ${peer.signalRssi} dBm` : ''}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {peer.state === 'connected' ? (
                            <>
                              <button
                                type="button"
                                onClick={() => handleStartOfflineCall(peer, 'audio')}
                                className={`min-h-[40px] min-w-[40px] rounded-xl border flex items-center justify-center ${
                                  canTransportSupportLiveCalls(peer.transport)
                                    ? 'border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                    : 'border-slate-200 dark:border-slate-700 text-slate-400 opacity-70'
                                }`}
                                title={
                                  canTransportSupportLiveCalls(peer.transport)
                                    ? 'Offline Audio Call'
                                    : 'Requires Wi-Fi Direct / Nearby Connections / Hotspot'
                                }
                                aria-label="Start offline audio call"
                              >
                                <Phone className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleStartOfflineCall(peer, 'video')}
                                className={`min-h-[40px] min-w-[40px] rounded-xl border flex items-center justify-center ${
                                  canTransportSupportLiveCalls(peer.transport)
                                    ? 'border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                    : 'border-slate-200 dark:border-slate-700 text-slate-400 opacity-70'
                                }`}
                                title={
                                  canTransportSupportLiveCalls(peer.transport)
                                    ? 'Offline Video Call'
                                    : 'Requires Wi-Fi Direct / Nearby Connections / Hotspot'
                                }
                                aria-label="Start offline video call"
                              >
                                <Video className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setActiveConvId(`dm:${peer.peerId}`);
                                  setSubTab('conversations');
                                }}
                                className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                              >
                                Open Chat
                              </button>
                            </>
                          ) : isRecoveringPeerState(peer.state) ? (
                            <button
                              type="button"
                              onClick={() => transportRef.current?.disconnectPeer(peer.peerId)}
                              className="min-h-[40px] px-4 py-2 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 text-xs font-semibold"
                            >
                              {t(language, 'disconnect')}
                            </button>
                          ) : peer.state === 'manually-disconnected' || peer.state === 'disconnected' ? (
                            <button
                              type="button"
                              onClick={() => void transportRef.current?.reconnectPeer(peer.peerId)}
                              className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                            >
                              {t(language, 'reconnect')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handleConnectPeer(peer)}
                              className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                            >
                              {peer.state === 'request-sent' ? 'Pending...' : t(language, 'connect')}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleBlockPeer(peer)}
                            className="min-h-[40px] min-w-[40px] rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-500 hover:text-rose-600"
                            title={t(language, 'blockPeer')}
                          >
                            <Slash className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>
        )}

        {/* TAB 2: CONNECTED DEVICES */}
        {subTab === 'connected' && (
          <div className="max-w-4xl mx-auto space-y-4">
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-base font-bold">
                    {t(language, 'nearbyConnectedTab')}
                  </h2>
                  <p className="text-xs text-slate-500">
                    Manage active wireless peer-to-peer links, manual disconnect, and reconnection.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowNewGroupModal(true)}
                  disabled={connectedPeers.length === 0}
                  className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap"
                >
                  <Users className="w-4 h-4" />
                  <span>{t(language, 'newNearbyGroup')}</span>
                </button>
              </div>

              {visiblePeers.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-500">
                  No paired or connected nearby devices yet. Scan or pair via QR from the Scan Nearby tab.
                </div>
              ) : (
                <div className="space-y-3">
                  {visiblePeers.map((peer) => (
                    <div
                      key={peer.peerId}
                      className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-sm font-bold truncate">
                          {peer.displayName} (@{peer.username})
                        </p>
                        <p className="text-xs text-slate-500 truncate">
                          {peer.deviceName} · {peer.platform} · {peer.approxRangeLabel}
                        </p>
                        <p className={`text-xs ${getPeerStateColorClass(peer.state)}`}>
                          {peer.state === 'connected'
                            ? `Connected · ${peer.transportStatusLabel}`
                            : getConnectionStateLabel(peer.state)}
                        </p>
                      </div>

                      <div className="flex items-center gap-2 flex-wrap">
                        {peer.state === 'connected' && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleStartOfflineCall(peer, 'audio')}
                              className={`min-h-[40px] px-3 py-2 rounded-xl border text-xs font-semibold flex items-center gap-1.5 ${
                                canTransportSupportLiveCalls(peer.transport)
                                  ? 'border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                  : 'border-slate-200 dark:border-slate-700 text-slate-400 opacity-75'
                              }`}
                              title={
                                canTransportSupportLiveCalls(peer.transport)
                                  ? 'Offline Audio Call (No Internet)'
                                  : 'Requires Wi-Fi Direct / Nearby Connections / Hotspot'
                              }
                            >
                              <Phone className="w-3.5 h-3.5" />
                              <span>Audio Call</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleStartOfflineCall(peer, 'video')}
                              className={`min-h-[40px] px-3 py-2 rounded-xl border text-xs font-semibold flex items-center gap-1.5 ${
                                canTransportSupportLiveCalls(peer.transport)
                                  ? 'border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                  : 'border-slate-200 dark:border-slate-700 text-slate-400 opacity-75'
                              }`}
                              title={
                                canTransportSupportLiveCalls(peer.transport)
                                  ? 'Offline Video Call (No Internet)'
                                  : 'Requires Wi-Fi Direct / Nearby Connections / Hotspot'
                              }
                            >
                              <Video className="w-3.5 h-3.5" />
                              <span>Video Call</span>
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setActiveConvId(`dm:${peer.peerId}`);
                            setSubTab('conversations');
                          }}
                          className="min-h-[40px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold"
                        >
                          Chat
                        </button>
                        {peer.state === 'connected' || isRecoveringPeerState(peer.state) ? (
                          <button
                            type="button"
                            onClick={() => transportRef.current?.disconnectPeer(peer.peerId)}
                            className="min-h-[40px] px-3.5 py-2 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 text-xs font-semibold"
                          >
                            {t(language, 'disconnect')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              void transportRef.current?.reconnectPeer(peer.peerId).then((res) => {
                                if (res?.needsPairing && peer.transport === 'webrtc-local-p2p') {
                                  openPairingModal('invite');
                                }
                              });
                            }}
                            className="min-h-[40px] px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                          >
                            {t(language, 'reconnect')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: NEARBY CONVERSATIONS */}
        {subTab === 'conversations' && (
          <div className="max-w-6xl mx-auto h-[calc(100vh-240px)] min-h-[440px] rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex overflow-hidden">
            {/* Conversation List */}
            <aside
              className={`${
                activeConvId ? 'hidden md:flex' : 'flex'
              } flex-col w-full md:w-[300px] border-e border-slate-200 dark:border-slate-800 shrink-0`}
            >
              <div className="p-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                <h2 className="text-sm font-bold">{t(language, 'nearbyConversationsTab')}</h2>
                <button
                  type="button"
                  onClick={() => setShowNewGroupModal(true)}
                  disabled={connectedPeers.length === 0}
                  className="min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold disabled:opacity-45 flex items-center gap-1"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>Group</span>
                </button>
              </div>
              <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                {conversationList.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-500">
                    {t(language, 'noNearbyConversations')}
                  </div>
                ) : (
                  conversationList.map((conv) => (
                    <button
                      key={conv.convId}
                      type="button"
                      onClick={() => setActiveConvId(conv.convId)}
                      className={`w-full p-3.5 text-left flex items-center gap-3 transition-colors ${
                        activeConvId === conv.convId
                          ? 'bg-emerald-50 dark:bg-emerald-950/40'
                          : 'hover:bg-slate-50 dark:hover:bg-slate-900'
                      }`}
                    >
                      <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center shrink-0 overflow-hidden">
                        {conv.photoUrl ? (
                          <img
                            src={conv.photoUrl}
                            alt={conv.title}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : conv.kind === 'group' ? (
                          <Users className="w-4 h-4" />
                        ) : (
                          conv.title.slice(0, 1).toUpperCase()
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="text-sm font-semibold truncate">{conv.title}</p>
                          <span className="text-[10px] text-slate-400 tabular-nums shrink-0">
                            {formatMsgTime(conv.lastAt)}
                          </span>
                        </div>
                        <p className="text-xs text-slate-500 truncate">{conv.lastText}</p>
                      </div>
                    </button>
                  ))
                )}
              </div>
            </aside>

            {/* Active Nearby Thread */}
            {activeConversation ? (
              <div className="flex-1 flex flex-col min-w-0 bg-[#F7FBF8] dark:bg-[#0B141A]">
                {/* Thread Header */}
                <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <button
                      type="button"
                      onClick={() => setActiveConvId(null)}
                      className="md:hidden min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center border border-slate-200 dark:border-slate-700 text-xs"
                    >
                      Back
                    </button>
                    <div className="min-w-0">
                      <p className="text-sm font-bold truncate">{activeConversation.title}</p>
                      <p
                        className={`text-[11px] truncate ${
                          activeConversation.kind === 'dm'
                            ? getPeerStateColorClass(activeConversation.peer.state)
                            : 'text-emerald-700 dark:text-emerald-400 font-medium'
                        }`}
                      >
                        {activeConversation.kind === 'dm'
                          ? `${getConnectionStateLabel(activeConversation.peer.state)} · ${activeConversation.peer.approxRangeLabel}`
                          : activeConversation.subtitle}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {activeConversation.kind === 'dm' &&
                      (activeConversation.peer.state === 'connected' ? (
                        <>
                          <button
                            type="button"
                            onClick={() => handleStartOfflineCall(activeConversation.peer, 'audio')}
                            className={`min-h-[36px] min-w-[36px] rounded-xl border flex items-center justify-center ${
                              canTransportSupportLiveCalls(activeConversation.peer.transport)
                                ? 'border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                : 'border-slate-200 dark:border-slate-700 text-slate-400 opacity-70'
                            }`}
                            title={
                              canTransportSupportLiveCalls(activeConversation.peer.transport)
                                ? 'Offline Audio Call'
                                : 'Requires Wi-Fi Direct / Nearby Connections / Hotspot'
                            }
                            aria-label="Start offline audio call"
                          >
                            <Phone className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleStartOfflineCall(activeConversation.peer, 'video')}
                            className={`min-h-[36px] min-w-[36px] rounded-xl border flex items-center justify-center ${
                              canTransportSupportLiveCalls(activeConversation.peer.transport)
                                ? 'border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                : 'border-slate-200 dark:border-slate-700 text-slate-400 opacity-70'
                            }`}
                            title={
                              canTransportSupportLiveCalls(activeConversation.peer.transport)
                                ? 'Offline Video Call'
                                : 'Requires Wi-Fi Direct / Nearby Connections / Hotspot'
                            }
                            aria-label="Start offline video call"
                          >
                            <Video className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              transportRef.current?.disconnectPeer(activeConversation.peer.peerId)
                            }
                            className="min-h-[36px] px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
                          >
                            {t(language, 'disconnect')}
                          </button>
                        </>
                      ) : isRecoveringPeerState(activeConversation.peer.state) ? (
                        <button
                          type="button"
                          onClick={() =>
                            transportRef.current?.disconnectPeer(activeConversation.peer.peerId)
                          }
                          className="min-h-[36px] px-3 py-1.5 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 text-xs font-semibold"
                        >
                          {t(language, 'disconnect')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            const targetPeer = activeConversation.peer;
                            void transportRef.current?.reconnectPeer(targetPeer.peerId).then((res) => {
                              if (res?.needsPairing && targetPeer.transport === 'webrtc-local-p2p') {
                                openPairingModal('invite');
                              }
                            });
                          }}
                          className="min-h-[36px] px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
                        >
                          {t(language, 'reconnect')}
                        </button>
                      ))}
                    <button
                      type="button"
                      onClick={async () => {
                        await deleteNearbyConversationMessages(activeConversation.convId);
                        setMessages((prev) =>
                          prev.filter((m) => m.conversationId !== activeConversation.convId)
                        );
                      }}
                      className="min-h-[36px] min-w-[36px] rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-500 hover:text-rose-600"
                      title="Clear local chat history"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {/* E2EE Banner */}
                <div className="px-4 py-1.5 bg-emerald-50/70 dark:bg-[#111B21]/70 border-b border-slate-200/70 dark:border-slate-800 text-[11px] text-emerald-800 dark:text-emerald-400 flex items-center justify-center gap-1.5">
                  <Lock className="w-3 h-3 shrink-0" />
                  <span>Direct device-to-device offline messaging · Stored locally only · ECDH + AES-GCM encrypted</span>
                </div>

                {/* Live 256 KB Streaming Transfer Progress (up to 1 GB) */}
                {activeTransfers.length > 0 && (
                  <div className="px-3 sm:px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] space-y-2.5">
                    {activeTransfers.map((tr) => (
                      <div key={tr.transferId} className="space-y-1.5 rounded-xl border border-slate-200 dark:border-slate-700/80 p-2.5 bg-slate-50/70 dark:bg-[#0B141A]/70">
                        <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-slate-800 dark:text-slate-100">
                          <span className="truncate">
                            {tr.status === 'paused'
                              ? 'Paused'
                              : tr.status === 'failed'
                                ? 'Failed'
                                : tr.direction === 'send'
                                  ? 'Sending'
                                  : 'Receiving'}{' '}
                            {tr.mediaName}
                          </span>
                          <span className="tabular-nums shrink-0 text-emerald-600 dark:text-emerald-400">
                            {tr.percent}%
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                          <div
                            className={`h-full transition-all ${
                              tr.status === 'failed'
                                ? 'bg-rose-500'
                                : tr.status === 'paused'
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-600'
                            }`}
                            style={{ width: `${tr.percent}%` }}
                          />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
                          <span>
                            {formatBytes(tr.bytesTransferred)} / {formatBytes(tr.totalBytes)}
                            {tr.status === 'transferring' && tr.speedBytesPerSec
                              ? ` · ${formatTransferSpeed(tr.speedBytesPerSec)}`
                              : ''}
                            {tr.status === 'transferring' && tr.etaSeconds
                              ? ` · ETA ${formatEtaSeconds(tr.etaSeconds)}`
                              : ''}
                          </span>
                          <div className="flex items-center gap-1">
                            {tr.status === 'transferring' && (
                              <button
                                type="button"
                                onClick={() => void handleTransferControl(tr, 'pause')}
                                className="px-2 py-0.5 rounded-lg border border-slate-300 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 inline-flex items-center gap-1"
                              >
                                <Pause className="w-3 h-3" />
                                <span>Pause</span>
                              </button>
                            )}
                            {tr.status === 'paused' && (
                              <button
                                type="button"
                                onClick={() => void handleTransferControl(tr, 'resume')}
                                className="px-2 py-0.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white inline-flex items-center gap-1"
                              >
                                <Play className="w-3 h-3" />
                                <span>Resume</span>
                              </button>
                            )}
                            {tr.status === 'failed' && (
                              <button
                                type="button"
                                onClick={() => void handleTransferControl(tr, 'retry')}
                                className="px-2 py-0.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white inline-flex items-center gap-1"
                              >
                                <RotateCcw className="w-3 h-3" />
                                <span>Retry</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleTransferControl(tr, 'cancel')}
                              className="px-2 py-0.5 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 inline-flex items-center gap-1"
                            >
                              <X className="w-3 h-3" />
                              <span>Cancel</span>
                            </button>
                          </div>
                        </div>
                        {tr.errorReason && (
                          <p className="text-[10px] text-rose-600 dark:text-rose-400">{tr.errorReason}</p>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Messages */}
                <div className="flex-1 overflow-y-auto p-4 space-y-3">
                  {activeMessages.length === 0 ? (
                    <div className="py-12 text-center text-xs text-slate-500">
                      Send a text, photo, video, audio, voice note, or document over your offline peer connection.
                    </div>
                  ) : (
                    activeMessages.map((msg) => {
                      const mine = msg.senderId === myProfile.uid;
                      return (
                        <div
                          key={msg.id}
                          className={`flex ${mine ? 'justify-end' : 'justify-start'}`}
                        >
                          <div
                            className={`max-w-[85%] sm:max-w-[72%] rounded-2xl px-3.5 py-2.5 text-sm shadow-xs border ${
                              mine
                                ? 'bg-emerald-600 text-white border-emerald-600'
                                : 'bg-white dark:bg-[#111B21] text-slate-900 dark:text-slate-100 border-slate-200 dark:border-slate-800'
                            }`}
                          >
                            {!mine && activeConversation.kind === 'group' && (
                              <p className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 mb-0.5">
                                {msg.senderName}
                              </p>
                            )}

                            {msg.type === 'image' && msg.mediaDataUrl && (
                              <img
                                src={msg.mediaDataUrl}
                                alt={msg.mediaName || 'Offline image'}
                                className="max-h-60 rounded-xl object-cover mb-1.5"
                              />
                            )}

                            {msg.type === 'video' && msg.mediaDataUrl && (
                              <div className="space-y-1 mb-1.5">
                                <video
                                  controls
                                  playsInline
                                  preload="metadata"
                                  src={msg.mediaDataUrl}
                                  className="max-h-64 w-full rounded-xl bg-black"
                                />
                                <p className="text-[11px] opacity-85 truncate">
                                  {msg.mediaName} {msg.mediaSize ? `· ${formatBytes(msg.mediaSize)}` : ''}
                                </p>
                              </div>
                            )}

                            {(msg.type === 'voice' || msg.type === 'audio') && msg.mediaDataUrl && (
                              <div className="space-y-1 mb-1">
                                <audio
                                  controls
                                  src={msg.mediaDataUrl}
                                  className="max-w-full h-9"
                                />
                                {msg.mediaName && msg.type === 'audio' && (
                                  <p className="text-[11px] opacity-85 truncate">
                                    {msg.mediaName}
                                  </p>
                                )}
                              </div>
                            )}

                            {(msg.type === 'file' || (msg.savedToDevice && !msg.mediaDataUrl)) && (
                              msg.mediaDataUrl ? (
                                <a
                                  href={msg.mediaDataUrl}
                                  download={msg.mediaName || 'nearby-file'}
                                  className={`flex items-center gap-2 p-2 rounded-xl border mb-1 ${
                                    mine
                                      ? 'border-white/25 bg-white/10 text-white'
                                      : 'border-slate-200 dark:border-slate-700 bg-emerald-50/40 dark:bg-[#0B141A]'
                                  }`}
                                >
                                  <FileText className="w-4 h-4 shrink-0" />
                                  <div className="min-w-0 flex-1">
                                    <p className="text-xs font-semibold truncate">
                                      {msg.mediaName || 'Shared File'}
                                    </p>
                                    <p className="text-[10px] opacity-80">
                                      {formatBytes(msg.mediaSize)}
                                      {msg.sha256Verified ? ' · SHA-256 verified' : ''}
                                      {msg.savedPath ? ` · ${msg.savedPath}` : ''}
                                    </p>
                                  </div>
                                  <Download className="w-4 h-4 shrink-0" />
                                </a>
                              ) : (
                                <div
                                  className={`flex items-center gap-2 p-2 rounded-xl border mb-1 ${
                                    mine
                                      ? 'border-white/25 bg-white/10 text-white'
                                      : 'border-slate-200 dark:border-slate-700 bg-emerald-50/40 dark:bg-[#0B141A]'
                                  }`}
                                >
                                  <FileText className="w-4 h-4 shrink-0" />
                                  <div className="min-w-0 flex-1">
                                    <p className="text-xs font-semibold truncate">
                                      {msg.mediaName || 'Offline File'}
                                    </p>
                                    <p className="text-[10px] opacity-80">
                                      {formatBytes(msg.mediaSize)}
                                      {msg.sha256Verified ? ' · SHA-256 verified' : ''}
                                      {msg.savedPath ? ` · Saved: ${msg.savedPath}` : ' · 256 KB offline stream'}
                                    </p>
                                  </div>
                                </div>
                              )
                            )}

                            {msg.text && (
                              <p className="whitespace-pre-wrap break-words">{msg.text}</p>
                            )}

                            <div
                              className={`mt-1 flex items-center justify-end gap-1.5 text-[10px] tabular-nums ${
                                mine ? 'text-emerald-100' : 'text-slate-400'
                              }`}
                            >
                              <span>{formatMsgTime(msg.timestamp)}</span>
                              {mine && (
                                <>
                                  {msg.deliveryStatus === 'delivered' ? (
                                    <CheckCheck className="w-3.5 h-3.5" />
                                  ) : msg.deliveryStatus === 'sent' ? (
                                    <Check className="w-3.5 h-3.5" />
                                  ) : (
                                    <span>· {msg.deliveryStatus}</span>
                                  )}
                                </>
                              )}
                            </div>

                            {mine && msg.deliveryStatus === 'failed' && (
                              <div className="mt-1.5 pt-1.5 border-t border-white/20 flex items-center justify-between gap-2">
                                <span className="text-[11px] text-amber-200 truncate">
                                  {msg.errorReason || 'Send failed'}
                                </span>
                                <button
                                  type="button"
                                  disabled={retryingId === msg.id}
                                  onClick={() => handleRetryFailedMessage(msg)}
                                  className="px-2.5 py-1 rounded-lg bg-white text-emerald-800 text-[11px] font-bold flex items-center gap-1 shrink-0"
                                >
                                  <RotateCcw className="w-3 h-3" />
                                  <span>{retryingId === msg.id ? 'Retrying...' : 'Retry'}</span>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                  <div ref={messagesEndRef} />
                </div>

                {/* Quick Emoji Bar */}
                {showEmojiPicker && (
                  <div className="px-4 py-2 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex items-center gap-1.5 overflow-x-auto">
                    {QUICK_EMOJIS.map((em) => (
                      <button
                        key={em}
                        type="button"
                        onClick={() => setDraftText((prev) => `${prev}${em}`)}
                        className="min-w-[36px] min-h-[36px] rounded-lg hover:bg-emerald-50 dark:hover:bg-slate-800 text-lg"
                      >
                        {em}
                      </button>
                    ))}
                  </div>
                )}

                {/* Composer */}
                <form
                  onSubmit={handleSendText}
                  className="p-2.5 sm:p-3 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex items-center gap-1"
                >
                  <input
                    ref={mediaInputRef}
                    type="file"
                    accept="image/*,video/*"
                    className="hidden"
                    onChange={(e) => handlePickMediaOrFile(e, 'media')}
                  />
                  <input
                    ref={audioInputRef}
                    type="file"
                    accept="audio/*"
                    className="hidden"
                    onChange={(e) => handlePickMediaOrFile(e, 'audio')}
                  />
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="hidden"
                    onChange={(e) => handlePickMediaOrFile(e, 'file')}
                  />

                  <button
                    type="button"
                    onClick={() => setShowEmojiPicker((v) => !v)}
                    className="min-w-[38px] min-h-[40px] rounded-xl flex items-center justify-center text-slate-500 hover:bg-emerald-50 dark:hover:bg-slate-800"
                    title="Emoji"
                  >
                    <Smile className="w-5 h-5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => mediaInputRef.current?.click()}
                    className="min-w-[38px] min-h-[40px] rounded-xl flex items-center justify-center text-slate-500 hover:bg-emerald-50 dark:hover:bg-slate-800"
                    title="Share Photo or Video"
                  >
                    <ImageIcon className="w-5 h-5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => audioInputRef.current?.click()}
                    className="min-w-[38px] min-h-[40px] rounded-xl flex items-center justify-center text-slate-500 hover:bg-emerald-50 dark:hover:bg-slate-800"
                    title="Share Audio File"
                  >
                    <Music className="w-5 h-5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="min-w-[38px] min-h-[40px] rounded-xl flex items-center justify-center text-slate-500 hover:bg-emerald-50 dark:hover:bg-slate-800"
                    title="Share Document or File"
                  >
                    <Paperclip className="w-5 h-5" />
                  </button>
                  <button
                    type="button"
                    onClick={toggleVoiceRecording}
                    className={`min-w-[38px] min-h-[40px] rounded-xl flex items-center justify-center ${
                      isRecordingVoice
                        ? 'bg-rose-600 text-white'
                        : 'text-slate-500 hover:bg-emerald-50 dark:hover:bg-slate-800'
                    }`}
                    title="Record Voice Note"
                  >
                    {isRecordingVoice ? <Square className="w-4 h-4" /> : <Mic className="w-5 h-5" />}
                  </button>

                  {isRecordingVoice ? (
                    <div className="flex-1 px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 text-xs font-semibold tabular-nums">
                      Recording voice note ({voiceSeconds}s)... Tap stop to send
                    </div>
                  ) : (
                    <input
                      type="text"
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                      placeholder={t(language, 'typeMessage')}
                      className="flex-1 min-w-0 px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                  )}

                  <button
                    type="submit"
                    disabled={sending || !draftText.trim() || isRecordingVoice}
                    className="min-w-[44px] min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white flex items-center justify-center"
                    title={t(language, 'send')}
                  >
                    <Send className="w-4 h-4" />
                  </button>
                </form>
              </div>
            ) : (
              <div className="hidden md:flex flex-1 flex-col items-center justify-center p-8 text-center bg-[#F7FBF8] dark:bg-[#0B141A]">
                <MessageSquare className="w-10 h-10 text-emerald-600 mb-3" />
                <p className="text-sm font-bold">{t(language, 'nearbyBrand')}</p>
                <p className="text-xs text-slate-500 max-w-sm mt-1">
                  Select a connected nearby conversation or pair a peer using Invite Nearby Device.
                </p>
              </div>
            )}
          </div>
        )}

        {/* TAB 3B: OFFLINE MEDIA GALLERY & TRANSFER HISTORY */}
        {subTab === 'gallery' && (
          <div className="max-w-5xl mx-auto rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-base font-bold">
                  {t(language, 'nearbyGalleryTab')} &amp; Transfers
                </h2>
                <p className="text-xs text-slate-500">
                  Saved offline photos, videos, audio clips, documents, and recent transfer activity.
                </p>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {(
                  [
                    { id: 'all', label: 'All Media' },
                    { id: 'image', label: 'Photos' },
                    { id: 'video', label: 'Videos' },
                    { id: 'audio', label: 'Audio / Voice' },
                    { id: 'file', label: 'Documents' },
                    { id: 'transfers', label: 'Transfers' },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setGalleryFilter(f.id)}
                    className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold ${
                      galleryFilter === f.id
                        ? 'bg-emerald-600 text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {galleryFilter === 'transfers' ? (
              transferHistoryList.length === 0 ? (
                <p className="py-10 text-center text-xs text-slate-500">
                  No file or media transfers in this session yet.
                </p>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                  {transferHistoryList.map((tr) => (
                    <div
                      key={tr.transferId}
                      className="py-3 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-semibold truncate">{tr.mediaName}</p>
                        <p className="text-xs text-slate-500">
                          {tr.direction === 'send' ? 'Sent' : 'Received'} · {formatBytes(tr.totalBytes)} · {tr.status}
                        </p>
                      </div>
                      <span className="text-xs font-bold tabular-nums text-emerald-600 shrink-0">
                        {tr.percent}%
                      </span>
                    </div>
                  ))}
                </div>
              )
            ) : (
              (() => {
                const filteredMedia = offlineMediaItems.filter((item) => {
                  if (galleryFilter === 'all') return true;
                  if (galleryFilter === 'audio') {
                    return item.type === 'audio' || item.type === 'voice';
                  }
                  return item.type === galleryFilter;
                });

                if (filteredMedia.length === 0) {
                  return (
                    <p className="py-10 text-center text-xs text-slate-500">
                      No offline media saved for this category yet.
                    </p>
                  );
                }

                return (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                    {filteredMedia.map((item) => (
                      <div
                        key={item.id}
                        className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden bg-slate-50 dark:bg-[#0B141A] flex flex-col"
                      >
                        {item.type === 'image' && item.mediaDataUrl && (
                          <img
                            src={item.mediaDataUrl}
                            alt={item.mediaName || 'Offline photo'}
                            className="h-44 w-full object-cover"
                          />
                        )}
                        {item.type === 'video' && item.mediaDataUrl && (
                          <video
                            controls
                            playsInline
                            preload="metadata"
                            src={item.mediaDataUrl}
                            className="h-44 w-full bg-black"
                          />
                        )}
                        {(item.type === 'audio' || item.type === 'voice') && item.mediaDataUrl && (
                          <div className="p-4 flex-1 flex flex-col justify-center gap-2">
                            <div className="flex items-center gap-2 text-emerald-600">
                              <Music className="w-5 h-5" />
                              <span className="text-xs font-bold truncate">
                                {item.mediaName || 'Voice / Audio Clip'}
                              </span>
                            </div>
                            <audio controls src={item.mediaDataUrl} className="w-full h-9" />
                          </div>
                        )}
                        {item.type === 'file' && item.mediaDataUrl && (
                          <div className="p-4 flex-1 flex items-center gap-3">
                            <FileText className="w-7 h-7 text-emerald-600 shrink-0" />
                            <div className="min-w-0">
                              <p className="text-xs font-bold truncate">
                                {item.mediaName || 'Document'}
                              </p>
                              <p className="text-[11px] text-slate-500">
                                {formatBytes(item.mediaSize)}
                              </p>
                            </div>
                          </div>
                        )}
                        <div className="px-3 py-2 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs font-semibold truncate">
                              {item.mediaName || item.type}
                            </p>
                            <p className="text-[10px] text-slate-500">
                              {item.senderName} · {new Date(item.timestamp).toLocaleDateString()}
                            </p>
                          </div>
                          {item.mediaDataUrl && (
                            <a
                              href={item.mediaDataUrl}
                              download={item.mediaName || `waqas-${item.type}`}
                              className="min-w-[34px] min-h-[34px] rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-600 dark:text-slate-300"
                              title="Save copy"
                            >
                              <Download className="w-4 h-4" />
                            </a>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                );
              })()
            )}
          </div>
        )}

        {/* TAB 4: CONNECTION HISTORY */}
        {subTab === 'history' && (
          <div className="max-w-4xl mx-auto rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="font-display text-base font-bold">
                  {t(language, 'nearbyHistoryTab')}
                </h2>
                <p className="text-xs text-slate-500">
                  Local device log of real peer requests, connections, disconnections, and blocks.
                </p>
              </div>
              {history.length > 0 && (
                <button
                  type="button"
                  onClick={async () => {
                    await clearNearbyHistory();
                    setHistory([]);
                  }}
                  className="min-h-[40px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold"
                >
                  Clear History
                </button>
              )}
            </div>

            {history.length === 0 ? (
              <p className="py-10 text-center text-xs text-slate-500">
                No nearby connection events recorded yet.
              </p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {history.map((item) => (
                  <div
                    key={item.id}
                    className="py-3 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold truncate">
                        {item.deviceName} (@{item.username})
                      </p>
                      <p className="text-xs text-slate-500 truncate">
                        {item.event === 'call-audio'
                          ? 'Offline Audio Call'
                          : item.event === 'call-video'
                            ? 'Offline Video Call'
                            : item.event === 'call-missed'
                              ? 'Missed Offline Call'
                              : item.event === 'call-rejected'
                                ? 'Declined Offline Call'
                                : item.event}{' '}
                        · {item.note}
                      </p>
                    </div>
                    <span className="text-xs text-slate-400 tabular-nums shrink-0">
                      {new Date(item.timestamp).toLocaleString()}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 5: NEARBY SETTINGS & PRIVACY */}
        {subTab === 'settings' && (
          <div className="max-w-3xl mx-auto space-y-4">
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-5 space-y-4">
              <h2 className="font-display text-base font-bold">
                {t(language, 'nearbySettingsTab')}
              </h2>

              <div>
                <label className="block text-xs font-semibold mb-1.5">
                  Broadcast Device Name
                </label>
                <input
                  type="text"
                  maxLength={40}
                  value={settings.deviceAlias}
                  onChange={(e) => updateSettings({ deviceAlias: e.target.value })}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
                />
              </div>

              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                <label className="py-3.5 flex items-center justify-between gap-4 cursor-pointer">
                  <div>
                    <p className="text-sm font-semibold">{t(language, 'discoveryToggle')}</p>
                    <p className="text-xs text-slate-500">
                      Turn Nearby scanning and peer discovery ON or OFF completely.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.discoveryEnabled}
                    onChange={(e) => updateSettings({ discoveryEnabled: e.target.checked })}
                    className="w-5 h-5 accent-emerald-600"
                  />
                </label>

                <label className="py-3.5 flex items-center justify-between gap-4 cursor-pointer">
                  <div>
                    <p className="text-sm font-semibold flex items-center gap-1.5">
                      <EyeOff className="w-4 h-4 text-slate-500" />
                      <span>{t(language, 'invisibleToggle')}</span>
                    </p>
                    <p className="text-xs text-slate-500">
                      Hide your device from nearby advertising while still allowing manual pairing.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.invisibleMode}
                    onChange={(e) => updateSettings({ invisibleMode: e.target.checked })}
                    className="w-5 h-5 accent-emerald-600"
                  />
                </label>

                <label className="py-3.5 flex items-center justify-between gap-4 cursor-pointer">
                  <div>
                    <p className="text-sm font-semibold">{t(language, 'sharePhotoConsent')}</p>
                    <p className="text-xs text-slate-500">
                      Require your explicit permission before sending your profile photo to nearby peers. Phone numbers and emails are never shared.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.shareProfilePhoto}
                    onChange={(e) => updateSettings({ shareProfilePhoto: e.target.checked })}
                    className="w-5 h-5 accent-emerald-600"
                  />
                </label>

                <label className="py-3.5 flex items-center justify-between gap-4 cursor-pointer">
                  <div>
                    <p className="text-sm font-semibold">{t(language, 'fastestTransportToggle')}</p>
                    <p className="text-xs text-slate-500">
                      Prefer Wi-Fi Direct / Nearby Connections / Multipeer for files & media; Bluetooth for discovery and fallback.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.autoSelectFastestTransport}
                    onChange={(e) =>
                      updateSettings({ autoSelectFastestTransport: e.target.checked })
                    }
                    className="w-5 h-5 accent-emerald-600"
                  />
                </label>
              </div>
            </div>

            {typeof window !== 'undefined' &&
              Boolean(
                (
                  window as unknown as {
                    WaqasWifiDirectBridge?: {
                      isIgnoringBatteryOptimizations?: () => boolean;
                      requestIgnoreBatteryOptimizations?: () => boolean;
                    };
                  }
                ).WaqasWifiDirectBridge?.requestIgnoreBatteryOptimizations
              ) && (
                <div className="rounded-2xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20 p-5 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                      Persistent Background Connection
                    </h3>
                    <p className="text-xs text-slate-600 dark:text-slate-400">
                      Disable Android battery optimization so offline Nearby Chat stays connected when your screen locks or you switch apps.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const bridge = (
                        window as unknown as {
                          WaqasWifiDirectBridge?: {
                            requestIgnoreBatteryOptimizations?: () => boolean;
                          };
                        }
                      ).WaqasWifiDirectBridge;
                      bridge?.requestIgnoreBatteryOptimizations?.();
                    }}
                    className="min-h-[40px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold whitespace-nowrap"
                  >
                    Allow Unrestricted Battery
                  </button>
                </div>
              )}

            {/* Blocked Nearby Peers */}
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-5 space-y-3">
              <h3 className="text-sm font-bold flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-rose-500" />
                <span>Blocked Nearby Peers ({settings.blockedPeerIds.length})</span>
              </h3>
              {settings.blockedPeerIds.length === 0 ? (
                <p className="text-xs text-slate-500">No blocked nearby devices.</p>
              ) : (
                <div className="space-y-2">
                  {settings.blockedPeerIds.map((pid) => {
                    const p = peers.find((x) => x.peerId === pid);
                    return (
                      <div
                        key={pid}
                        className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2"
                      >
                        <span className="text-xs font-semibold truncate">
                          {p ? `${p.displayName} (@${p.username})` : pid}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleUnblockPeer(pid)}
                          className="min-h-[36px] px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold"
                        >
                          {t(language, 'unblockPeer')}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Range & Privacy Disclosure */}
            <div className="rounded-2xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/50 dark:bg-[#111B21] p-5 space-y-2 text-xs text-slate-700 dark:text-slate-300">
              <p className="font-bold flex items-center gap-2 text-emerald-800 dark:text-emerald-300">
                <Shield className="w-4 h-4" />
                <span>Range, Security & Privacy Policy</span>
              </p>
              <p>
                1. Communication works strictly within physical wireless range (~10m Bluetooth, ~30–60m Wi-Fi Direct / Local Hotspot). Unlimited range is never claimed.
              </p>
              <p>
                2. WAQAS NEARBY CHAT never tracks GPS coordinates, never reads or broadcasts your phone number or private email address, and never relays offline messages through Firebase or an internet server.
              </p>
              <p>
                3. Private conversations use ECDH P-256 + AES-GCM-256 encryption and remain in your device&apos;s local IndexedDB storage.
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Simple Mobile Offline QR / Pairing Code Modal */}
      {transportRef.current && (
        <OfflineQrPairingModal
          isOpen={showQrModal}
          initialMode={qrModalMode}
          activeInvite={activeInvite}
          peers={peers}
          onClose={() => setShowQrModal(false)}
          onCreateInvite={() => transportRef.current!.createOfflineInvitation()}
          onCancelInvite={(id) => transportRef.current!.cancelOfflineInvitation(id)}
          onResolvePairingInput={(raw) => transportRef.current!.resolvePairingInput(raw)}
          onAcceptPairing={async (preview) => {
            const peer = await transportRef.current!.acceptPairingPreview(preview);
            await refreshHistory();
            return peer;
          }}
          onRejectPairing={async (preview) => {
            await transportRef.current!.rejectPairingPreview(preview);
            await appendNearbyHistory({
              id: `hist_${Date.now()}_${preview.peer.peerId}`,
              peerId: preview.peer.peerId,
              deviceName: preview.peer.deviceName,
              username: preview.peer.username,
              transport: 'webrtc-local-p2p',
              event: 'request-rejected',
              note: 'Rejected offline pairing request',
              timestamp: Date.now(),
            });
            await refreshHistory();
          }}
          onConnectedOpenChat={(peer) => {
            setShowQrModal(false);
            setActiveConvId(`dm:${peer.peerId}`);
            setSubTab('conversations');
            refreshHistory().catch(() => {});
          }}
        />
      )}

      {/* Nearby Group Creation Modal */}
      {showNewGroupModal && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleCreateNearbyGroup}
            className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display text-base font-bold">
                {t(language, 'newNearbyGroup')}
              </h3>
              <button
                type="button"
                onClick={() => setShowNewGroupModal(false)}
                className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5">Group Name</label>
              <input
                type="text"
                required
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder="Field Team Nearby"
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
              />
            </div>
            <div className="space-y-2 max-h-48 overflow-y-auto">
              <p className="text-xs font-semibold">Select Connected Nearby Peers</p>
              {connectedPeers.map((p) => {
                const checked = selectedGroupMemberIds.includes(p.peerId);
                return (
                  <label
                    key={p.peerId}
                    className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 cursor-pointer"
                  >
                    <span className="text-xs font-medium truncate">
                      {p.displayName} (@{p.username})
                    </span>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setSelectedGroupMemberIds((prev) =>
                          e.target.checked
                            ? [...prev, p.peerId]
                            : prev.filter((id) => id !== p.peerId)
                        )
                      }
                      className="w-4 h-4 accent-emerald-600"
                    />
                  </label>
                );
              })}
            </div>
            <button
              type="submit"
              disabled={!newGroupName.trim() || selectedGroupMemberIds.length === 0}
              className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white text-xs font-semibold"
            >
              Create Offline Nearby Group
            </button>
          </form>
        </div>
      )}

      {/* Full-Screen Offline P2P Audio & Video Call Overlay */}
      {callSession && (
        <OfflineCallOverlay
          session={callSession}
          localStream={localCallStream}
          remoteStream={remoteCallStream}
          language={language}
          onAccept={() => void callEngineRef.current?.acceptCall()}
          onReject={() => void callEngineRef.current?.rejectCall()}
          onEnd={() => void callEngineRef.current?.endCall()}
          onToggleMute={() => callEngineRef.current?.toggleMute()}
          onToggleVideo={() => callEngineRef.current?.toggleVideo()}
          onSwitchCamera={() => void callEngineRef.current?.switchCamera()}
          onToggleSpeaker={() => void callEngineRef.current?.toggleSpeaker()}
        />
      )}
    </div>
  );
};
