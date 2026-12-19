import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { formatVideoNoteDuration, videoNotePosterUrl } from '../lib/videoNoteUtils';

interface VideoNoteBubbleProps {
  mediaUrl: string;
  durationSec?: number;
  isMine: boolean;
}

const SIZE = 216;
const STROKE = 3.5;
const RADIUS = (SIZE - STROKE * 2) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export const VideoNoteBubble: React.FC<VideoNoteBubbleProps> = ({
  mediaUrl,
  durationSec,
  isMine,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [isEnded, setIsEnded] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [progress, setProgress] = useState(0);
  const [resolvedDuration, setResolvedDuration] = useState(durationSec || 0);
  const [retryNonce, setRetryNonce] = useState(0);

  const poster = videoNotePosterUrl(mediaUrl);

  // Sync incoming duration prop
  useEffect(() => {
    if (typeof durationSec === 'number' && durationSec > 0) {
      setResolvedDuration(durationSec);
    }
  }, [durationSec]);

  // Auto-play received video notes muted when scrolled into view, pause when scrolled away
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        const vid = videoRef.current;
        if (!vid || hasError) return;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.65) {
          if (!isMine && vid.paused && !isEnded) {
            vid.muted = true;
            setIsMuted(true);
            vid.play().catch(() => {
              // Browser blocked autoplay; user can tap to play
            });
          }
        } else if (!vid.paused) {
          vid.pause();
        }
      },
      { threshold: [0, 0.65] }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [hasError, isEnded, isMine, retryNonce]);

  const handleCircleTap = () => {
    const vid = videoRef.current;
    if (!vid || hasError) return;

    if (isEnded) {
      vid.currentTime = 0;
      vid.muted = false;
      setIsMuted(false);
      setIsEnded(false);
      vid.play().catch(() => {});
      return;
    }

    if (vid.paused) {
      vid.muted = false;
      setIsMuted(false);
      vid.play().catch(() => {});
      return;
    }

    // If auto-playing muted, first tap enables sound (WhatsApp behavior)
    if (vid.muted) {
      vid.muted = false;
      setIsMuted(false);
      return;
    }

    vid.pause();
  };

  const handleToggleMute = (e: React.MouseEvent) => {
    e.stopPropagation();
    const vid = videoRef.current;
    if (!vid) return;
    const next = !vid.muted;
    vid.muted = next;
    setIsMuted(next);
  };

  const handleReplay = (e: React.MouseEvent) => {
    e.stopPropagation();
    const vid = videoRef.current;
    if (!vid) return;
    vid.currentTime = 0;
    vid.muted = false;
    setIsMuted(false);
    setIsEnded(false);
    setProgress(0);
    vid.play().catch(() => {});
  };

  const handleRetry = (e: React.MouseEvent) => {
    e.stopPropagation();
    setHasError(false);
    setIsLoading(true);
    setIsEnded(false);
    setProgress(0);
    setRetryNonce((n) => n + 1);
  };

  const dashOffset = CIRCUMFERENCE * (1 - Math.min(1, Math.max(0, progress)));

  return (
    <div
      ref={containerRef}
      className="relative mx-auto my-1 select-none"
      style={{ width: SIZE, height: SIZE }}
    >
      {/* Circular Progress Ring */}
      <svg
        width={SIZE}
        height={SIZE}
        className="absolute inset-0 -rotate-90 pointer-events-none z-10"
      >
        <circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={RADIUS}
          fill="none"
          stroke={isMine ? 'rgba(0,168,132,0.28)' : 'rgba(100,116,139,0.28)'}
          strokeWidth={STROKE}
        />
        <circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={RADIUS}
          fill="none"
          stroke="#00A884"
          strokeWidth={STROKE}
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
        />
      </svg>

      {/* Circular Video Viewport */}
      <div
        onClick={handleCircleTap}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleCircleTap();
          }
        }}
        aria-label={isPlaying ? (isMuted ? 'Unmute video note' : 'Pause video note') : 'Play video note'}
        className="absolute inset-[6px] rounded-full overflow-hidden bg-slate-900 flex items-center justify-center shadow-md cursor-pointer"
      >
        {hasError ? (
          <div className="p-4 text-center flex flex-col items-center gap-2 text-white">
            <AlertCircle className="w-6 h-6 text-amber-400" />
            <p className="text-[10px] leading-snug text-slate-200">
              Could not play video note.
            </p>
            <button
              type="button"
              onClick={handleRetry}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#00A884] hover:bg-[#009675] text-[10px] font-semibold"
            >
              <RotateCcw className="w-3 h-3" />
              Retry
            </button>
          </div>
        ) : (
          <>
            <video
              key={`${mediaUrl}_${retryNonce}`}
              ref={videoRef}
              src={mediaUrl}
              poster={poster || undefined}
              muted={isMuted}
              playsInline
              preload="metadata"
              onLoadedMetadata={(e) => {
                const dur = e.currentTarget.duration;
                if (Number.isFinite(dur) && dur > 0) setResolvedDuration(dur);
              }}
              onLoadedData={() => {
                setIsLoading(false);
                setHasError(false);
              }}
              onCanPlay={() => {
                setIsLoading(false);
                setHasError(false);
              }}
              onWaiting={() => setIsLoading(true)}
              onPlaying={() => {
                setIsLoading(false);
                setIsPlaying(true);
                setIsEnded(false);
              }}
              onPause={() => setIsPlaying(false)}
              onTimeUpdate={(e) => {
                const vid = e.currentTarget;
                if (vid.duration > 0) setProgress(vid.currentTime / vid.duration);
              }}
              onEnded={() => {
                setIsPlaying(false);
                setIsEnded(true);
                setProgress(1);
              }}
              onError={() => {
                setIsLoading(false);
                setHasError(true);
              }}
              className="w-full h-full object-cover"
            />

            {/* Loading spinner */}
            {isLoading && (
              <div className="absolute inset-0 bg-black/30 flex items-center justify-center pointer-events-none">
                <Loader2 className="w-6 h-6 animate-spin text-white" />
              </div>
            )}

            {/* Center Play / Replay indicator when paused or ended */}
            {!isLoading && (!isPlaying || isEnded) && (
              <div className="absolute inset-0 bg-black/25 flex items-center justify-center pointer-events-none">
                <span className="w-11 h-11 rounded-full bg-black/55 text-white flex items-center justify-center">
                  {isEnded ? (
                    <RotateCcw className="w-5 h-5" />
                  ) : (
                    <Play className="w-5 h-5 ml-0.5 fill-white" />
                  )}
                </span>
              </div>
            )}
          </>
        )}
      </div>

      {/* Bottom overlay pill: Mute/Unmute, Duration & Replay */}
      {!hasError && (
        <div className="absolute bottom-2 left-1/2 -translate-x-1/2 z-20 flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-black/65 text-white text-[10px] font-semibold backdrop-blur-xs">
          <button
            type="button"
            onClick={handleToggleMute}
            className="p-0.5 hover:text-emerald-300"
            aria-label={isMuted ? 'Unmute video note' : 'Mute video note'}
          >
            {isMuted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
          </button>
          <span className="tabular-nums">{formatVideoNoteDuration(resolvedDuration)}</span>
          {isEnded ? (
            <button
              type="button"
              onClick={handleReplay}
              className="p-0.5 hover:text-emerald-300"
              aria-label="Replay video note"
            >
              <RotateCcw className="w-3 h-3" />
            </button>
          ) : isPlaying ? (
            <Pause className="w-3 h-3 opacity-80" />
          ) : null}
        </div>
      )}
    </div>
  );
};
