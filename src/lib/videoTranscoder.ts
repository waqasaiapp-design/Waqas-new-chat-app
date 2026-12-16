import { VideoFormatInspection } from '../types/videoPlayer';

export type ConversionQualityPreset = 'original' | '1080p' | '720p' | '480p';
export type ConversionOutputFormat = 'webm-vp9' | 'webm-vp8' | 'mp4';

export interface ConversionCapabilities {
  available: boolean;
  supportedFormats: Array<{
    id: ConversionOutputFormat;
    label: string;
    mimeType: string;
    extension: string;
  }>;
  hasWebCodecs: boolean;
  limitationNote: string;
}

export function getConversionCapabilities(): ConversionCapabilities {
  const hasRecorder = typeof MediaRecorder !== 'undefined';
  const hasWebCodecs =
    typeof window !== 'undefined' &&
    'VideoDecoder' in window &&
    'VideoEncoder' in window;

  const formats: ConversionCapabilities['supportedFormats'] = [];
  if (hasRecorder && typeof MediaRecorder.isTypeSupported === 'function') {
    if (MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')) {
      formats.push({
        id: 'webm-vp9',
        label: 'WebM (VP9 + Opus)',
        mimeType: 'video/webm;codecs=vp9,opus',
        extension: 'webm',
      });
    }
    if (MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')) {
      formats.push({
        id: 'webm-vp8',
        label: 'WebM (VP8 + Opus)',
        mimeType: 'video/webm;codecs=vp8,opus',
        extension: 'webm',
      });
    }
    if (MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42E01E,mp4a.40.2') || MediaRecorder.isTypeSupported('video/mp4')) {
      const mime = MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.42E01E,mp4a.40.2')
        ? 'video/mp4;codecs=avc1.42E01E,mp4a.40.2'
        : 'video/mp4';
      formats.push({
        id: 'mp4',
        label: 'MP4 (Browser Native)',
        mimeType: mime,
        extension: 'mp4',
      });
    }
  }

  return {
    available: formats.length > 0,
    supportedFormats: formats,
    hasWebCodecs,
    limitationNote: formats.length > 0
      ? 'Client-side conversion runs 100% locally on your device using your browser decoder + MediaRecorder. Videos whose codecs your browser cannot decode at all (such as proprietary WMV/FLV or Dolby AC-3 without a system decoder) cannot be re-encoded in-browser without an external desktop FFmpeg tool.'
      : 'This browser does not expose MediaRecorder video encoding APIs, so in-browser conversion is unavailable.',
  };
}

function resolveTargetDimensions(
  srcW: number,
  srcH: number,
  preset: ConversionQualityPreset
): { width: number; height: number; bitrate: number } {
  const safeW = Math.max(320, srcW || 1280);
  const safeH = Math.max(240, srcH || 720);
  if (preset === 'original') {
    return {
      width: safeW - (safeW % 2),
      height: safeH - (safeH % 2),
      bitrate: safeH >= 1080 ? 5_000_000 : 2_800_000,
    };
  }
  const maxHeight = preset === '1080p' ? 1080 : preset === '720p' ? 720 : 480;
  const scale = safeH > maxHeight ? maxHeight / safeH : 1;
  const w = Math.max(2, Math.round((safeW * scale) / 2) * 2);
  const h = Math.max(2, Math.round((safeH * scale) / 2) * 2);
  const bitrate = preset === '1080p' ? 4_500_000 : preset === '720p' ? 2_500_000 : 1_200_000;
  return { width: w, height: h, bitrate };
}

/**
 * Genuine client-side re-encoder for browser-decodable videos.
 * Never fakes conversion by renaming; streams frames via canvas + MediaRecorder
 * and aborts honestly if the source codec cannot be decoded by the browser.
 */
