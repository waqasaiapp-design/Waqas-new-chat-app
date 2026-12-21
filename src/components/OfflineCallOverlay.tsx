import React, { useEffect, useRef, useState } from 'react';
import {
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  RefreshCw,
  SwitchCamera,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  Wifi,
} from 'lucide-react';
import { Language } from '../types/chat';
import { NearbyCallSession } from '../types/nearby';

interface OfflineCallOverlayProps {
  session: NearbyCallSession;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  language: Language;
  onAccept: () => void;
  onReject: () => void;
  onEnd: () => void;
  onToggleMute: () => void;
  onToggleVideo: () => void;
  onSwitchCamera: () => void;
  onToggleSpeaker: () => void;
}

function formatCallDuration(connectedAt?: number): string {
  if (!connectedAt) return '00:00';
  const totalSec = Math.max(0, Math.floor((Date.now() - connectedAt) / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const OfflineCallOverlay: React.FC<OfflineCallOverlayProps> = ({
  session,
  localStream,
  remoteStream,
  language,
  onAccept,
  onReject,
  onEnd,
  onToggleMute,
  onToggleVideo,
  onSwitchCamera,
  onToggleSpeaker,
}) => {
  const isUr = language === 'ur';
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStream;
    }
  }, [localStream, session.callType]);

  useEffect(() => {
    if (remoteVideoRef.current && session.callType === 'video') {
      remoteVideoRef.current.srcObject = remoteStream;
    }
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteStream;
      if (remoteStream) {
        void remoteAudioRef.current.play().catch(() => {});
      }
    }
  }, [remoteStream, session.callType]);

  useEffect(() => {
    if (session.state !== 'connected' || !session.connectedAt) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => window.clearInterval(id);
  }, [session.state, session.connectedAt]);

  void tick;

  const isIncomingRinging = session.direction === 'incoming' && session.state === 'ringing';
  const isVideo = session.callType === 'video';
  const transportLabel =
    session.transport === 'wifi-direct'
      ? 'Wi-Fi Direct'
      : session.transport === 'nearby-connections'
        ? 'Nearby Connections'
        : session.transport === 'multipeer-connectivity'
          ? 'Multipeer'
          : 'Local Wi-Fi P2P';

  const statusText = (() => {
    if (session.state === 'calling') return isUr ? 'کال ملائی جا رہی ہے...' : 'Calling offline peer...';
    if (session.state === 'ringing') {
      return session.direction === 'incoming'
        ? isUr
          ? isVideo
            ? 'آنے والی آف لائن ویڈیو کال'
            : 'آنے والی آف لائن آڈیو کال'
          : isVideo
            ? 'Incoming Offline Video Call'
            : 'Incoming Offline Audio Call'
        : isUr
          ? 'گھنٹی بج رہی ہے...'
          : 'Ringing...';
    }
    if (session.state === 'connecting') return isUr ? 'براہِ راست رابطہ بن رہا ہے...' : 'Connecting P2P...';
    if (session.state === 'reconnecting')
      return session.statusMessage || (isUr ? 'دوبارہ رابطہ کیا جا رہا ہے...' : 'Reconnecting...');
    if (session.state === 'connected') return formatCallDuration(session.connectedAt);
    if (session.state === 'rejected') return isUr ? 'کال مسترد کر دی گئی' : 'Call declined';
    if (session.state === 'failed') return session.endReason || (isUr ? 'کال ناکام ہوئی' : 'Call failed');
    return isUr ? 'کال ختم ہو گئی' : 'Call ended';
  })();

  return (
    <div className="fixed inset-0 z-50 bg-[#0B141A] text-white flex flex-col justify-between overflow-hidden">
      {/* Hidden audio element ensures audio plays reliably on both audio & video calls */}
      <audio ref={remoteAudioRef} autoPlay playsInline />

      {/* Remote Video Surface */}
      {isVideo && !isIncomingRinging && (
        <div className="absolute inset-0 bg-[#0B141A]">
          {remoteStream && session.remoteVideoEnabled ? (
            <video
              ref={remoteVideoRef}
              autoPlay
              playsInline
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full flex flex-col items-center justify-center gap-3 text-slate-400">
              <div className="w-24 h-24 rounded-full bg-emerald-900/40 border border-emerald-700/50 flex items-center justify-center text-3xl font-bold text-emerald-300">
                {session.peer.displayName.slice(0, 1).toUpperCase()}
              </div>
              <p className="text-xs">
                {session.state === 'connected'
                  ? isUr
                    ? 'دوسرے صارف کا کیمرا بند ہے'
                    : 'Remote camera is turned off'
                  : statusText}
              </p>
            </div>
          )}
          <div className="absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-black/70 to-transparent pointer-events-none" />
          <div className="absolute inset-x-0 bottom-0 h-40 bg-gradient-to-t from-black/80 to-transparent pointer-events-none" />
        </div>
      )}

      {/* Top Bar */}
      <header className="relative z-10 px-5 pt-6 pb-3 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-medium text-emerald-300 flex items-center gap-1.5">
            <Wifi className="w-3.5 h-3.5" />
            <span>{transportLabel} · {isUr ? 'بغیر انٹرنیٹ' : 'Offline P2P'}</span>
          </p>
          <h2 className="text-lg font-bold truncate mt-0.5">{session.peer.displayName}</h2>
          <p className="text-xs text-slate-300 truncate tabular-nums">
            {session.peer.deviceName} · {statusText}
          </p>
        </div>

        {session.state === 'reconnecting' && (
          <RefreshCw className="w-5 h-5 text-amber-400 animate-spin shrink-0" />
        )}
      </header>

      {/* Center Stage for Audio / Ringing */}
      {(!isVideo || isIncomingRinging) && (
        <main className="relative z-10 flex-1 flex flex-col items-center justify-center px-6 text-center space-y-4">
          <div className="w-28 h-28 rounded-full bg-emerald-600/20 border-2 border-emerald-500/60 flex items-center justify-center text-4xl font-display font-bold text-emerald-300">
            {session.peer.displayName.slice(0, 1).toUpperCase()}
          </div>
          <div className="space-y-1">
            <p className="text-xl font-bold">{session.peer.displayName}</p>
            <p className="text-sm text-emerald-300 tabular-nums">{statusText}</p>
            {session.remoteMuted && session.state === 'connected' && (
              <p className="text-xs text-amber-300 pt-1">
                {isUr ? 'دوسرا صارف میوٹ ہے' : 'Remote microphone is muted'}
              </p>
            )}
          </div>
        </main>
      )}

      {/* Local PiP Camera Preview during Active Video Call */}
      {isVideo && !isIncomingRinging && (
        <div className="relative z-10 self-end mr-4 mb-4 w-28 sm:w-36 aspect-[3/4] rounded-2xl overflow-hidden border border-white/25 bg-slate-900 shadow-xl">
          {localStream && session.localVideoEnabled ? (
            <video
              ref={localVideoRef}
              autoPlay
              muted
              playsInline
              className={`w-full h-full object-cover ${session.facingMode === 'user' ? 'scale-x-[-1]' : ''}`}
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center text-slate-400">
              <VideoOff className="w-6 h-6" />
            </div>
          )}
        </div>
      )}

      {/* Bottom Controls */}
      <footer className="relative z-10 px-5 pb-8 pt-3 space-y-3">
        {session.speakerStatusNote && !isIncomingRinging && (
          <p className="text-center text-[11px] text-slate-300">{session.speakerStatusNote}</p>
        )}

        {isIncomingRinging ? (
          <div className="flex items-center justify-center gap-8 max-w-sm mx-auto">
            <button
              type="button"
              onClick={onReject}
              className="flex flex-col items-center gap-1.5"
            >
              <span className="w-16 h-16 rounded-full bg-rose-600 hover:bg-rose-700 flex items-center justify-center shadow-lg">
                <PhoneOff className="w-7 h-7" />
              </span>
              <span className="text-xs font-semibold text-rose-200">
                {isUr ? 'مسترد' : 'Reject'}
              </span>
            </button>

            <button
              type="button"
              onClick={onAccept}
              className="flex flex-col items-center gap-1.5"
            >
              <span className="w-16 h-16 rounded-full bg-emerald-600 hover:bg-emerald-700 flex items-center justify-center shadow-lg">
                {isVideo ? <Video className="w-7 h-7" /> : <Phone className="w-7 h-7" />}
              </span>
              <span className="text-xs font-semibold text-emerald-200">
                {isUr ? 'قبول' : 'Accept'}
              </span>
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-center gap-3 sm:gap-4 flex-wrap max-w-lg mx-auto">
            <button
              type="button"
              onClick={onToggleMute}
              aria-label="Toggle microphone mute"
              className={`min-h-[56px] min-w-[56px] rounded-full flex items-center justify-center transition-colors ${
                session.localMuted
                  ? 'bg-amber-500 text-slate-950'
                  : 'bg-white/15 hover:bg-white/25 text-white'
              }`}
            >
              {session.localMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
            </button>

            {isVideo && (
              <>
                <button
                  type="button"
                  onClick={onToggleVideo}
                  aria-label="Toggle camera"
                  className={`min-h-[56px] min-w-[56px] rounded-full flex items-center justify-center transition-colors ${
                    !session.localVideoEnabled
                      ? 'bg-amber-500 text-slate-950'
                      : 'bg-white/15 hover:bg-white/25 text-white'
                  }`}
                >
                  {session.localVideoEnabled ? (
                    <Video className="w-5 h-5" />
                  ) : (
                    <VideoOff className="w-5 h-5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={onSwitchCamera}
                  aria-label="Switch front and rear camera"
                  className="min-h-[56px] min-w-[56px] rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center"
                >
                  <SwitchCamera className="w-5 h-5" />
                </button>
              </>
            )}

            <button
              type="button"
              onClick={onToggleSpeaker}
              aria-label="Toggle speaker"
              className={`min-h-[56px] min-w-[56px] rounded-full flex items-center justify-center transition-colors ${
                session.speakerOn
                  ? 'bg-emerald-600 text-white'
                  : 'bg-white/15 hover:bg-white/25 text-white'
              }`}
            >
              {session.speakerOn ? <Volume2 className="w-5 h-5" /> : <VolumeX className="w-5 h-5" />}
            </button>

            <button
              type="button"
              onClick={onEnd}
              aria-label="End offline call"
              className="min-h-[56px] min-w-[56px] rounded-full bg-rose-600 hover:bg-rose-700 text-white flex items-center justify-center shadow-lg"
            >
              <PhoneOff className="w-6 h-6" />
            </button>
          </div>
        )}
      </footer>
    </div>
  );
};
