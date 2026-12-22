import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export type AiMediaKind = 'image' | 'video' | 'audio' | 'document';

export interface AiMediaRecord {
  filename: string;
  ownerUid: string;
  conversationId: string;
  kind: AiMediaKind;
  mimeType: string;
  originalName: string;
  sizeBytes: number;
  source: 'uploaded' | 'generated_image' | 'generated_video' | 'generated_audio';
  createdAtMs: number;
}

const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]{8,160}$/;
const TOKEN_TTL_MS = 5 * 60 * 1000; // 5-minute owner-bound playback/download token

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/m4a': '.m4a',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
};

export const ALLOWED_AI_UPLOAD_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/flac',
  'audio/3gpp',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
]);

export function sanitizeAiMimeType(rawMime: string): string {
  const clean = (rawMime || '').split(';')[0].trim().toLowerCase();
  if (clean === 'image/jpg') return 'image/jpeg';
  if (clean === 'audio/mp3') return 'audio/mpeg';
  if (clean === 'audio/x-wav' || clean === 'audio/wave') return 'audio/wav';
  if (clean === 'audio/m4a' || clean === 'audio/x-m4a') return 'audio/mp4';
  return clean;
}

export function inferAiMimeFromName(originalName?: string): string {
  const ext = (originalName || '').split('.').pop()?.trim().toLowerCase() || '';
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'mov':
      return 'video/quicktime';
    case 'webm':
      return 'audio/webm';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'ogg':
      return 'audio/ogg';
    case 'm4a':
      return 'audio/mp4';
    case 'aac':
      return 'audio/aac';
    case 'flac':
      return 'audio/flac';
    case '3gp':
      return 'audio/3gpp';
    case 'pdf':
      return 'application/pdf';
    case 'txt':
      return 'text/plain';
    case 'md':
      return 'text/markdown';
    case 'csv':
      return 'text/csv';
    case 'json':
      return 'application/json';
    default:
      return '';
  }
}

export function classifyAiMediaKind(mimeType: string): AiMediaKind {
  const norm = sanitizeAiMimeType(mimeType);
  if (norm.startsWith('image/')) return 'image';
  if (norm.startsWith('video/')) return 'video';
  if (norm.startsWith('audio/')) return 'audio';
  return 'document';
}

export function sniffAiBufferMime(
  buffer: Buffer,
  declaredMime: string,
  originalName?: string
): string | null {
  const rawNorm = sanitizeAiMimeType(declaredMime);
  const inferred = inferAiMimeFromName(originalName);
  const isGenericDeclared = !rawNorm || rawNorm === 'application/octet-stream';
  const norm = isGenericDeclared ? inferred : rawNorm;

  if (!isGenericDeclared && !ALLOWED_AI_UPLOAD_MIMES.has(norm) && !norm.startsWith('video/')) {
    return null;
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString('ascii'))) {
    return 'image/gif';
  }
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav';
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (buffer.length >= 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return norm.startsWith('video/') ? 'video/webm' : 'audio/webm';
  }
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    return norm.startsWith('audio/') ? 'audio/mp4' : 'video/mp4';
  }
  if (
    buffer.length >= 3 &&
    ((buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) ||
      (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0))
  ) {
    return 'audio/mpeg';
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'fLaC') {
    return 'audio/flac';
  }
  // Allow verified UTF-8 text formats (including when browsers send application/octet-stream with a text extension)
  if (
    norm === 'text/plain' ||
    norm === 'text/markdown' ||
    norm === 'text/csv' ||
    norm === 'application/json'
  ) {
    const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
    if (sample.includes(0x00)) return null;
    return norm;
  }
  return null;
}

export function extractAiFilenameFromUrl(url: string): string | null {
  if (!url || typeof url !== 'string') return null;
  const match = url.match(/\/api\/ai\/media\/([a-zA-Z0-9._-]+)(?:\?|$)/);
  return match ? match[1] : null;
}

export class WaqasAiMediaStore {
  private readonly mediaDir: string;
  private readonly indexFile: string;
  private readonly hmacSecret: string;
  private readonly records = new Map<string, AiMediaRecord>();

  constructor(rootDir: string, hmacSecret: string) {
    this.mediaDir = path.resolve(rootDir, 'uploads', 'ai-media');
    this.indexFile = path.resolve(rootDir, 'uploads', '.waqas-ai-media.json');
    this.hmacSecret = hmacSecret;
    if (!fs.existsSync(this.mediaDir)) {
      fs.mkdirSync(this.mediaDir, { recursive: true });
    }
    this.loadIndex();
  }