export async function convertPlayableVideoLocally(params: {
  sourceUrl: string;
  sourceFileName: string;
  inspection: VideoFormatInspection | null;
  format: ConversionOutputFormat;
  quality: ConversionQualityPreset;
  onProgress: (pct: number, statusText: string) => void;
  signal?: AbortSignal;
}): Promise<{ file: File; mimeType: string }> {
  const caps = getConversionCapabilities();
  const chosenFmt = caps.supportedFormats.find((f) => f.id === params.format);
  if (!caps.available || !chosenFmt) {
    throw new Error('Selected output format encoder is not supported by this browser.');
  }

  if (
    params.inspection &&
    params.inspection.status === 'unsupported'
  ) {
    throw new Error(
      `Cannot convert locally: ${params.inspection.reason} Your browser lacks the required input codec decoder.`
    );
  }

  const video = document.createElement('video');
  video.muted = false;
  video.playsInline = true;
  video.preload = 'auto';
  if (params.sourceUrl.startsWith('http')) {
    video.crossOrigin = 'anonymous';
  }
  video.src = params.sourceUrl;

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new Error('Conversion canceled by user.'));
    params.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = window.setTimeout(() => {
      reject(
        new Error(
          'Browser could not decode the input video stream within timeout. Unsupported codec or corrupted header.'
        )
      );
    }, 10000);

    video.onloadedmetadata = () => {
      window.clearTimeout(timer);
      if (video.videoWidth === 0 || video.videoHeight === 0 || !Number.isFinite(video.duration) || video.duration <= 0) {
        reject(
          new Error(
            'No decodable video track detected in this file. Browser-side conversion requires a decodable input video stream.'
          )
        );
        return;
      }
      resolve();
    };
    video.onerror = () => {
      window.clearTimeout(timer);
      reject(
        new Error(
          `Browser cannot decode this video format (${params.inspection?.detectedVideoCodec || 'unknown codec'}), so local in-browser conversion is not possible.`
        )
      );
    };
  });

  if (video.duration > 20 * 60) {
    video.removeAttribute('src');
    video.load();
    throw new Error(
      'Video exceeds 20 minutes. To avoid device overheating and browser memory exhaustion, long files should be converted using a native desktop converter.'
    );
  }

  const { width, height, bitrate } = resolveTargetDimensions(
    video.videoWidth,
    video.videoHeight,
    params.quality
  );

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D rendering canvas for conversion.');
  }

  const canvasStream = canvas.captureStream(30);
  let audioCtx: AudioContext | null = null;
  try {
    audioCtx = new AudioContext();
    const srcNode = audioCtx.createMediaElementSource(video);
    const destNode = audioCtx.createMediaStreamDestination();
    srcNode.connect(destNode);
    destNode.stream.getAudioTracks().forEach((track) => canvasStream.addTrack(track));
  } catch {
    // Video has no audio track or cross-origin restrictions prevent WebAudio capture
  }

  const chunks: BlobPart[] = [];
  const recorder = new MediaRecorder(canvasStream, {
    mimeType: chosenFmt.mimeType,
    videoBitsPerSecond: bitrate,
  });

  return new Promise<{ file: File; mimeType: string }>((resolve, reject) => {
    let stopped = false;
    let rafId = 0;

    const cleanup = () => {
      if (rafId) cancelAnimationFrame(rafId);
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // ignore
      }
      canvasStream.getTracks().forEach((t) => t.stop());
      audioCtx?.close().catch(() => {});
    };

    const onAbort = () => {
      if (stopped) return;
      stopped = true;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {
        // ignore
      }
      cleanup();
      reject(new Error('Conversion canceled.'));
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    recorder.ondataavailable = (evt) => {
      if (evt.data && evt.data.size > 0) {
        chunks.push(evt.data);
      }
    };

    recorder.onerror = () => {
      if (stopped) return;
      stopped = true;
      cleanup();
      reject(new Error('MediaRecorder encoding failed on this device.'));
    };

    recorder.onstop = () => {
      if (stopped) return;
      stopped = true;
      cleanup();
      const blob = new Blob(chunks, { type: chosenFmt.mimeType });
      if (blob.size <= 0) {
        reject(new Error('Encoded output file was empty.'));
        return;
      }
      const baseName = params.sourceFileName.replace(/\.[^.]+$/, '') || 'converted_video';
      const outName = `${baseName}_${params.quality}.${chosenFmt.extension}`;
      const outFile = new File([blob], outName, { type: chosenFmt.mimeType });
      params.onProgress(100, 'Conversion complete');
      resolve({ file: outFile, mimeType: chosenFmt.mimeType });
    };

    const renderFrame = () => {
      if (stopped || video.paused || video.ended) return;
      ctx.drawImage(video, 0, 0, width, height);
      const pct = video.duration > 0 ? Math.min(99, Math.round((video.currentTime / video.duration) * 100)) : 0;
      params.onProgress(pct, `Encoding ${width}x${height} (${pct}%)...`);
      rafId = requestAnimationFrame(renderFrame);
    };

    video.onended = () => {
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
    };

    recorder.start(1000);
    params.onProgress(1, `Starting ${chosenFmt.label} encoding...`);
    video
      .play()
      .then(() => {
        renderFrame();
      })
      .catch((err) => {
        if (!stopped) {
          stopped = true;
          try {
            if (recorder.state !== 'inactive') recorder.stop();
          } catch {
            // ignore
          }
          cleanup();
          reject(
            new Error(
              `Could not start playback stream for conversion: ${
                err instanceof Error ? err.message : String(err)
              }`
            )
          );
        }
      });
  });
}
