import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  CameraOff,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RefreshCw,
  Volume2,
} from 'lucide-react';
import { t } from '../i18n/translations';
import { auth } from '../lib/firebase';
import { updateCallRecordStatus } from '../lib/chatService';
import { dispatchServerPush } from '../lib/pushService';
import { wsClient } from '../lib/wsClient';
import { Language } from '../types/chat';

export interface ActiveCallSession {
  callId: string;
  direction: 'outgoing' | 'incoming';
  callType: 'voice' | 'video';
  peerUid: string;
  peerName: string;
  peerPhoto: string;
  remoteOffer?: RTCSessionDescriptionInit;
  autoAnswer?: boolean;
}

interface CallOverlayProps {
  session: ActiveCallSession;
  language: Language;
  onClose: () => void;
}

export const CallOverlay: React.FC<CallOverlayProps> = ({ session, language, onClose }) => {
  const [status, setStatus] = useState<'ringing' | 'connecting' | 'connected' | 'ended'>(
    session.direction === 'incoming' ? 'ringing' : 'connecting'
  );
  const [statusDetail, setStatusDetail] = useState(
    session.direction === 'incoming' ? t(language, 'incomingCall') : t(language, 'outgoingCall')
  );
  const [muted, setMuted] = useState(false);
  const [cameraOn, setCameraOn] = useState(session.callType === 'video');
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const [speakerMode, setSpeakerMode] = useState(true);
  const [durationSec, setDurationSec] = useState(0);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const timerRef = useRef<number | null>(null);
  const autoAnsweredRef = useRef(false);

  const cleanupMediaAndPc = () => {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    localStreamRef.current?.getTracks().forEach((tr) => tr.stop());
    pcRef.current?.close();
    pcRef.current = null;
    localStreamRef.current = null;
  };

  const createPeerConnection = async (): Promise<RTCPeerConnection> => {
    let iceServers: RTCIceServer[] = [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    ];
    try {
      const token = await auth.currentUser?.getIdToken();
      if (token) {
        const res = await fetch('/api/webrtc/ice-servers', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.iceServers)) iceServers = data.iceServers;
        }
      }
    } catch {
      // fallback to default STUN
    }

    const pc = new RTCPeerConnection({ iceServers });
    const remoteStream = new MediaStream();
    remoteStreamRef.current = remoteStream;

    pc.ontrack = (event) => {
      event.streams[0]?.getTracks().forEach((track) => {
        remoteStream.addTrack(track);
      });
      if (remoteVideoRef.current) {
        remoteVideoRef.current.srcObject = remoteStream;
      }
      if (remoteAudioRef.current) {
        remoteAudioRef.current.srcObject = remoteStream;
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        wsClient.send({
          type: 'call:ice',
          callId: session.callId,
          targetUid: session.peerUid,
          candidate: event.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === 'connected') {
        setStatus('connected');
        setStatusDetail(t(language, 'connected'));
        updateCallRecordStatus(session.callId, 'active', 0);
        if (!timerRef.current) {
          timerRef.current = window.setInterval(() => {
            setDurationSec((s) => s + 1);
          }, 1000);
        }
      } else if (state === 'disconnected') {
        setStatusDetail('Reconnecting...');
      } else if (state === 'failed') {
        setStatusDetail('Network connection interrupted');
      }
    };

    pcRef.current = pc;
    return pc;
  };

  const acquireMedia = async (video: boolean, facing: 'user' | 'environment') => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: video ? { facingMode: facing } : false,
    });
    localStreamRef.current = stream;
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = stream;
    }
    return stream;
  };

  const handleAcceptIncoming = async () => {
    if (!session.remoteOffer) return;
    setStatus('connecting');
    setStatusDetail('Connecting...');
    try {
      const stream = await acquireMedia(session.callType === 'video', facingMode);
      const pc = await createPeerConnection();
      stream.getTracks().forEach((tr) => pc.addTrack(tr, stream));
      await pc.setRemoteDescription(new RTCSessionDescription(session.remoteOffer));
      for (const ice of pendingIceRef.current) {
        await pc.addIceCandidate(new RTCIceCandidate(ice));
      }
      pendingIceRef.current = [];
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsClient.send({
        type: 'call:answer',
        callId: session.callId,
        targetUid: session.peerUid,
        answer,
      });
    } catch {
      setStatusDetail('Microphone/camera permission required to answer');
    }
  };

  // Start outgoing call or notify ringing on incoming
  useEffect(() => {
    let mounted = true;
    const initOutgoing = async () => {
      if (session.direction !== 'outgoing') {
        wsClient.send({
          type: 'call:ringing',
          callId: session.callId,
          targetUid: session.peerUid,
        });
        return;
      }
      try {
        const stream = await acquireMedia(session.callType === 'video', facingMode);
        if (!mounted) return;
        const pc = await createPeerConnection();
        stream.getTracks().forEach((tr) => pc.addTrack(tr, stream));
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        const callerName = auth.currentUser?.displayName || 'WAQAS CHAT User';
        const callerPhoto = auth.currentUser?.photoURL || '';

        wsClient.send({
          type: 'call:invite',
          callId: session.callId,
          targetUid: session.peerUid,
          callType: session.callType,
          callerName,
          callerPhoto,
          offer,
        });

        dispatchServerPush({
          targetUids: [session.peerUid],
          kind: 'call',
          callId: session.callId,
          callType: session.callType,
          callerName,
          callerPhoto,
          title: `Incoming ${session.callType} call`,
          body: `${callerName} is calling you on WAQAS CHAT`,
        });
      } catch {
        setStatusDetail('Camera or microphone permission denied');
        updateCallRecordStatus(session.callId, 'missed', 0);
      }
    };
    initOutgoing();

    const unsub = wsClient.subscribe(async (evt) => {
      if (evt.callId !== session.callId) return;

      if (evt.type === 'call:ringing') {
        setStatusDetail('Ringing...');
      } else if (evt.type === 'call:blocked') {
        setStatus('ended');
        setStatusDetail('Cannot call — user is blocked');
        await updateCallRecordStatus(session.callId, 'rejected', 0);
        window.setTimeout(() => {
          cleanupMediaAndPc();
          onClose();
        }, 2000);
      } else if (evt.type === 'call:target_offline') {
        setStatusDetail('User is offline (missed call logged)');
        await updateCallRecordStatus(session.callId, 'missed', 0);
        window.setTimeout(() => {
          cleanupMediaAndPc();
          onClose();
        }, 2200);
      } else if (evt.type === 'call:answer' && evt.answer && pcRef.current) {
        await pcRef.current.setRemoteDescription(
          new RTCSessionDescription(evt.answer as RTCSessionDescriptionInit)
        );
        for (const ice of pendingIceRef.current) {
          await pcRef.current.addIceCandidate(new RTCIceCandidate(ice));
        }
        pendingIceRef.current = [];
      } else if (evt.type === 'call:ice' && evt.candidate) {
        const candidate = evt.candidate as RTCIceCandidateInit;
        if (pcRef.current && pcRef.current.remoteDescription) {
          await pcRef.current.addIceCandidate(new RTCIceCandidate(candidate));
        } else {
          pendingIceRef.current.push(candidate);
        }
      } else if (evt.type === 'call:reject') {
        setStatusDetail('Call declined');
        await updateCallRecordStatus(session.callId, 'rejected', 0);
        cleanupMediaAndPc();
        window.setTimeout(onClose, 1200);
      } else if (evt.type === 'call:hangup') {
        setStatus('ended');
        setStatusDetail('Call ended');
        await updateCallRecordStatus(session.callId, 'ended', durationSec);
        cleanupMediaAndPc();
        window.setTimeout(onClose, 900);
      }
    });

    return () => {
      mounted = false;
      unsub();
      cleanupMediaAndPc();
    };
  }, [session.callId]);

  useEffect(() => {
    if (
      session.direction === 'incoming' &&
      session.autoAnswer &&
      session.remoteOffer &&
      !autoAnsweredRef.current
    ) {
      autoAnsweredRef.current = true;
      handleAcceptIncoming();
    }
  }, [session.autoAnswer, session.direction, session.remoteOffer]);

  const handleDecline = async () => {
    wsClient.send({
      type: 'call:reject',
      callId: session.callId,
      targetUid: session.peerUid,
    });
    await updateCallRecordStatus(session.callId, 'rejected', 0);
    cleanupMediaAndPc();
    onClose();
  };

  const handleHangup = async () => {
    wsClient.send({
      type: 'call:hangup',
      callId: session.callId,
      targetUid: session.peerUid,
    });
    await updateCallRecordStatus(
      session.callId,
      status === 'connected' ? 'ended' : 'missed',
      durationSec
    );
    cleanupMediaAndPc();
    onClose();
  };

  const toggleMute = () => {
    const next = !muted;
    localStreamRef.current?.getAudioTracks().forEach((tr) => {
      tr.enabled = !next;
    });
    setMuted(next);
  };

  const toggleCamera = () => {
    const next = !cameraOn;
    localStreamRef.current?.getVideoTracks().forEach((tr) => {
      tr.enabled = next;
    });
    setCameraOn(next);
  };

  const flipCamera = async () => {
    const nextFacing = facingMode === 'user' ? 'environment' : 'user';
    setFacingMode(nextFacing);
    if (!pcRef.current || !localStreamRef.current) return;
    try {
      const newStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: nextFacing },
      });
      const newTrack = newStream.getVideoTracks()[0];
      const sender = pcRef.current.getSenders().find((s) => s.track?.kind === 'video');
      if (sender && newTrack) {
        await sender.replaceTrack(newTrack);
        localStreamRef.current.getVideoTracks().forEach((tr) => tr.stop());
        localStreamRef.current.removeTrack(localStreamRef.current.getVideoTracks()[0]);
        localStreamRef.current.addTrack(newTrack);
        if (localVideoRef.current) {
          localVideoRef.current.srcObject = localStreamRef.current;
        }
      }
    } catch {
      // single camera device
    }
  };

  const formattedTime = `${Math.floor(durationSec / 60)}:${(durationSec % 60)
    .toString()
    .padStart(2, '0')}`;

  return (
    <div className="fixed inset-0 z-50 bg-[#0B141A] text-white flex flex-col justify-between p-6">
      <audio ref={remoteAudioRef} autoPlay playsInline />

      {/* Top info */}
      <div className="text-center space-y-1 z-10">
        <p className="text-xs text-emerald-400 font-medium">
          WAQAS CHAT · {session.callType === 'video' ? t(language, 'videoCall') : t(language, 'voiceCall')}
        </p>
        <h2 className="font-display text-2xl font-bold">{session.peerName}</h2>
        <p className="text-sm text-slate-300 tabular-nums">
          {status === 'connected' ? formattedTime : statusDetail}
        </p>
      </div>

      {/* Video / Avatar Canvas */}
      <div className="relative flex-1 my-6 rounded-3xl overflow-hidden bg-[#111B21] border border-slate-800 flex items-center justify-center">
        {session.callType === 'video' ? (
          <>
            <video
              ref={remoteVideoRef}
              autoPlay
              playsInline
              className="w-full h-full object-cover"
            />
            <video
              ref={localVideoRef}
              autoPlay
              muted
              playsInline
              className="absolute bottom-4 right-4 w-32 h-44 rounded-2xl object-cover border-2 border-emerald-500 bg-black"
            />
          </>
        ) : (
          <div className="w-28 h-28 rounded-full bg-emerald-700 flex items-center justify-center text-4xl font-bold overflow-hidden">
            {session.peerPhoto ? (
              <img
                src={session.peerPhoto}
                alt={session.peerName}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              session.peerName.slice(0, 1).toUpperCase()
            )}
          </div>
        )}
      </div>

      {/* Controls */}
      <div className="flex items-center justify-center gap-4 pb-2">
        {status === 'ringing' && session.direction === 'incoming' ? (
          <>
            <button
              type="button"
              onClick={handleDecline}
              className="w-14 h-14 rounded-full bg-rose-600 hover:bg-rose-700 flex items-center justify-center"
              title={t(language, 'decline')}
            >
              <PhoneOff className="w-6 h-6" />
            </button>
            <button
              type="button"
              onClick={handleAcceptIncoming}
              className="w-14 h-14 rounded-full bg-emerald-600 hover:bg-emerald-700 flex items-center justify-center"
              title={t(language, 'accept')}
            >
              <Phone className="w-6 h-6" />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={toggleMute}
              className={`w-12 h-12 rounded-full flex items-center justify-center border ${
                muted ? 'bg-white text-slate-900 border-white' : 'bg-slate-800 border-slate-700'
              }`}
              title={muted ? t(language, 'unmuteMic') : t(language, 'muteMic')}
            >
              {muted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
            </button>
            {session.callType === 'video' && (
              <>
                <button
                  type="button"
                  onClick={toggleCamera}
                  className={`w-12 h-12 rounded-full flex items-center justify-center border ${
                    !cameraOn ? 'bg-white text-slate-900 border-white' : 'bg-slate-800 border-slate-700'
                  }`}
                  title={cameraOn ? t(language, 'cameraOff') : t(language, 'cameraOn')}
                >
                  {cameraOn ? <Camera className="w-5 h-5" /> : <CameraOff className="w-5 h-5" />}
                </button>
                <button
                  type="button"
                  onClick={flipCamera}
                  className="w-12 h-12 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center"
                  title={t(language, 'switchCamera')}
                >
                  <RefreshCw className="w-5 h-5" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setSpeakerMode((s) => !s)}
              className={`w-12 h-12 rounded-full flex items-center justify-center border ${
                speakerMode ? 'bg-emerald-700 border-emerald-600' : 'bg-slate-800 border-slate-700'
              }`}
              title={t(language, 'speaker')}
            >
              <Volume2 className="w-5 h-5" />
            </button>
            <button
              type="button"
              onClick={handleHangup}
              className="w-14 h-14 rounded-full bg-rose-600 hover:bg-rose-700 flex items-center justify-center"
              title={t(language, 'endCall')}
            >
              <PhoneOff className="w-6 h-6" />
            </button>
          </>
        )}
      </div>
    </div>
  );
};
