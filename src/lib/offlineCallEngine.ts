import {
  NearbyCallSignalAction,
  NearbyCallType,
  NearbyPeer,
  NearbyCallSession,
  NearbyTransportMethod,
} from '../types/nearby';
import { canTransportSupportLiveCalls, NearbyWirePacket } from './nearbyProtocol';
import { appendNearbyHistory } from './nearbyStore';

export type CallSignalSender = (
  peerId: string,
  packet: Extract<NearbyWirePacket, { kind: 'call-signal' }>
) => Promise<boolean>;

export interface OfflineCallEngineCallbacks {
  sendSignal: CallSignalSender;
  setNativeSpeakerphone: (speaker: boolean) => Promise<{ ok: boolean; usedNative: boolean }>;
  resetNativeSpeakerphone: () => Promise<void>;
  onSessionChanged: (session: NearbyCallSession | null) => void;
  onLocalStreamChanged: (stream: MediaStream | null) => void;
  onRemoteStreamChanged: (stream: MediaStream | null) => void;
  onError: (message: string) => void;
}

const MAX_RECONNECT_ATTEMPTS = 3;
const RING_TIMEOUT_MS = 45_000;

function makeCallId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `oc_${globalThis.crypto.randomUUID()}`;
  }
  return `oc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function describeMediaError(err: unknown, callType: NearbyCallType): string {
  const name = (err as { name?: string })?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return callType === 'video'
      ? 'Camera or microphone permission was denied. Allow Camera & Microphone permissions and try again.'
      : 'Microphone permission was denied. Allow Microphone permission and try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return callType === 'video'
      ? 'No camera or microphone was detected on this device.'
      : 'No microphone was detected on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Camera or microphone is already in use by another app.';
  }
  return err instanceof Error && err.message
    ? err.message
    : 'Could not access microphone/camera for this offline call.';
}

class OfflineRingtone {
  private ctx: AudioContext | null = null;
  private timer: number | null = null;

  start(mode: 'incoming' | 'outgoing') {
    this.stop();
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const pulse = () => {
      try {
        if (!this.ctx) this.ctx = new AudioCtx();
        if (this.ctx.state === 'suspended') {
          void this.ctx.resume().catch(() => {});
        }
        const now = this.ctx.currentTime;
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(mode === 'incoming' ? 587 : 440, now);
        if (mode === 'incoming') {
          osc.frequency.setValueAtTime(784, now + 0.18);
        }
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.08, now + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + (mode === 'incoming' ? 0.42 : 0.65));
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + 0.7);
      } catch {
        // Ignore autoplay restrictions cleanly
      }
    };

    pulse();
    this.timer = window.setInterval(pulse, mode === 'incoming' ? 1800 : 2800);
  }

  stop() {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}

export class OfflineCallEngine {
  private callbacks: OfflineCallEngineCallbacks;
  private session: NearbyCallSession | null = null;
  private pc: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private ringtone = new OfflineRingtone();
  private ringTimeout: number | null = null;
  private reconnectTimer: number | null = null;

  constructor(callbacks: OfflineCallEngineCallbacks) {
    this.callbacks = callbacks;
  }

  getSession(): NearbyCallSession | null {
    return this.session;
  }

  private emitSession(patch?: Partial<NearbyCallSession> | null) {
    if (patch === null) {
      this.session = null;
      this.callbacks.onSessionChanged(null);
      return;
    }
    if (!this.session) return;
    this.session = { ...this.session, ...patch };
    this.callbacks.onSessionChanged(this.session);
  }

  private clearTimers() {
    if (this.ringTimeout !== null) {
      window.clearTimeout(this.ringTimeout);
      this.ringTimeout = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async emitSignal(
    peerId: string,
    callId: string,
    callType: NearbyCallType,
    action: NearbyCallSignalAction,
    extra: Partial<Extract<NearbyWirePacket, { kind: 'call-signal' }>> = {}
  ): Promise<boolean> {
    return this.callbacks.sendSignal(peerId, {
      kind: 'call-signal',
      callId,
      callType,
      action,
      sentAt: Date.now(),
      ...extra,
    });
  }

  private async acquireLocalMedia(
    callType: NearbyCallType,
    facingMode: 'user' | 'environment' = 'user'
  ): Promise<MediaStream> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('This device/browser does not support microphone or camera capture.');
    }
    return navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video:
        callType === 'video'
          ? {
              facingMode,
              width: { ideal: 640 },
              height: { ideal: 480 },
            }
          : false,
    });
  }

  private createPeerConnection(peer: NearbyPeer, callId: string, callType: NearbyCallType): RTCPeerConnection {
    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('WebRTC peer-to-peer calling is not supported on this browser/device.');
    }
    // Strictly offline: NO STUN/TURN servers — pure local LAN / Wi-Fi Direct / P2P host candidates
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.remoteStream = new MediaStream();
    this.callbacks.onRemoteStreamChanged(this.remoteStream);

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    pc.onicecandidate = (event) => {
      if (!event.candidate || !this.session || this.session.callId !== callId) return;
      void this.emitSignal(peer.peerId, callId, callType, 'ice', {
        candidate: event.candidate.toJSON(),
      });
    };

    pc.ontrack = (event) => {
      if (!this.remoteStream) {
        this.remoteStream = new MediaStream();
      }
      if (event.streams && event.streams[0]) {
        this.remoteStream = event.streams[0];
      } else {
        const exists = this.remoteStream.getTracks().some((t) => t.id === event.track.id);
        if (!exists) this.remoteStream.addTrack(event.track);
      }
      this.callbacks.onRemoteStreamChanged(this.remoteStream);
    };

    pc.onconnectionstatechange = () => {
      if (!this.session || this.session.callId !== callId) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        this.clearTimers();
        this.ringtone.stop();
        this.emitSession({
          state: 'connected',
          connectedAt: this.session.connectedAt || Date.now(),
          reconnectAttempts: 0,
          statusMessage: 'Connected offline (direct P2P)',
        });
      } else if (st === 'disconnected') {
        this.handleTemporaryDrop();
      } else if (st === 'failed') {
        if (this.session.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          this.handleTemporaryDrop();
        } else {
          void this.finishCall('failed', 'Offline peer-to-peer connection lost.');
        }
      } else if (st === 'closed') {
        if (this.session.state !== 'ended' && this.session.state !== 'rejected') {
          void this.finishCall('ended', 'Call ended.');
        }
      }
    };

    return pc;
  }

  private handleTemporaryDrop() {
    const s = this.session;
    if (!s || !this.pc) return;
    if (s.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      void this.finishCall('failed', 'Could not reconnect after 3 attempts.');
      return;
    }

    const nextAttempt = s.reconnectAttempts + 1;
    this.emitSession({
      state: 'reconnecting',
      reconnectAttempts: nextAttempt,
      statusMessage: `Connection interrupted. Reconnecting (${nextAttempt}/${MAX_RECONNECT_ATTEMPTS})...`,
    });

    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = window.setTimeout(() => {
      if (!this.session || this.session.callId !== s.callId || !this.pc) return;
      try {
        this.pc.restartIce?.();
        if (this.session.direction === 'outgoing') {
          void this.createAndSendOffer(s.peer.peerId, s.callId, s.callType, true);
        } else {
          void this.emitSignal(s.peer.peerId, s.callId, s.callType, 'reconnect');
        }
      } catch {
        // Keep waiting for connection state recovery or final failure
      }
    }, 1200);
  }

  private async createAndSendOffer(
    peerId: string,
    callId: string,
    callType: NearbyCallType,
    iceRestart = false
  ): Promise<void> {
    if (!this.pc) return;
    const offer = await this.pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: callType === 'video',
      iceRestart,
    });
    await this.pc.setLocalDescription(offer);
    await this.emitSignal(peerId, callId, callType, 'offer', {
      sdp: this.pc.localDescription?.toJSON() || offer,
    });
  }

  private async flushPendingIce(): Promise<void> {
    if (!this.pc || !this.pc.remoteDescription) return;
    const queued = this.pendingIce.splice(0, this.pendingIce.length);
    for (const cand of queued) {
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(cand));
      } catch {
        // Ignore stale ICE candidates from previous negotiation
      }
    }
  }

  async startCall(peer: NearbyPeer, callType: NearbyCallType): Promise<boolean> {
    if (this.session && this.session.state !== 'idle') {
      this.callbacks.onError('Another offline call is already active.');
      return false;
    }
    if (peer.state !== 'connected') {
      this.callbacks.onError('Connect to this nearby device first before calling.');
      return false;
    }
    if (!canTransportSupportLiveCalls(peer.transport)) {
      this.callbacks.onError(
        'Bluetooth LE only supports discovery and text messaging. Connect over Wi-Fi Direct, Nearby Connections, or a local Wi-Fi Hotspot for live Audio/Video calls.'
      );
      return false;
    }

    let stream: MediaStream;
    try {
      stream = await this.acquireLocalMedia(callType, 'user');
    } catch (err) {
      this.callbacks.onError(describeMediaError(err, callType));
      return false;
    }

    this.localStream = stream;
    this.callbacks.onLocalStreamChanged(stream);

    const callId = makeCallId();
    this.session = {
      callId,
      peer,
      callType,
      direction: 'outgoing',
      state: 'calling',
      transport: peer.transport,
      startedAt: Date.now(),
      localMuted: false,
      localVideoEnabled: callType === 'video',
      remoteMuted: false,
      remoteVideoEnabled: callType === 'video',
      facingMode: 'user',
      speakerOn: callType === 'video',
      reconnectAttempts: 0,
      statusMessage: 'Calling nearby device...',
    };
    this.callbacks.onSessionChanged(this.session);

    if (callType === 'video') {
      void this.callbacks.setNativeSpeakerphone(true);
    }

    const sent = await this.emitSignal(peer.peerId, callId, callType, 'invite');
    if (!sent) {
      await this.finishCall('failed', 'Could not reach the nearby device.');
      return false;
    }

    this.ringtone.start('outgoing');
    this.clearTimers();
    this.ringTimeout = window.setTimeout(() => {
      if (this.session?.callId === callId && (this.session.state === 'calling' || this.session.state === 'ringing')) {
        void this.emitSignal(peer.peerId, callId, callType, 'hangup', { reason: 'No answer' });
        void this.finishCall('ended', 'No answer.');
      }
    }, RING_TIMEOUT_MS);

    return true;
  }

  async handleIncomingSignal(
    peer: NearbyPeer,
    packet: Extract<NearbyWirePacket, { kind: 'call-signal' }>,
    transport: NearbyTransportMethod
  ): Promise<void> {
    if (packet.action === 'invite') {
      // Reject cleanly if already on another call
      if (this.session && this.session.state !== 'idle' && this.session.callId !== packet.callId) {
        void this.emitSignal(peer.peerId, packet.callId, packet.callType, 'reject', {
          reason: 'User is busy on another offline call.',
        });
        return;
      }
      if (!canTransportSupportLiveCalls(transport)) {
        void this.emitSignal(peer.peerId, packet.callId, packet.callType, 'reject', {
          reason: 'Transport does not support live audio/video.',
        });
        return;
      }
      if (this.session?.callId === packet.callId) return;

      this.session = {
        callId: packet.callId,
        peer,
        callType: packet.callType,
        direction: 'incoming',
        state: 'ringing',
        transport,
        startedAt: Date.now(),
        localMuted: false,
        localVideoEnabled: packet.callType === 'video',
        remoteMuted: false,
        remoteVideoEnabled: packet.callType === 'video',
        facingMode: 'user',
        speakerOn: packet.callType === 'video',
        reconnectAttempts: 0,
        statusMessage: `Incoming offline ${packet.callType} call`,
      };
      this.callbacks.onSessionChanged(this.session);
      this.ringtone.start('incoming');
      void this.emitSignal(peer.peerId, packet.callId, packet.callType, 'ringing');
      return;
    }

    if (!this.session || this.session.callId !== packet.callId) return;
    const active = this.session;

    switch (packet.action) {
      case 'ringing':
        if (active.state === 'calling') {
          this.emitSession({ state: 'ringing', statusMessage: 'Ringing...' });
        }
        break;

      case 'accept':
        this.clearTimers();
        this.ringtone.stop();
        this.emitSession({ state: 'connecting', statusMessage: 'Establishing direct P2P link...' });
        try {
          if (!this.pc) {
            this.pc = this.createPeerConnection(active.peer, active.callId, active.callType);
          }
          await this.createAndSendOffer(active.peer.peerId, active.callId, active.callType, false);
        } catch (err) {
          await this.finishCall(
            'failed',
            err instanceof Error ? err.message : 'Failed to negotiate offline call.'
          );
        }
        break;

      case 'reject':
        this.ringtone.stop();
        await this.finishCall('rejected', packet.reason || 'Call declined.');
        break;

      case 'offer':
        if (!packet.sdp) return;
        try {
          if (!this.pc) {
            this.pc = this.createPeerConnection(active.peer, active.callId, active.callType);
          }
          await this.pc.setRemoteDescription(new RTCSessionDescription(packet.sdp));
          await this.flushPendingIce();
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          await this.emitSignal(active.peer.peerId, active.callId, active.callType, 'answer', {
            sdp: this.pc.localDescription?.toJSON() || answer,
          });
        } catch (err) {
          await this.finishCall(
            'failed',
            err instanceof Error ? err.message : 'Failed to answer offline WebRTC offer.'
          );
        }
        break;

      case 'answer':
        if (!packet.sdp || !this.pc) return;
        try {
          await this.pc.setRemoteDescription(new RTCSessionDescription(packet.sdp));
          await this.flushPendingIce();
        } catch {
          // Ignore late answer if connection already transitioned
        }
        break;

      case 'ice':
        if (!packet.candidate) return;
        if (this.pc && this.pc.remoteDescription) {
          try {
            await this.pc.addIceCandidate(new RTCIceCandidate(packet.candidate));
          } catch {
            // Ignore incompatible candidate
          }
        } else {
          this.pendingIce.push(packet.candidate);
        }
        break;

      case 'mute-state':
        if (typeof packet.muted === 'boolean') {
          this.emitSession({ remoteMuted: packet.muted });
        }
        break;

      case 'video-state':
        if (typeof packet.videoEnabled === 'boolean') {
          this.emitSession({ remoteVideoEnabled: packet.videoEnabled });
        }
        break;

      case 'reconnect':
        if (active.direction === 'outgoing' && this.pc) {
          this.emitSession({ state: 'reconnecting', statusMessage: 'Reconnecting offline link...' });
          void this.createAndSendOffer(active.peer.peerId, active.callId, active.callType, true);
        }
        break;

      case 'hangup':
        await this.finishCall('ended', packet.reason || 'Call ended by peer.');
        break;
    }
  }

  async acceptCall(): Promise<boolean> {
    const active = this.session;
    if (!active || active.direction !== 'incoming' || active.state !== 'ringing') return false;

    this.ringtone.stop();
    let stream: MediaStream;
    try {
      stream = await this.acquireLocalMedia(active.callType, 'user');
    } catch (err) {
      const msg = describeMediaError(err, active.callType);
      this.callbacks.onError(msg);
      await this.emitSignal(active.peer.peerId, active.callId, active.callType, 'reject', {
        reason: msg,
      });
      await this.finishCall('failed', msg);
      return false;
    }

    this.localStream = stream;
    this.callbacks.onLocalStreamChanged(stream);

    if (active.callType === 'video') {
      void this.callbacks.setNativeSpeakerphone(true);
    }

    this.emitSession({
      state: 'connecting',
      statusMessage: 'Connecting direct P2P...',
    });

    this.pc = this.createPeerConnection(active.peer, active.callId, active.callType);
    const ok = await this.emitSignal(active.peer.peerId, active.callId, active.callType, 'accept');
    if (!ok) {
      await this.finishCall('failed', 'Lost connection to caller before answering.');
      return false;
    }
    return true;
  }

  async rejectCall(): Promise<void> {
    const active = this.session;
    if (!active) return;
    this.ringtone.stop();
    await this.emitSignal(active.peer.peerId, active.callId, active.callType, 'reject', {
      reason: 'Declined',
    });
    await this.finishCall('rejected', 'Call declined.');
  }

  async endCall(): Promise<void> {
    const active = this.session;
    if (!active) return;
    this.ringtone.stop();
    await this.emitSignal(active.peer.peerId, active.callId, active.callType, 'hangup', {
      reason: 'Ended by user',
    });
    await this.finishCall('ended', 'Call ended.');
  }

  toggleMute(): void {
    const active = this.session;
    if (!active || !this.localStream) return;
    const nextMuted = !active.localMuted;
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = !nextMuted;
    }
    this.emitSession({ localMuted: nextMuted });
    void this.emitSignal(active.peer.peerId, active.callId, active.callType, 'mute-state', {
      muted: nextMuted,
    });
  }

  toggleVideo(): void {
    const active = this.session;
    if (!active || !this.localStream || active.callType !== 'video') return;
    const nextEnabled = !active.localVideoEnabled;
    for (const track of this.localStream.getVideoTracks()) {
      track.enabled = nextEnabled;
    }
    this.emitSession({ localVideoEnabled: nextEnabled });
    void this.emitSignal(active.peer.peerId, active.callId, active.callType, 'video-state', {
      videoEnabled: nextEnabled,
    });
  }

  async switchCamera(): Promise<void> {
    const active = this.session;
    if (!active || active.callType !== 'video' || !this.localStream || !this.pc) return;
    const nextFacing: 'user' | 'environment' = active.facingMode === 'user' ? 'environment' : 'user';
    try {
      const nextCamStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: nextFacing,
          width: { ideal: 640 },
          height: { ideal: 480 },
        },
        audio: false,
      });
      const newVideoTrack = nextCamStream.getVideoTracks()[0];
      if (!newVideoTrack) return;
      newVideoTrack.enabled = active.localVideoEnabled;

      const sender = this.pc.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) {
        await sender.replaceTrack(newVideoTrack);
      }

      for (const oldTrack of this.localStream.getVideoTracks()) {
        oldTrack.stop();
        this.localStream.removeTrack(oldTrack);
      }
      this.localStream.addTrack(newVideoTrack);
      this.callbacks.onLocalStreamChanged(this.localStream);
      this.emitSession({ facingMode: nextFacing });
    } catch {
      this.callbacks.onError('Could not switch camera on this device.');
    }
  }

  async toggleSpeaker(): Promise<void> {
    const active = this.session;
    if (!active) return;
    const nextSpeaker = !active.speakerOn;
    const nativeRes = await this.callbacks.setNativeSpeakerphone(nextSpeaker);
    if (nativeRes.usedNative) {
      this.emitSession({
        speakerOn: nextSpeaker,
        speakerStatusNote: nativeRes.ok
          ? nextSpeaker
            ? 'Speakerphone on'
            : 'Earpiece audio'
          : 'Audio route controlled by Android system',
      });
      return;
    }

    // Honest browser fallback — mobile browsers control earpiece vs speaker at OS level
    this.emitSession({
      speakerOn: nextSpeaker,
      speakerStatusNote: 'Browser audio output uses your device speaker/Bluetooth setting.',
    });
  }

  private async finishCall(
    terminalState: 'ended' | 'rejected' | 'failed',
    reason: string
  ): Promise<void> {
    const prev = this.session;
    this.clearTimers();
    this.ringtone.stop();
    this.pendingIce = [];

    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.onconnectionstatechange = null;
      this.pc.close();
      this.pc = null;
    }

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
      this.localStream = null;
      this.callbacks.onLocalStreamChanged(null);
    }

    this.remoteStream = null;
    this.callbacks.onRemoteStreamChanged(null);
    void this.callbacks.resetNativeSpeakerphone();

    if (prev) {
      const durationSec = prev.connectedAt
        ? Math.max(0, Math.round((Date.now() - prev.connectedAt) / 1000))
        : 0;
      const eventKind =
        terminalState === 'rejected'
          ? 'call-rejected'
          : !prev.connectedAt && prev.direction === 'incoming'
            ? 'call-missed'
            : prev.callType === 'video'
              ? 'call-video'
              : 'call-audio';
      await appendNearbyHistory({
        id: `hist_${prev.callId}`,
        peerId: prev.peer.peerId,
        deviceName: prev.peer.deviceName,
        username: prev.peer.username,
        transport: prev.transport,
        event: eventKind,
        note: durationSec > 0 ? `${reason} (${durationSec}s)` : reason,
        timestamp: Date.now(),
      }).catch(() => {});

      this.emitSession({ state: terminalState, endReason: reason, statusMessage: reason });
      window.setTimeout(() => {
        if (this.session?.callId === prev.callId) {
          this.emitSession(null);
        }
      }, 900);
    }
  }

  dispose(): void {
    this.clearTimers();
    this.ringtone.stop();
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) track.stop();
      this.localStream = null;
    }
    this.remoteStream = null;
    this.pendingIce = [];
    this.session = null;
  }
}
