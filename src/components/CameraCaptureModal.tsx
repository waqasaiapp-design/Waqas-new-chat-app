import React, { useEffect, useRef, useState } from 'react';
import { Camera, RefreshCw, Send, Upload, X } from 'lucide-react';

interface CameraCaptureModalProps {
  onClose: () => void;
  onCaptureFile: (file: File) => void;
}

export const CameraCaptureModal: React.FC<CameraCaptureModalProps> = ({
  onClose,
  onCaptureFile,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [capturedUrl, setCapturedUrl] = useState<string>('');
  const [capturedBlob, setCapturedBlob] = useState<Blob | null>(null);
  const [cameraError, setCameraError] = useState<string>('');

  const stopStream = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((tr) => tr.stop());
      streamRef.current = null;
    }
  };

  useEffect(() => {
    let cancelled = false;
    setCameraError('');

    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('Live camera preview is unavailable here. Use the device camera option below.');
      return;
    }

    navigator.mediaDevices
      .getUserMedia({
        video: { facingMode: { ideal: facingMode } },
        audio: false,
      })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((tr) => tr.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCameraError('Camera permission denied or no camera found. You can still choose or take a photo below.');
        }
      });

    return () => {
      cancelled = true;
      stopStream();
    };
  }, [facingMode]);

  useEffect(() => {
    return () => {
      if (capturedUrl) URL.revokeObjectURL(capturedUrl);
      stopStream();
    };
  }, [capturedUrl]);

  const handleSnap = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        if (capturedUrl) URL.revokeObjectURL(capturedUrl);
        setCapturedBlob(blob);
        setCapturedUrl(URL.createObjectURL(blob));
      },
      'image/jpeg',
      0.9
    );
  };

  const handleSendCaptured = () => {
    if (!capturedBlob) return;
    const file = new File([capturedBlob], `camera-${Date.now()}.jpg`, {
      type: 'image/jpeg',
    });
    stopStream();
    onCaptureFile(file);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/85 flex flex-col items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl bg-[#111B21] text-white border border-slate-800 overflow-hidden shadow-2xl">
        <div className="px-4 py-3 flex items-center justify-between border-b border-slate-800">
          <div className="flex items-center gap-2">
            <Camera className="w-4 h-4 text-[#00A884]" />
            <span className="text-sm font-semibold">Camera</span>
          </div>
          <button
            type="button"
            onClick={() => {
              stopStream();
              onClose();
            }}
            className="p-2 rounded-lg hover:bg-slate-800 text-slate-300"
            aria-label="Close camera"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="relative bg-black aspect-[4/3] flex items-center justify-center overflow-hidden">
          {capturedUrl ? (
            <img
              src={capturedUrl}
              alt="Captured preview"
              referrerPolicy="no-referrer"
              className="w-full h-full object-contain"
            />
          ) : cameraError ? (
            <div className="p-6 text-center space-y-3">
              <p className="text-xs text-slate-300">{cameraError}</p>
              <label className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#00A884] text-white text-xs font-semibold cursor-pointer">
                <Upload className="w-4 h-4" />
                <span>Open Device Camera / Photo</span>
                <input
                  type="file"
                  accept="image/*,video/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) {
                      onCaptureFile(f);
                      onClose();
                    }
                  }}
                />
              </label>
            </div>
          ) : (
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className="w-full h-full object-cover"
            />
          )}
        </div>

        <div className="px-4 py-3 flex items-center justify-between gap-2 bg-[#182229]">
          {capturedUrl ? (
            <>
              <button
                type="button"
                onClick={() => {
                  URL.revokeObjectURL(capturedUrl);
                  setCapturedUrl('');
                  setCapturedBlob(null);
                }}
                className="px-4 py-2 rounded-xl border border-slate-700 text-xs font-medium"
              >
                Retake
              </button>
              <button
                type="button"
                onClick={handleSendCaptured}
                className="px-5 py-2 rounded-xl bg-[#00A884] hover:bg-[#009675] text-white text-xs font-semibold flex items-center gap-1.5"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Send Photo</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() =>
                  setFacingMode((m) => (m === 'environment' ? 'user' : 'environment'))
                }
                className="p-2.5 rounded-xl border border-slate-700 hover:bg-slate-800 text-slate-200"
                title="Switch Camera"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
              <button
                type="button"
                disabled={Boolean(cameraError)}
                onClick={handleSnap}
                className="w-12 h-12 rounded-full bg-white text-slate-900 border-4 border-[#00A884] disabled:opacity-40 flex items-center justify-center"
                title="Take Photo"
              >
                <Camera className="w-5 h-5" />
              </button>
              <label
                className="p-2.5 rounded-xl border border-slate-700 hover:bg-slate-800 text-slate-200 cursor-pointer"
                title="Choose from device camera"
              >
                <Upload className="w-4 h-4" />
                <input
                  type="file"
                  accept="image/*,video/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) {
                      onCaptureFile(f);
                      onClose();
                    }
                  }}
                />
              </label>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
