import { SubtitleCue, SubtitleTrackItem } from '../types/videoPlayer';
import { getExtensionFromName } from './videoCodecUtils';

const UNSUPPORTED_SUBTITLE_EXTS = new Set(['ass', 'ssa', 'sub', 'idx', 'sup', 'smi', 'rt']);

function parseTimecodeToSeconds(raw: string): number | null {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const s = Number(parts[1]);
    if (Number.isFinite(m) && Number.isFinite(s)) return m * 60 + s;
    return null;
  }
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const s = Number(parts[2]);
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
      return h * 3600 + m * 60 + s;
    }
    return null;
  }
  return null;
}

function sanitizeCueText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, '')
    .replace(/\{\\[^}]+\}/g, '')
    .trim();
}

export function parseSrtSubtitles(rawText: string): SubtitleCue[] {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  blocks.forEach((block, idx) => {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (lines.length < 2) return;

    const timingIdx = lines[0].includes('-->') ? 0 : lines[1]?.includes('-->') ? 1 : -1;
    if (timingIdx === -1) return;

    const timingLine = lines[timingIdx];
    const [rawStart, rawEndPart] = timingLine.split('-->');
    if (!rawStart || !rawEndPart) return;
    const rawEnd = rawEndPart.trim().split(/\s+/)[0];
    const startSec = parseTimecodeToSeconds(rawStart);
    const endSec = parseTimecodeToSeconds(rawEnd);
    if (startSec === null || endSec === null || endSec <= startSec) return;

    const text = sanitizeCueText(lines.slice(timingIdx + 1).join('\n'));
    if (!text) return;

    cues.push({
      id: `srt_${idx}_${startSec}`,
      startSec,
      endSec,
      text,
    });
  });

  return cues;
}

export function parseVttSubtitles(rawText: string): SubtitleCue[] {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  blocks.forEach((block, idx) => {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);
    if (lines.length === 0) return;
    if (lines[0].startsWith('WEBVTT') || lines[0].startsWith('NOTE') || lines[0].startsWith('STYLE')) {
      return;
    }

    const timingIdx = lines[0].includes('-->') ? 0 : lines[1]?.includes('-->') ? 1 : -1;
    if (timingIdx === -1) return;

    const timingLine = lines[timingIdx];
    const [rawStart, rawEndPart] = timingLine.split('-->');
    if (!rawStart || !rawEndPart) return;
    const rawEnd = rawEndPart.trim().split(/\s+/)[0];
    const startSec = parseTimecodeToSeconds(rawStart);
    const endSec = parseTimecodeToSeconds(rawEnd);
    if (startSec === null || endSec === null || endSec <= startSec) return;

    const text = sanitizeCueText(lines.slice(timingIdx + 1).join('\n'));
    if (!text) return;

    cues.push({
      id: `vtt_${idx}_${startSec}`,
      startSec,
      endSec,
      text,
    });
  });

  return cues;
}

export async function parseExternalSubtitleFile(file: File): Promise<SubtitleTrackItem> {
  const ext = getExtensionFromName(file.name);
  const id = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  if (UNSUPPORTED_SUBTITLE_EXTS.has(ext)) {
    return {
      id,
      label: file.name,
      language: 'und',
      format: 'unsupported',
      source: 'external',
      cues: [],
      errorReason: `.${ext.toUpperCase()} subtitle styling/bitmap tracks are not supported natively. Please convert or select an .SRT or .VTT subtitle file.`,
    };
  }

  if (ext !== 'srt' && ext !== 'vtt') {
    return {
      id,
      label: file.name,
      language: 'und',
      format: 'unsupported',
      source: 'external',
      cues: [],
      errorReason: `Unsupported subtitle extension (.${ext || 'unknown'}). Supported subtitle formats are .SRT and .VTT.`,
    };
  }

  const rawText = await file.text();
  const cues = ext === 'srt' ? parseSrtSubtitles(rawText) : parseVttSubtitles(rawText);

  if (cues.length === 0) {
    return {
      id,
      label: file.name,
      language: 'und',
      format: 'unsupported',
      source: 'external',
      cues: [],
      errorReason: 'No valid timed subtitle cues were found inside this file.',
    };
  }

  // Infer language tag from filename like movie.ur.srt or movie.en.vtt
  const parts = file.name.split('.');
  const guessedLang =
    parts.length >= 3 && /^[a-z]{2,3}$/i.test(parts[parts.length - 2])
      ? parts[parts.length - 2].toLowerCase()
      : 'external';

  return {
    id,
    label: file.name.replace(/\.(srt|vtt)$/i, ''),
    language: guessedLang,
    format: ext,
    source: 'external',
    cues,
  };
}

export function findActiveSubtitleText(
  track: SubtitleTrackItem | null,
  currentTimeSec: number,
  syncOffsetMs: number
): string {
  if (!track || track.cues.length === 0) return '';
  const adjustedTime = currentTimeSec + syncOffsetMs / 1000;
  const activeLines: string[] = [];
  for (let i = 0; i < track.cues.length; i += 1) {
    const cue = track.cues[i];
    if (adjustedTime >= cue.startSec && adjustedTime <= cue.endSec) {
      activeLines.push(cue.text);
    }
  }
  return activeLines.join('\n');
}