  private loadIndex(): void {
    try {
      if (!fs.existsSync(this.indexFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf-8')) as AiMediaRecord[];
      if (Array.isArray(raw)) {
        for (const rec of raw) {
          if (rec && SAFE_FILENAME_RE.test(rec.filename) && rec.ownerUid) {
            this.records.set(rec.filename, rec);
          }
        }
      }
    } catch {
      // Ignore corrupt index and start fresh
    }
  }

  private saveIndex(): void {
    try {
      const parent = path.dirname(this.indexFile);
      if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
      const tmpPath = `${this.indexFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(Array.from(this.records.values())), {
        encoding: 'utf-8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, this.indexFile);
    } catch (err) {
      console.warn('[WAQAS AI] Failed to persist media index:', err instanceof Error ? err.message : err);
    }
  }

  public resolveSafePath(filename: string): string | null {
    if (!filename || !SAFE_FILENAME_RE.test(filename)) return null;
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) return null;
    const resolved = path.resolve(this.mediaDir, filename);
    if (!resolved.startsWith(this.mediaDir + path.sep)) return null;
    return resolved;
  }

  public saveBuffer(params: {
    ownerUid: string;
    conversationId: string;
    buffer: Buffer;
    mimeType: string;
    originalName: string;
    source: AiMediaRecord['source'];
    kind?: AiMediaKind;
  }): AiMediaRecord {
    const mime = sanitizeAiMimeType(params.mimeType);
    const ext = EXT_BY_MIME[mime] || '.bin';
    const rand = crypto.randomBytes(12).toString('hex');
    const filename = `ai_${Date.now()}_${rand}${ext}`;
    const targetPath = this.resolveSafePath(filename);
    if (!targetPath) {
      throw new Error('Invalid generated media filename.');
    }
    fs.writeFileSync(targetPath, params.buffer, { mode: 0o600 });

    const safeOrig = (params.originalName || filename)
      .replace(/[^\w.\-\s()]/g, '_')
      .trim()
      .slice(0, 120);

    const record: AiMediaRecord = {
      filename,
      ownerUid: params.ownerUid,
      conversationId: params.conversationId,
      kind: params.kind || classifyAiMediaKind(mime),
      mimeType: mime,
      originalName: safeOrig || filename,
      sizeBytes: params.buffer.length,
      source: params.source,
      createdAtMs: Date.now(),
    };
    this.records.set(filename, record);
    this.saveIndex();
    return record;
  }

  public getRecord(filename: string): AiMediaRecord | null {
    if (!SAFE_FILENAME_RE.test(filename)) return null;
    return this.records.get(filename) || null;
  }

  public getOwnedRecord(filename: string, ownerUid: string): AiMediaRecord | null {
    const rec = this.getRecord(filename);
    if (!rec || rec.ownerUid !== ownerUid) return null;
    return rec;
  }

  public readOwnedBuffer(filename: string, ownerUid: string): { record: AiMediaRecord; buffer: Buffer } | null {
    const rec = this.getOwnedRecord(filename, ownerUid);
    if (!rec) return null;
    const safePath = this.resolveSafePath(filename);
    if (!safePath || !fs.existsSync(safePath)) return null;
    return { record: rec, buffer: fs.readFileSync(safePath) };
  }

  public deleteOwned(filename: string, ownerUid: string): boolean {
    const rec = this.getOwnedRecord(filename, ownerUid);
    if (!rec) return false;
    const safePath = this.resolveSafePath(filename);
    if (safePath && fs.existsSync(safePath)) {
      try {
        fs.unlinkSync(safePath);
      } catch {
        // Ignore unlink race
      }
    }
    this.records.delete(filename);
    this.saveIndex();
    return true;
  }

  public mintMediaToken(filename: string, ownerUid: string, ttlMs = TOKEN_TTL_MS): { token: string; expiresAtMs: number } | null {
    const rec = this.getOwnedRecord(filename, ownerUid);
    if (!rec) return null;
    const expiresAtMs = Date.now() + Math.max(15_000, Math.min(ttlMs, 15 * 60 * 1000));
    const payload = Buffer.from(
      JSON.stringify({ f: filename, u: ownerUid, e: expiresAtMs }),
      'utf-8'
    ).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.hmacSecret)
      .update(payload)
      .digest('base64url');
    return { token: `${payload}.${sig}`, expiresAtMs };
  }

  public verifyMediaToken(filename: string, token: string): { ok: boolean; ownerUid?: string; record?: AiMediaRecord; reason?: string } {
    if (!filename || !SAFE_FILENAME_RE.test(filename) || !token || typeof token !== 'string') {
      return { ok: false, reason: 'Missing or invalid media token.' };
    }
    const dot = token.indexOf('.');
    if (dot <= 0) return { ok: false, reason: 'Malformed media token.' };
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expectedSig = crypto
      .createHmac('sha256', this.hmacSecret)
      .update(payload)
      .digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, reason: 'Invalid media token signature.' };
    }
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as {
        f?: string;
        u?: string;
        e?: number;
      };
      if (parsed.f !== filename || !parsed.u || !parsed.e) {
        return { ok: false, reason: 'Token scope mismatch.' };
      }
      if (Date.now() > parsed.e) {
        return { ok: false, reason: 'Media token expired.' };
      }
      const rec = this.getOwnedRecord(filename, parsed.u);
      if (!rec) {
        return { ok: false, reason: 'Media record not found or revoked.' };
      }
      return { ok: true, ownerUid: parsed.u, record: rec };
    } catch {
      return { ok: false, reason: 'Unreadable media token.' };
    }
  }
}
