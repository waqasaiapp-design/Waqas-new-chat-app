import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Camera,
  Loader2,
  Lock,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Square,
  Trash2,
  Video,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  formatVideoNoteDuration,
  mapCameraPermissionError,
  normalizeVideoMime,
  pickSupportedVideoNoteMime,
  supportsVideoNoteRecording,
  VIDEO_NOTE_MAX_SECONDS,
} from '../lib/videoNoteUtils';

interface VideoNoteRecorderProps {
  onClose: () => void;
  onSend: (
    blob: Blob,
    durationSec: number,
    mime: string,
    onProgress: (percent: number) => void
  ) => Promise<void>;
  language?: 'en' | 'ur';
}

type RecorderPhase = 'initializing' | 'ready' | 'recording' | 'preview' | 'uploading' | 'error';

const RING_SIZE = 276;
const RING_STROKE = 5;
const RING_RADIUS = (RING_SIZE - RING_STROKE * 2) / 2;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const CANVAS_SIZE = 480;

export const VideoNoteRecorder: React.FC<VideoNoteRecorderProps> = ({
  onClose,
  onSend,
  language = 'en',
}) => {
  const [phase, setPhase] = useState<RecorderPhase>('initializing');
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const [isLocked, setIsLocked] = useState(false);
  const [isSwitchingCamera, setIsSwitchingCamera] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [errorMsg, setErrorMsg] = useState('');
  const [recordedBlob, setRecordedBlob] = useState<Blob | null>(null);
  const [recordedMime, setRecordedMime] = useState('video/webm');
  const [recordedDuration, setRecordedDuration] = useState(0);
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewPlaying, setPreviewPlaying] = useState(true);
  const [previewMuted, setPreviewMuted] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const [swipeHintOffset, setSwipeHintOffset] = useState(0);

  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);

  const cameraStreamRef = useRef<MediaStream | null>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const activeMimeRef = useRef('video/webm');
  const facingModeRef = useRef<'user' | 'environment'>('user');
  const cancelAfterStopRef = useRef(false);
  const mountedRef = useRef(true);

  // Gesture state for press-and-hold + swipe-up-to-lock
  const pointerDownRef = useRef(false);
  const pointerStartYRef = useRef(0);
  const pointerStartTimeRef = useRef(0);
  const lockedRef = useRef(false);

  facingModeRef.current = facingMode;
  lockedRef.current = isLocked;

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopCanvasLoop = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const stopMediaTracks = useCallback((stream: MediaStream | null) => {
    if (!stream) return;
    stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // ignore track stop failures
      }
    });
  }, []);

  const cleanupAllStreams = useCallback(() => {
    stopTimer();
    stopCanvasLoop();
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      cancelAfterStopRef.current = true;
      try {
        recorderRef.current.stop();
      } catch {
        // ignore stop errors on unmount
      }
    }
    recorderRef.current = null;
    stopMediaTracks(cameraStreamRef.current);
    cameraStreamRef.current = null;
    stopMediaTracks(audioStreamRef.current);
    audioStreamRef.current = null;
    recordStreamRef.current = null;
  }, [stopCanvasLoop, stopMediaTracks, stopTimer]);

  const attachLiveVideo = useCallback((stream: MediaStream | null) => {
    const vid = liveVideoRef.current;
    if (!vid) return;
    if (vid.srcObject !== stream) {
      vid.srcObject = stream;
    }
    if (stream) {
      vid.play().catch(() => {});
    }
  }, []);

  const drawCanvasFrame = useCallback(() => {
    const canvas = canvasRef.current;
    const vid = liveVideoRef.current;
    if (canvas && vid && vid.readyState >= 2 && vid.videoWidth > 0 && vid.videoHeight > 0) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const vw = vid.videoWidth;
        const vh = vid.videoHeight;
        const side = Math.min(vw, vh);
        const sx = (vw - side) / 2;
        const sy = (vh - side) / 2;
        ctx.save();
        if (facingModeRef.current === 'user') {
          ctx.translate(CANVAS_SIZE, 0);
          ctx.scale(-1, 1);
        }
        ctx.drawImage(vid, sx, sy, side, side, 0, 0, CANVAS_SIZE, CANVAS_SIZE);
        ctx.restore();
      }
    }
    rafRef.current = window.requestAnimationFrame(drawCanvasFrame);
  }, []);

  const startCameraStream = useCallback(
    async (mode: 'user' | 'environment', needAudio: boolean) => {
      if (!supportsVideoNoteRecording()) {
        throw new Error(
          'Your browser does not support video note recording. Please use the latest Android Chrome or Safari.'
        );
      }

      const constraints: MediaStreamConstraints = {
        video: {
          facingMode: { ideal: mode },
          width: { ideal: 640 },
          height: { ideal: 640 },
        },
        audio: needAudio
          ? {
              echoCancellation: true,
              noiseSuppression: true,
            }
          : false,
      };

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        // Fallback without exact facingMode if device lacks requested camera
        const name = (err as { name?: string })?.name || '';
        if (name === 'OverconstrainedError' || name === 'NotFoundError') {
          stream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: needAudio,
          });
        } else {
          throw err;
        }
      }

      return stream;
    },
    []
  );

  const initializeCamera = useCallback(
    async (targetMode: 'user' | 'environment') => {
      setErrorMsg('');
      setPhase('initializing');
      cleanupAllStreams();
      if (!supportsVideoNoteRecording()) {
        setErrorMsg(
          'Video message recording is not supported in this browser. Try updating Chrome or Safari.'
        );
        setPhase('error');
        return;
      }

      try {
        const combined = await startCameraStream(targetMode, true);
        if (!mountedRef.current) {
          stopMediaTracks(combined);
          return;
        }

        const videoStream = new MediaStream(combined.getVideoTracks());
        const audioStream = new MediaStream(combined.getAudioTracks());
        cameraStreamRef.current = videoStream;
        audioStreamRef.current = audioStream;
        attachLiveVideo(videoStream);

        // Handle unexpected interruption (e.g., another app takes camera)
        const vTrack = videoStream.getVideoTracks()[0];
        if (vTrack) {
          vTrack.onended = () => {
            if (recorderRef.current && recorderRef.current.state === 'recording') {
              recorderRef.current.stop();
            }
          };
        }

        setPhase('ready');
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMsg(mapCameraPermissionError(err));
        setPhase('error');
      }
    },
    [attachLiveVideo, cleanupAllStreams, startCameraStream, stopMediaTracks]
  );

  // Initialize camera on mount & clean up on unmount
  useEffect(() => {
    mountedRef.current = true;
    void initializeCamera('user');
    return () => {
      mountedRef.current = false;
      cleanupAllStreams();
    };
  }, []);

  // Re-attach live stream when returning to ready/recording view
  useEffect(() => {
    if ((phase === 'ready' || phase === 'recording') && cameraStreamRef.current) {
      attachLiveVideo(cameraStreamRef.current);
    }
  }, [attachLiveVideo, phase]);

  // Manage preview ObjectURL lifecycle
  useEffect(() => {
    if (!recordedBlob) {
      setPreviewUrl('');
      return;
    }
    const url = URL.createObjectURL(recordedBlob);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [recordedBlob]);

  // Stop gracefully if user switches away / backgrounds browser mid-recording
  useEffect(() => {
    const onVisibilityChange = () => {
      if (
        document.visibilityState === 'hidden' &&
        recorderRef.current &&
        recorderRef.current.state === 'recording'
      ) {
        stopTimer();
        try {
          recorderRef.current.stop();
        } catch {
          // ignore
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [stopTimer]);

  const stopRecordingInternal = useCallback(
    (cancel: boolean) => {
      stopTimer();
      setSwipeHintOffset(0);
      pointerDownRef.current = false;
      const rec = recorderRef.current;
      if (!rec || rec.state === 'inactive') {
        if (cancel) {
          setRecordedBlob(null);
          setElapsedSec(0);
          setIsLocked(false);
          setPhase('ready');
        }
        return;
      }
      cancelAfterStopRef.current = cancel;
      try {
        rec.stop();
      } catch {
        // ignore stop failure
      }
    },
    [stopTimer]
  );

  const startRecording = useCallback(() => {
    if (phase !== 'ready') return;
    if (!cameraStreamRef.current || !audioStreamRef.current) {
      void initializeCamera(facingModeRef.current);
      return;
    }

    setErrorMsg('');
    setUploadError('');
    setRecordedBlob(null);
    chunksRef.current = [];
    cancelAfterStopRef.current = false;

    // Prefer canvas-backed square stream so mid-recording camera switching stays seamless
    let outputStream: MediaStream;
    const canvas = canvasRef.current;
    if (canvas && typeof canvas.captureStream === 'function') {
      stopCanvasLoop();
      drawCanvasFrame();
      const canvasStream = canvas.captureStream(30);
      outputStream = new MediaStream([
        ...canvasStream.getVideoTracks(),
        ...audioStreamRef.current.getAudioTracks(),
      ]);
    } else {
      outputStream = new MediaStream([
        ...cameraStreamRef.current.getVideoTracks(),
        ...audioStreamRef.current.getAudioTracks(),
      ]);
    }

    recordStreamRef.current = outputStream;
    const chosenMime = pickSupportedVideoNoteMime();
    activeMimeRef.current = chosenMime || 'video/webm';

    let recorder: MediaRecorder;
    try {
      const options: MediaRecorderOptions = chosenMime
        ? { mimeType: chosenMime, videoBitsPerSecond: 1_200_000, audioBitsPerSecond: 64_000 }
        : { videoBitsPerSecond: 1_200_000, audioBitsPerSecond: 64_000 };
      recorder = new MediaRecorder(outputStream, options);
    } catch {
      try {
        recorder = new MediaRecorder(outputStream);
      } catch (err) {
        stopCanvasLoop();
        setErrorMsg(mapCameraPermissionError(err));
        setPhase('error');
        return;
      }
    }

    activeMimeRef.current = recorder.mimeType || chosenMime || 'video/webm';

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunksRef.current.push(ev.data);
      }
    };

    recorder.onstop = () => {
      stopTimer();
      stopCanvasLoop();
      recorderRef.current = null;
      recordStreamRef.current = null;

      if (!mountedRef.current) return;
      if (cancelAfterStopRef.current) {
        cancelAfterStopRef.current = false;
        chunksRef.current = [];
        setElapsedSec(0);
        setIsLocked(false);
        setPhase('ready');
        return;
      }

      const finalMime = normalizeVideoMime(activeMimeRef.current);
      const blob = new Blob(chunksRef.current, { type: finalMime });
      chunksRef.current = [];
      const dur = Math.max(1, Math.min(VIDEO_NOTE_MAX_SECONDS, Math.round((Date.now() - startedAtRef.current) / 1000)));

      if (blob.size < 1024) {
        setErrorMsg('Recording was too short. Hold or tap to record at least 1 second.');
        setElapsedSec(0);
        setIsLocked(false);
        setPhase('ready');
        return;
      }

      // Pause camera hardware once user enters preview so battery & camera LED turn off
      stopMediaTracks(cameraStreamRef.current);
      cameraStreamRef.current = null;
      stopMediaTracks(audioStreamRef.current);
      audioStreamRef.current = null;

      setRecordedBlob(blob);
      setRecordedMime(finalMime);
      setRecordedDuration(dur);
      setPreviewPlaying(true);
      setIsLocked(false);
      setPhase('preview');
    };

    recorderRef.current = recorder;
    startedAtRef.current = Date.now();
    setElapsedSec(0);
    setPhase('recording');

    try {
      recorder.start(250);
    } catch (err) {
      stopCanvasLoop();
      recorderRef.current = null;
      setErrorMsg(mapCameraPermissionError(err));
      setPhase('error');
      return;
    }

    timerRef.current = window.setInterval(() => {
      const secs = (Date.now() - startedAtRef.current) / 1000;
      if (secs >= VIDEO_NOTE_MAX_SECONDS) {
        setElapsedSec(VIDEO_NOTE_MAX_SECONDS);
        stopRecordingInternal(false);
      } else {
        setElapsedSec(secs);
      }
    }, 100);
  }, [drawCanvasFrame, initializeCamera, phase, stopCanvasLoop, stopMediaTracks, stopRecordingInternal, stopTimer]);

  const handleSwitchCamera = useCallback(async () => {
    if (isSwitchingCamera) return;
    if (phase !== 'ready' && phase !== 'recording') return;

    const nextMode: 'user' | 'environment' = facingModeRef.current === 'user' ? 'environment' : 'user';
    setIsSwitchingCamera(true);
    setErrorMsg('');

    try {
      // Request only video track (reuse existing mic track so audio never cuts out!)
      const nextVideoStream = await startCameraStream(nextMode, false);
      const oldVideoStream = cameraStreamRef.current;

      if (!mountedRef.current) {
        stopMediaTracks(nextVideoStream);
        return;
      }

      cameraStreamRef.current = nextVideoStream;
      setFacingMode(nextMode);
      attachLiveVideo(nextVideoStream);
      stopMediaTracks(oldVideoStream);

      const newTrack = nextVideoStream.getVideoTracks()[0];
      if (newTrack) {
        newTrack.onended = () => {
          if (recorderRef.current && recorderRef.current.state === 'recording') {
            recorderRef.current.stop();
          }
        };
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(mapCameraPermissionError(err));
      }
    } finally {
      if (mountedRef.current) setIsSwitchingCamera(false);
    }
  }, [attachLiveVideo, isSwitchingCamera, phase, startCameraStream, stopMediaTracks]);

  const handleRecordPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (phase !== 'ready') return;
    pointerDownRef.current = true;
    pointerStartYRef.current = e.clientY;
    pointerStartTimeRef.current = Date.now();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore on unsupported devices
    }
    startRecording();
  };

  const handleRecordPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!pointerDownRef.current || lockedRef.current) return;
    const dy = e.clientY - pointerStartYRef.current;
    if (dy < 0) {
      setSwipeHintOffset(Math.max(-72, dy));
      if (dy <= -60) {
        setIsLocked(true);
        setSwipeHintOffset(0);
      }
    }
  };

  const handleRecordPointerUp = () => {
    if (!pointerDownRef.current) return;
    pointerDownRef.current = false;
    setSwipeHintOffset(0);
    if (lockedRef.current) return;

    const heldMs = Date.now() - pointerStartTimeRef.current;
    // Quick tap (< 350ms) locks recording hands-free; long press releases straight to preview!
    if (heldMs < 350) {
      setIsLocked(true);
    } else {
      stopRecordingInternal(false);
    }
  };

  const handleRetake = () => {
    setRecordedBlob(null);
    setUploadError('');
    setElapsedSec(0);
    setIsLocked(false);
    void initializeCamera(facingModeRef.current);
  };

  const handleSendRecording = async () => {
    if (!recordedBlob || phase === 'uploading') return;
    setUploadError('');
    setUploadPercent(0);
    setPhase('uploading');
    try {
      await onSend(recordedBlob, recordedDuration, recordedMime, (pct) => {
        if (mountedRef.current) setUploadPercent(pct);
      });
      if (mountedRef.current) {
        cleanupAllStreams();
        onClose();
      }
    } catch (err) {
      if (mountedRef.current) {
        setUploadError(
          err instanceof Error ? err.message : 'Failed to upload video message. Please retry.'
        );
        setPhase('preview');
      }
    }
  };

  const progressRatio =
    phase === 'recording'
      ? Math.min(1, elapsedSec / VIDEO_NOTE_MAX_SECONDS)
      : phase === 'uploading'
        ? Math.min(1, uploadPercent / 100)
        : 0;
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - progressRatio);

  const isPreviewMode = phase === 'preview' || phase === 'uploading';

  return (
    <div
      className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex flex-col items-center justify-between p-5 text-white"
      role="dialog"
      aria-modal="true"
      aria-label="Record video message"
    >
      {/* Hidden square canvas used for seamless mid-recording camera switching */}
      <canvas ref={canvasRef} width={CANVAS_SIZE} height={CANVAS_SIZE} className="hidden" />

      {/* Top Header */}
      <div className="w-full max-w-md flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Video className="w-5 h-5 text-[#00A884]" />
          <span className="font-semibold text-sm">
            {language === 'ur' ? 'ویڈیو میسج (Video Note)' : 'Video Message'}
          </span>
          {phase === 'recording' && (
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-rose-600/90 text-[11px] font-semibold tabular-nums">
              <span className="w-2 h-2 rounded-full bg-white animate-pulse" />
              {formatVideoNoteDuration(elapsedSec)} / 1:00
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={phase === 'uploading'}
          onClick={() => {
            cleanupAllStreams();
            onClose();
          }}
          className="p-2 rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-40"
          aria-label="Close video note recorder"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* Center Circular Camera / Preview Frame */}
      <div className="flex flex-col items-center gap-4 my-auto">
        <div className="relative" style={{ width: RING_SIZE, height: RING_SIZE }}>
          {/* Progress Ring */}
          <svg
            width={RING_SIZE}
            height={RING_SIZE}
            className="absolute inset-0 -rotate-90 pointer-events-none z-10"
          >
            <circle
              cx={RING_SIZE / 2}
              cy={RING_SIZE / 2}
              r={RING_RADIUS}
              fill="none"
              stroke="rgba(255,255,255,0.22)"
              strokeWidth={RING_STROKE}
            />
            {progressRatio > 0 && (
              <circle
                cx={RING_SIZE / 2}
                cy={RING_SIZE / 2}
                r={RING_RADIUS}
                fill="none"
                stroke={phase === 'uploading' ? '#10B981' : '#EF4444'}
                strokeWidth={RING_STROKE}
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={strokeDashoffset}
                strokeLinecap="round"
                className="transition-[stroke-dashoffset] duration-100"
              />
            )}
          </svg>

          {/* Circular Video Area */}
          <div className="absolute inset-[8px] rounded-full overflow-hidden bg-[#111B21] flex items-center justify-center shadow-2xl">
            {phase === 'error' ? (
              <div className="p-6 text-center flex flex-col items-center gap-2.5">
                <AlertCircle className="w-8 h-8 text-rose-400" />
                <p className="text-xs text-slate-200 leading-relaxed">{errorMsg}</p>
                <button
                  type="button"
                  onClick={() => initializeCamera(facingMode)}
                  className="px-3.5 py-1.5 rounded-full bg-[#00A884] text-white text-xs font-semibold"
                >
                  Retry
                </button>
              </div>
            ) : isPreviewMode && previewUrl ? (
              <>
                <video
                  ref={previewVideoRef}
                  src={previewUrl}
                  autoPlay
                  loop
                  muted={previewMuted}
                  playsInline
                  onPlay={() => setPreviewPlaying(true)}
                  onPause={() => setPreviewPlaying(false)}
                  onClick={() => {
                    const vid = previewVideoRef.current;
                    if (!vid) return;
                    if (vid.paused) vid.play().catch(() => {});
                    else vid.pause();
                  }}
                  className="w-full h-full object-cover cursor-pointer"
                />
                {phase === 'uploading' && (
                  <div className="absolute inset-0 bg-black/55 flex flex-col items-center justify-center gap-2">
                    <Loader2 className="w-8 h-8 animate-spin text-[#00A884]" />
                    <span className="text-xs font-semibold">Sending {uploadPercent}%</span>
                  </div>
                )}
              </>
            ) : (
              <>
                <video
                  ref={liveVideoRef}
                  autoPlay
                  muted
                  playsInline
                  className={`w-full h-full object-cover ${facingMode === 'user' ? '-scale-x-100' : ''}`}
                />
                {phase === 'initializing' && (
                  <div className="absolute inset-0 bg-black/60 flex flex-col items-center justify-center gap-2">
                    <Loader2 className="w-7 h-7 animate-spin text-[#00A884]" />
                    <span className="text-xs text-slate-200">Opening camera...</span>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Locked badge */}
          {phase === 'recording' && isLocked && (
            <div className="absolute -top-3 left-1/2 -translate-x-1/2 z-20 px-2.5 py-1 rounded-full bg-[#00A884] text-[11px] font-semibold flex items-center gap-1 shadow-md">
              <Lock className="w-3 h-3" />
              <span>Locked</span>
            </div>
          )}

          {/* Duration pill in preview */}
          {isPreviewMode && (
            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-black/65 text-[11px] font-semibold">
              <button
                type="button"
                onClick={() => {
                  const vid = previewVideoRef.current;
                  if (!vid) return;
                  if (vid.paused) vid.play().catch(() => {});
                  else vid.pause();
                }}
                aria-label={previewPlaying ? 'Pause preview' : 'Play preview'}
              >
                {previewPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              </button>
              <span className="tabular-nums">{formatVideoNoteDuration(recordedDuration)}</span>
              <button
                type="button"
                onClick={() => setPreviewMuted((m) => !m)}
                aria-label={previewMuted ? 'Unmute preview' : 'Mute preview'}
              >
                {previewMuted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
              </button>
            </div>
          )}
        </div>

        {/* Inline non-fatal warning or upload error */}
        {(errorMsg && phase !== 'error') || uploadError ? (
          <div className="max-w-xs px-3 py-2 rounded-xl bg-rose-950/80 border border-rose-500/40 text-xs text-rose-100 text-center">
            {uploadError || errorMsg}
          </div>
        ) : (
          <p className="text-xs text-slate-300 text-center">
            {phase === 'ready'
              ? 'Hold to record, swipe up to lock, or tap once (max 60s)'
              : phase === 'recording'
                ? isLocked
                  ? 'Recording hands-free · Tap stop to preview'
                  : 'Slide up to lock · Release to preview'
                : phase === 'preview'
                  ? 'Preview your video note before sending'
                  : phase === 'uploading'
                    ? 'Uploading securely...'
                    : ''}
          </p>
        )}
      </div>

      {/* Bottom Controls */}
      <div className="w-full max-w-md flex items-center justify-center gap-6 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        {isPreviewMode ? (
          <>
            <button
              type="button"
              disabled={phase === 'uploading'}
              onClick={handleRetake}
              className="flex flex-col items-center gap-1 text-xs text-slate-300 hover:text-white disabled:opacity-40"
            >
              <span className="w-12 h-12 rounded-full bg-white/15 hover:bg-white/25 flex items-center justify-center">
                <RotateCcw className="w-5 h-5" />
              </span>
              <span>Retake</span>
            </button>

            <button
              type="button"
              disabled={phase === 'uploading'}
              onClick={handleSendRecording}
              className="flex flex-col items-center gap-1 text-xs font-semibold text-white disabled:opacity-60"
            >
              <span className="w-14 h-14 rounded-full bg-[#00A884] hover:bg-[#009675] flex items-center justify-center shadow-lg">
                {uploadError ? <RefreshCw className="w-6 h-6" /> : <Send className="w-6 h-6" />}
              </span>
              <span>{uploadError ? 'Retry Send' : 'Send'}</span>
            </button>
          </>
        ) : (
          <>
            {/* Cancel */}
            <button
              type="button"
              onClick={() => {
                if (phase === 'recording') {
                  stopRecordingInternal(true);
                } else {
                  cleanupAllStreams();
                  onClose();
                }
              }}
              className="w-12 h-12 rounded-full bg-white/12 hover:bg-rose-600/80 flex items-center justify-center transition-colors"
              title="Cancel"
              aria-label="Cancel video message"
            >
              <Trash2 className="w-5 h-5" />
            </button>

            {/* Primary Record / Stop Trigger with swipe-up-to-lock */}
            <div className="relative flex flex-col items-center">
              {phase === 'recording' && !isLocked && (
                <div
                  className="absolute -top-12 flex flex-col items-center text-[10px] text-emerald-300 pointer-events-none transition-transform"
                  style={{ transform: `translateY(${swipeHintOffset * 0.35}px)` }}
                >
                  <Lock className="w-4 h-4" />
                  <span>Lock</span>
                </div>
              )}

              {phase === 'recording' && isLocked ? (
                <button
                  type="button"
                  onClick={() => stopRecordingInternal(false)}
                  className="w-16 h-16 rounded-full bg-rose-600 hover:bg-rose-700 border-4 border-white flex items-center justify-center shadow-lg"
                  title="Stop & preview"
                  aria-label="Stop and preview video message"
                >
                  <Square className="w-6 h-6 fill-white text-white" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={phase !== 'ready' && phase !== 'recording'}
                  onPointerDown={handleRecordPointerDown}
                  onPointerMove={handleRecordPointerMove}
                  onPointerUp={handleRecordPointerUp}
                  onPointerCancel={handleRecordPointerUp}
                  className={`w-16 h-16 rounded-full border-4 border-white flex items-center justify-center shadow-lg touch-none transition-transform ${
                    phase === 'recording' ? 'bg-rose-600 scale-110' : 'bg-[#00A884] hover:bg-[#009675]'
                  } disabled:opacity-40`}
                  title="Record video note"
                  aria-label="Record video note"
                >
                  <div
                    className={`${
                      phase === 'recording'
                        ? 'w-5 h-5 rounded-sm bg-white'
                        : 'w-5 h-5 rounded-full bg-rose-500'
                    }`}
                  />
                </button>
              )}
            </div>

            {/* Switch Front / Back Camera (works before AND during recording!) */}
            <button
              type="button"
              disabled={isSwitchingCamera || (phase !== 'ready' && phase !== 'recording')}
              onClick={handleSwitchCamera}
              className="w-12 h-12 rounded-full bg-white/12 hover:bg-white/25 disabled:opacity-40 flex items-center justify-center transition-colors"
              title={facingMode === 'user' ? 'Switch to back camera' : 'Switch to front camera'}
              aria-label="Switch camera"
            >
              <Camera className={`w-5 h-5 ${isSwitchingCamera ? 'animate-spin' : ''}`} />
            </button>
          </>
        )}
      </div>
    </div>
  );
};
