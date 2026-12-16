import crypto from 'crypto';
import dotenv from 'dotenv';
import express, { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getMessaging } from 'firebase-admin/messaging';
import fs from 'fs';
import http from 'http';
import multer from 'multer';
import { v2 as cloudinary } from 'cloudinary';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';

dotenv.config();

const rawPort = process.env.PORT?.trim();
const parsedPort = rawPort ? Number(rawPort) : 3000;
const PORT =
  Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 3000;
const ROOT_DIR = process.cwd();
const UPLOADS_DIR = path.resolve(ROOT_DIR, 'uploads');

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

interface ParsedFirebaseAppletConfig {
  projectId?: string;
  appId?: string;
  apiKey?: string;
  authDomain?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
}

// Load Firebase projectId from firebase-applet-config.json for ID token verification (no IAM required)
const firebaseConfigPath = path.resolve(ROOT_DIR, 'firebase-applet-config.json');
let parsedFirebaseConfig: ParsedFirebaseAppletConfig | null = null;
let firebaseProjectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
if (fs.existsSync(firebaseConfigPath)) {
  try {
    const rawConfig = JSON.parse(
      fs.readFileSync(firebaseConfigPath, 'utf-8')
    ) as ParsedFirebaseAppletConfig;
    parsedFirebaseConfig = rawConfig;
    if (!firebaseProjectId && rawConfig?.projectId && rawConfig.projectId !== 'remixed-project-id') {
      firebaseProjectId = rawConfig.projectId.trim();
    }
  } catch (err) {
    console.error('Failed to read firebase-applet-config.json:', err);
  }
}

const adminApp = getApps().length
  ? getApp()
  : initializeApp(firebaseProjectId ? { projectId: firebaseProjectId } : {});
const adminAuth = getAuth(adminApp);
const adminMessaging = getMessaging(adminApp);

const MEDIA_SIGNING_KEY_FILE = path.resolve(UPLOADS_DIR, '.media-signing-key');
const CHUNKS_ROOT_DIR = path.resolve(UPLOADS_DIR, '.chunks');
if (!fs.existsSync(CHUNKS_ROOT_DIR)) {
  fs.mkdirSync(CHUNKS_ROOT_DIR, { recursive: true });
}

const rawMediaHmacSecret = (process.env.MEDIA_HMAC_SECRET || '').trim();
function resolveMediaHmacSecret(): {
  secret: string;
  mode: 'env_secret' | 'volume_key' | 'ephemeral_random';
} {
  if (rawMediaHmacSecret) {
    return { secret: rawMediaHmacSecret, mode: 'env_secret' };
  }
  try {
    if (fs.existsSync(MEDIA_SIGNING_KEY_FILE)) {
      const existing = fs.readFileSync(MEDIA_SIGNING_KEY_FILE, 'utf-8').trim();
      if (existing.length >= 32) {
        return { secret: existing, mode: 'volume_key' };
      }
    }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(MEDIA_SIGNING_KEY_FILE, generated, { encoding: 'utf-8', mode: 0o600 });
    return { secret: generated, mode: 'volume_key' };
  } catch {
    return { secret: crypto.randomBytes(32).toString('hex'), mode: 'ephemeral_random' };
  }
}

const resolvedMediaKey = resolveMediaHmacSecret();
const MEDIA_HMAC_SECRET = resolvedMediaKey.secret;
const MEDIA_SIGNING_MODE = resolvedMediaKey.mode;

const rawMaxMediaBytes = Number(process.env.MAX_MEDIA_UPLOAD_BYTES || '');
const MAX_MEDIA_UPLOAD_BYTES =
  Number.isFinite(rawMaxMediaBytes) && rawMaxMediaBytes >= 25 * 1024 * 1024
    ? Math.min(rawMaxMediaBytes, 2 * 1024 * 1024 * 1024)
    : 512 * 1024 * 1024; // 512 MB default, override via MAX_MEDIA_UPLOAD_BYTES
const MAX_MEDIA_UPLOAD_MB = Math.round(MAX_MEDIA_UPLOAD_BYTES / (1024 * 1024));
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks

const DEFAULT_STUN_SERVERS: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

type TurnStatus = 'configured' | 'stun_only' | 'invalid_config';

interface RuntimeEnvironmentReport {
  portValid: boolean;
  firebaseConfigured: boolean;
  firebaseMissingFields: string[];
  appUrlValid: boolean;
  turnStatus: TurnStatus;
  turnWarnings: string[];
  iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  fcmServerEnabled: boolean;
  vapidConfigured: boolean;
  customTokenLinkingEnabled: boolean;
  mediaSigningMode: 'env_secret' | 'volume_key' | 'ephemeral_random';
  maxMediaUploadBytes: number;
  warnings: string[];
}

function parseTurnIceConfiguration(): {
  turnStatus: TurnStatus;
  iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const rawTurnUrl = (process.env.TURN_URL || '').trim();
  const rawTurnUser = (process.env.TURN_USERNAME || '').trim();
  const rawTurnCred = (process.env.TURN_CREDENTIAL || '').trim();

  if (!rawTurnUrl) {
    if (rawTurnUser || rawTurnCred) {
      warnings.push('TURN_USERNAME/TURN_CREDENTIAL set without TURN_URL; using STUN-only fallback.');
      return { turnStatus: 'invalid_config', iceServers: [...DEFAULT_STUN_SERVERS], warnings };
    }
    return { turnStatus: 'stun_only', iceServers: [...DEFAULT_STUN_SERVERS], warnings };
  }

  const candidateUrls = rawTurnUrl
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const validUrls: string[] = [];
  for (const uri of candidateUrls) {
    if (!/^(turns?|stuns?):[^\s]+$/i.test(uri)) {
      warnings.push(`Ignored invalid TURN/STUN URI format in TURN_URL: "${uri}".`);
      continue;
    }
    if (/example\.com|your-turn|changeme|placeholder/i.test(uri)) {
      warnings.push(`Ignored placeholder TURN_URL entry: "${uri}".`);
      continue;
    }
    validUrls.push(uri);
  }

  if (validUrls.length === 0) {
    warnings.push('No valid TURN_URL entries found; using STUN-only fallback.');
    return { turnStatus: 'invalid_config', iceServers: [...DEFAULT_STUN_SERVERS], warnings };
  }

  const requiresRelayAuth = validUrls.some((u) => /^turns?:/i.test(u));
  if (requiresRelayAuth && (!rawTurnUser || !rawTurnCred)) {
    warnings.push(
      'TURN_URL uses turn:/turns: but TURN_USERNAME or TURN_CREDENTIAL is missing; using STUN-only fallback.'
    );
    return { turnStatus: 'invalid_config', iceServers: [...DEFAULT_STUN_SERVERS], warnings };
  }

  const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
    ...DEFAULT_STUN_SERVERS,
    {
      urls: validUrls.length === 1 ? validUrls[0] : validUrls,
      ...(rawTurnUser ? { username: rawTurnUser } : {}),
      ...(rawTurnCred ? { credential: rawTurnCred } : {}),
    },
  ];
  return { turnStatus: 'configured', iceServers, warnings };
}

function validateAndResolveRuntimeConfig(): RuntimeEnvironmentReport {
  const warnings: string[] = [];
  const portValid = !rawPort || (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535);
  if (!portValid) {
    warnings.push(`Invalid PORT="${rawPort}" detected; defaulting to 3000.`);
  }

  const requiredFirebaseFields: Array<keyof ParsedFirebaseAppletConfig> = [
    'projectId',
    'appId',
    'apiKey',
    'authDomain',
    'firestoreDatabaseId',
  ];
  const firebaseMissingFields = requiredFirebaseFields.filter((field) => {
    const val = parsedFirebaseConfig?.[field];
    return typeof val !== 'string' || !val.trim() || val === 'remixed-project-id';
  });
  const firebaseConfigured = Boolean(firebaseProjectId) && firebaseMissingFields.length === 0;
  if (!firebaseConfigured) {
    warnings.push(
      `Firebase configuration incomplete (missing: ${firebaseMissingFields.join(', ') || 'projectId'}).`
    );
  }

  const rawAppUrl = (process.env.APP_URL || '').trim();
  let appUrlValid = true;
  if (rawAppUrl && rawAppUrl !== 'MY_APP_URL') {
    try {
      const parsed = new URL(rawAppUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        appUrlValid = false;
        warnings.push(`APP_URL must use http: or https: (got ${parsed.protocol}).`);
      }
    } catch {
      appUrlValid = false;
      warnings.push('APP_URL is not a valid URL.');
    }
  }

  if (rawMediaHmacSecret && rawMediaHmacSecret.length < 32) {
    warnings.push('MEDIA_HMAC_SECRET is shorter than 32 characters; consider using a 64-char hex secret.');
  }

  const rawFcmFlag = (process.env.ENABLE_FCM_PUSH || '').trim().toLowerCase();
  if (rawFcmFlag && rawFcmFlag !== 'true' && rawFcmFlag !== 'false') {
    warnings.push(`Invalid ENABLE_FCM_PUSH="${process.env.ENABLE_FCM_PUSH}"; expected "true" or "false".`);
  }
  const fcmServerEnabled = rawFcmFlag === 'true';

  const rawCustomTokenFlag = (process.env.ENABLE_CUSTOM_TOKEN_LINKING || '').trim().toLowerCase();
  if (rawCustomTokenFlag && rawCustomTokenFlag !== 'true' && rawCustomTokenFlag !== 'false') {
    warnings.push(
      `Invalid ENABLE_CUSTOM_TOKEN_LINKING="${process.env.ENABLE_CUSTOM_TOKEN_LINKING}"; expected "true" or "false".`
    );
  }
  const customTokenLinkingEnabled = rawCustomTokenFlag === 'true';

  const vapidConfigured = Boolean((process.env.VITE_FIREBASE_VAPID_KEY || '').trim());
  if (fcmServerEnabled && !vapidConfigured) {
    warnings.push('ENABLE_FCM_PUSH=true without VITE_FIREBASE_VAPID_KEY; web clients cannot register FCM tokens.');
  } else if (vapidConfigured && !fcmServerEnabled) {
    warnings.push('VITE_FIREBASE_VAPID_KEY is set while ENABLE_FCM_PUSH is false; server-side FCM dispatch remains disabled.');
  }

  const turnConfig = parseTurnIceConfiguration();
  warnings.push(...turnConfig.warnings);

  return {
    portValid,
    firebaseConfigured,
    firebaseMissingFields,
    appUrlValid,
    turnStatus: turnConfig.turnStatus,
    turnWarnings: turnConfig.warnings,
    iceServers: turnConfig.iceServers,
    fcmServerEnabled,
    vapidConfigured,
    customTokenLinkingEnabled,
    mediaSigningMode: MEDIA_SIGNING_MODE,
    maxMediaUploadBytes: MAX_MEDIA_UPLOAD_BYTES,
    warnings,
  };
}

const runtimeEnv = validateAndResolveRuntimeConfig();
console.info('[WAQAS ENV] Runtime configuration summary:', {
  port: PORT,
  nodeEnv: process.env.NODE_ENV || 'development',
  firebaseProjectId: firebaseProjectId || null,
  firebaseConfigured: runtimeEnv.firebaseConfigured,
  turnStatus: runtimeEnv.turnStatus,
  fcmServerEnabled: runtimeEnv.fcmServerEnabled,
  vapidConfigured: runtimeEnv.vapidConfigured,
  customTokenLinkingEnabled: runtimeEnv.customTokenLinkingEnabled,
  mediaSigningMode: runtimeEnv.mediaSigningMode,
  maxMediaUploadMb: MAX_MEDIA_UPLOAD_MB,
});
if (runtimeEnv.warnings.length > 0) {
  console.warn('[WAQAS ENV] Configuration notices:', runtimeEnv.warnings);
}

function signMediaFilename(filename: string): string {
  return crypto
    .createHmac('sha256', MEDIA_HMAC_SECRET)
    .update(filename)
    .digest('hex');
}

function verifyMediaSignature(filename: string, sig: string): boolean {
  if (!sig || typeof sig !== 'string') return false;
  const expected = signMediaFilename(filename);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

interface AuthenticatedRequest extends Request {
  authUid?: string;
  authEmail?: string;
}

async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication token required.' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    const isVerified =
      decoded.email_verified === true ||
      decoded.firebase?.sign_in_provider === 'phone';
    if (!isVerified) {
      res.status(403).json({ error: 'Account identity verification required.' });
      return;
    }
    req.authUid = decoded.uid;
    req.authEmail = decoded.email;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired authentication token.' });
  }
}

// Allowed upload MIME types & extensions
const AVATAR_MIME_TYPES = new Set([
  'image/heic',
  'image/heif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const ALLOWED_MIME_TYPES = new Set([
  'image/heic',
  'image/heif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/3gpp',
  'video/x-msvideo',
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/flac',
  'audio/wav',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
  'application/json',
  'application/zip',
  'application/x-zip-compressed',
  'application/vnd.rar',
  'application/x-7z-compressed',
  'application/octet-stream',
]);

function isAllowedChatMime(rawMime: string): boolean {
  const baseMime = (rawMime || '').split(';')[0].trim().toLowerCase();
  if (!baseMime) return true; // Unknown binary types handled safely as application/octet-stream
  return ALLOWED_MIME_TYPES.has(baseMime);
}


// ---------------------------------------------------------------------------
// Cloudinary media storage. Credentials come ONLY from the CLOUDINARY_URL
// environment variable (cloudinary://key:secret@cloud). The secret never leaves
// the server and is never logged or sent to clients.
// ---------------------------------------------------------------------------
const CLOUDINARY_ENABLED = /^cloudinary:\/\/[^:\s]+:[^@\s]+@[^\s/?]+(\?\S*)?$/.test(
  (process.env.CLOUDINARY_URL || '').trim()
);
if (CLOUDINARY_ENABLED) {
  cloudinary.config({ secure: true });
} else {
  console.warn(
    'CLOUDINARY_URL is not set or invalid; media uploads fall back to local disk storage (not persistent on Railway).'
  );
}
const CLOUDINARY_CLOUD_NAME = CLOUDINARY_ENABLED ? cloudinary.config().cloud_name || '' : '';
const CLOUDINARY_ROOT_FOLDER = 'waqas-chat';
const TMP_UPLOADS_DIR = path.resolve(UPLOADS_DIR, '.tmp');
fs.mkdirSync(TMP_UPLOADS_DIR, { recursive: true });

type UploadPurpose = 'avatar' | 'chat' | 'status';

// Cloudinary per-file limits depend on the account plan (free: 10 MB image/raw, 100 MB video).
// Defaults match the free plan; raise via env on a paid plan.
function envMb(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
const CLOUDINARY_LIMITS_BYTES = {
  image: envMb('CLOUDINARY_MAX_IMAGE_MB', 10) * 1024 * 1024,
  video: envMb('CLOUDINARY_MAX_VIDEO_MB', 100) * 1024 * 1024,
  raw: envMb('CLOUDINARY_MAX_RAW_MB', 10) * 1024 * 1024,
};

function cloudinaryKindForMime(mime: string): 'image' | 'video' | 'raw' {
  if (mime.startsWith('image/')) return 'image';
  // Cloudinary stores audio under the "video" resource type
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'video';
  return 'raw';
}

function maxBytesForMime(mime: string, purpose: UploadPurpose): number {
  if (!CLOUDINARY_ENABLED) return purpose === 'avatar' ? 5 * 1024 * 1024 : MAX_MEDIA_UPLOAD_BYTES;
  const kind = cloudinaryKindForMime(mime);
  const cap = Math.min(CLOUDINARY_LIMITS_BYTES[kind], MAX_MEDIA_UPLOAD_BYTES);
  return purpose === 'avatar' ? Math.min(cap, 5 * 1024 * 1024) : cap;
}

function sizeLimitMessage(mime: string, purpose: UploadPurpose): string {
  const mb = Math.round(maxBytesForMime(mime, purpose) / (1024 * 1024));
  return `File exceeds the ${mb} MB limit for this media type.`;
}

function parsePurpose(raw: unknown): UploadPurpose {
  return raw === 'avatar' ? 'avatar' : raw === 'status' ? 'status' : 'chat';
}

// Verify real file contents match the declared MIME family (images/video) using magic bytes.
function sniffMediaKind(filePath: string): 'image' | 'video' | 'other' {
  let head = Buffer.alloc(16);
  try {
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
  } catch {
    return 'other';
  }
  const hex = head.toString('hex');
  const ascii4 = head.subarray(4, 8).toString('latin1');
  if (hex.startsWith('ffd8ff') || hex.startsWith('89504e47') || head.subarray(0, 4).toString('latin1') === 'GIF8') {
    return 'image';
  }
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image';
  }
  if (ascii4 === 'ftyp') {
    const brand = head.subarray(8, 12).toString('latin1');
    return /^(heic|heix|hevc|mif1|msf1|heim|heis)/.test(brand) ? 'image' : 'video';
  }
  if (hex.startsWith('1a45dfa3') || head.subarray(0, 4).toString('latin1') === 'RIFF') return 'video';
  return 'other';
}

interface StoredAsset {
  mediaUrl: string;
  mediaPublicId?: string;
  mediaResourceType?: string;
}

function toDeliverableUrl(secureUrl: string, resourceType: string, mime: string): string {
  // iPhone .mov / 3gp clips: have Cloudinary deliver H.264 MP4 so Android and desktop Chrome can play them.
  if (resourceType === 'video' && /(quicktime|3gpp|x-msvideo|x-matroska)/.test(mime)) {
    return secureUrl.replace('/video/upload/', '/video/upload/f_mp4,vc_h264/').replace(/\.[a-z0-9]+$/i, '.mp4');
  }
  return secureUrl;
}

async function pushFileToCloudinary(
  filePath: string,
  opts: { uid: string; purpose: UploadPurpose; mime: string; originalName: string; size: number }
): Promise<StoredAsset> {
  const safeUid = opts.uid.replace(/[^a-zA-Z0-9_-]/g, '');
  const resourceType = cloudinaryKindForMime(opts.mime);
  const baseOptions: Record<string, unknown> = {
    resource_type: resourceType,
    folder: `${CLOUDINARY_ROOT_FOLDER}/${opts.purpose}/${safeUid}`,
    // Raw documents keep their (sanitised) filename so the extension and content type survive delivery
    use_filename: resourceType === 'raw',
    unique_filename: true,
    overwrite: false,
  };
  if (resourceType === 'raw') {
    baseOptions.filename_override = opts.originalName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) || 'file';
  }
  if (resourceType === 'image') {
    baseOptions.format = opts.mime === 'image/png' ? 'png' : opts.mime === 'image/gif' ? 'gif' : opts.mime === 'image/webp' ? 'webp' : 'jpg';
    if (opts.purpose === 'avatar') {
      baseOptions.transformation = [{ width: 512, height: 512, crop: 'fill', gravity: 'face' }];
    }
  }
  const result =
    resourceType === 'video' || opts.size > 20 * 1024 * 1024
      ? await new Promise<unknown>((resolve, reject) => {
          // upload_large is callback-based; without a callback it returns a stream, not a promise
          cloudinary.uploader.upload_large(
            filePath,
            { ...baseOptions, chunk_size: 6_000_000 },
            (err: unknown, res: unknown) => (err ? reject(err) : resolve(res))
          );
        })
      : await cloudinary.uploader.upload(filePath, baseOptions);
  const r = result as { secure_url: string; public_id: string; resource_type: string };
  return {
    mediaUrl: toDeliverableUrl(r.secure_url, r.resource_type, opts.mime),
    mediaPublicId: r.public_id,
    mediaResourceType: r.resource_type,
  };
}

// Extract {publicId, resourceType} from a Cloudinary delivery URL belonging to our cloud.
function parseCloudinaryUrl(rawUrl: string): { publicId: string; resourceType: 'image' | 'video' | 'raw' } | null {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' || u.hostname !== 'res.cloudinary.com') return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] !== CLOUDINARY_CLOUD_NAME) return null;
    const resourceType = parts[1] as 'image' | 'video' | 'raw';
    if (!['image', 'video', 'raw'].includes(resourceType) || parts[2] !== 'upload') return null;
    const vIdx = parts.findIndex((p, i) => i >= 3 && /^v\d+$/.test(p));
    const idParts = parts.slice(vIdx >= 0 ? vIdx + 1 : 3).map((p) => decodeURIComponent(p));
    if (idParts.length === 0) return null;
    let publicId = idParts.join('/');
    if (resourceType !== 'raw') publicId = publicId.replace(/\.[a-z0-9]+$/i, '');
    return { publicId, resourceType };
  } catch {
    return null;
  }
}


// Statuses expire after 24h. Remove their Cloudinary files shortly after, even when the author never reopens the app.
const STATUS_MEDIA_TTL_MS = 25 * 60 * 60 * 1000;
async function sweepExpiredStatusMedia(): Promise<void> {
  if (!CLOUDINARY_ENABLED) return;
  for (const resourceType of ['image', 'video'] as const) {
    try {
      let cursor: string | undefined;
      do {
        const page = (await cloudinary.api.resources({
          type: 'upload',
          resource_type: resourceType,
          prefix: `${CLOUDINARY_ROOT_FOLDER}/status/`,
          max_results: 500,
          next_cursor: cursor,
        })) as { resources: { public_id: string; created_at: string }[]; next_cursor?: string };
        const stale = page.resources
          .filter((r) => Date.now() - Date.parse(r.created_at) > STATUS_MEDIA_TTL_MS)
          .map((r) => r.public_id);
        for (let i = 0; i < stale.length; i += 100) {
          await cloudinary.api.delete_resources(stale.slice(i, i + 100), {
            resource_type: resourceType,
            invalidate: true,
          });
        }
        cursor = page.next_cursor;
      } while (cursor);
    } catch (e) {
      logCloudinaryError(`status sweep (${resourceType})`, e);
    }
  }
}

function safeUnlink(p: string | undefined): void {
  if (!p) return;
  try {
    fs.rmSync(p, { force: true });
  } catch {
    // ignore
  }
}

function logCloudinaryError(context: string, err: unknown): string {
  const msg = (err as { message?: string })?.message || 'Cloudinary request failed';
  // Message only: never log request options/config which could include credentials.
  console.error(`[cloudinary] ${context}: ${msg.replace(/cloudinary:\/\/\S+/g, '[redacted]')}`);
  return msg.replace(/cloudinary:\/\/\S+/g, '[redacted]');
}

interface ChunkUploadMeta {
  uploadId: string;
  uid: string;
  filename: string;
  mimeType: string;
  totalSize: number;
  totalChunks: number;
  chunkSize: number;
  createdAtMs: number;
  purpose?: UploadPurpose;
}

function pruneStaleChunkUploads(): void {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  try {
    for (const entry of fs.readdirSync(CHUNKS_ROOT_DIR)) {
      const dirPath = path.resolve(CHUNKS_ROOT_DIR, entry);
      const stat = fs.statSync(dirPath);
      if (stat.isDirectory() && stat.mtimeMs < cutoff) {
        fs.rmSync(dirPath, { recursive: true, force: true });
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}

const storage = multer.diskStorage({
  destination: (req: AuthenticatedRequest, _file, cb) => {
    if (CLOUDINARY_ENABLED) {
      cb(null, TMP_UPLOADS_DIR);
      return;
    }
    const purpose = req.query.purpose === 'avatar' ? 'avatar' : 'chat';
    if (purpose === 'avatar' && req.authUid) {
      const safeUid = path.basename(req.authUid).replace(/[^a-zA-Z0-9_-]/g, '');
      const avatarDir = path.resolve(UPLOADS_DIR, 'avatars', safeUid);
      if (!fs.existsSync(avatarDir)) {
        fs.mkdirSync(avatarDir, { recursive: true });
      }
      cb(null, avatarDir);
      return;
    }
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '');
    const safeName = `${Date.now()}-${crypto.randomUUID()}${ext}`;
    cb(null, safeName);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_MEDIA_UPLOAD_BYTES,
  },
  fileFilter: (req, file, cb) => {
    const baseMime = (file.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const isAvatar = req.query.purpose === 'avatar';
    if (isAvatar) {
      if (AVATAR_MIME_TYPES.has(baseMime)) {
        cb(null, true);
      } else {
        cb(new Error(`Profile photos must be JPEG, PNG, WebP, or GIF images (received ${baseMime}).`));
      }
      return;
    }
    if (req.query.purpose === 'status') {
      if (/^(image|video)\//.test(baseMime) && isAllowedChatMime(baseMime)) {
        cb(null, true);
      } else {
        cb(new Error(`Status media must be a photo or video (received ${baseMime}).`));
      }
      return;
    }
    if (isAllowedChatMime(baseMime)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${baseMime}`));
    }
  },
});

const avatarUpload = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB cap for profile photos
  },
  fileFilter: (_req, file, cb) => {
    const baseMime = file.mimetype.split(';')[0].trim().toLowerCase();
    if (AVATAR_MIME_TYPES.has(baseMime)) {
      cb(null, true);
    } else {
      cb(new Error(`Profile photos must be JPEG, PNG, WebP, or GIF images (received ${baseMime}).`));
    }
  },
});

// In-memory login brute-force tracker (complementing Firebase Auth rate limiting)
const loginAttemptMap = new Map<string, { count: number; lockedUntil: number }>();

// In-memory password-reset abuse & cooldown tracker (keyed by IP + SHA-256 email hash; zero PII stored/logged)
const passwordResetMap = new Map<
  string,
  { lastSentAt: number; windowStart: number; count: number }
>();
const RESET_COOLDOWN_MS = 60 * 1000;
const RESET_WINDOW_MS = 15 * 60 * 1000;
const RESET_MAX_PER_WINDOW = 5;

function getAttemptKey(ip: string, identifier: string): string {
  return `${ip}:${identifier.toLowerCase().trim()}`;
}

function getHashedResetKey(ip: string, email: string): { key: string; hashPrefix: string } {
  const normalized = email.toLowerCase().trim();
  const hash = crypto.createHash('sha256').update(normalized).digest('hex');
  return { key: `${ip}:${hash}`, hashPrefix: hash.slice(0, 12) };
}

interface DevicePairingSession {
  pairId: string;
  nonce: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
  status: 'pending' | 'approved' | 'rejected' | 'consumed';
  createdAtMs: number;
  expiresAtMs: number;
  approvedUid?: string;
  approvedDeviceId?: string;
  approvedEmailHint?: string;
  customToken?: string | null;
  customTokenMode?: 'custom_token' | 'owner_reauth_required';
}

const DEVICE_PAIRING_TTL_MS = 120 * 1000; // 2-minute strict single-use expiry
const devicePairingSessions = new Map<string, DevicePairingSession>();
// uid -> Map<deviceId, revokedAtMs>
const revokedDevicesByUid = new Map<string, Map<string, number>>();
// uid -> Set<fcmToken>
const fcmTokensByUid = new Map<string, Set<string>>();
// uid -> push notification privacy preferences
const pushPrefsByUid = new Map<string, { notifySound: boolean; notifyVibrate: boolean; hideLockedPreviews: boolean }>();
// blockerUid -> Set<blockedUid> (synced by verified clients to block WS call invites & push notifications server-side)
const blockedPeersByUid = new Map<string, Set<string>>();

function isBlockedPair(uidA: string, uidB: string): boolean {
  if (!uidA || !uidB) return false;
  return Boolean(
    blockedPeersByUid.get(uidA)?.has(uidB) || blockedPeersByUid.get(uidB)?.has(uidA)
  );
}

function pruneExpiredPairingSessions(): void {
  const now = Date.now();
  for (const [id, sess] of devicePairingSessions.entries()) {
    if (sess.expiresAtMs + 60 * 1000 < now) {
      devicePairingSessions.delete(id);
    }
  }
}

function timingSafeMatch(aStr: string, bStr: string): boolean {
  if (!aStr || !bStr) return false;
  const a = Buffer.from(aStr, 'utf8');
  const b = Buffer.from(bStr, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function detectDeviceMeta(uaRaw: string, requestedOs?: unknown, requestedName?: unknown): {
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
} {
  const ua = (uaRaw || '').toLowerCase();
  const osType: 'Android' | 'iPhone' | 'Web' =
    requestedOs === 'Android' || requestedOs === 'iPhone' || requestedOs === 'Web'
      ? requestedOs
      : /iphone|ipad|ipod/.test(ua)
        ? 'iPhone'
        : /android/.test(ua)
          ? 'Android'
          : 'Web';
  const browserName = /edg\//.test(ua)
    ? 'Edge'
    : /chrome|crios/.test(ua)
      ? 'Chrome'
      : /safari/.test(ua) && !/chrome/.test(ua)
        ? 'Safari'
        : /firefox|fxios/.test(ua)
          ? 'Firefox'
          : 'Browser';
  const fallbackName =
    osType === 'iPhone'
      ? `iPhone (${browserName})`
      : osType === 'Android'
        ? `Android (${browserName})`
        : `${browserName} Desktop`;
  const cleanName =
    typeof requestedName === 'string' && requestedName.trim()
      ? requestedName.trim().slice(0, 64)
      : fallbackName;
  return { deviceName: cleanName, osType, browserName };
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) =>
      req.path.startsWith('/media/upload/chunk/') || req.path.startsWith('/media/upload/status/'),
  });

  const uploadLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Upload rate limit exceeded. Please wait a few minutes.' },
  });

  const chunkUploadLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 1500,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Chunk upload rate limit exceeded. Please wait a moment and resume.' },
  });

  app.use('/api', apiLimiter);

  // Health check (non-secret runtime diagnostics)
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'waqas-chat-server',
      firebaseConfigured: runtimeEnv.firebaseConfigured,
      hasTurn: runtimeEnv.turnStatus === 'configured',
      turnStatus: runtimeEnv.turnStatus,
      fcmServerEnabled: runtimeEnv.fcmServerEnabled,
      vapidConfigured: runtimeEnv.vapidConfigured,
      customTokenLinkingEnabled: runtimeEnv.customTokenLinkingEnabled,
      mediaSigningMode: runtimeEnv.mediaSigningMode,
      maxMediaUploadBytes: runtimeEnv.maxMediaUploadBytes,
      chunkSizeBytes: CHUNK_SIZE_BYTES,
    });
  });

  // Login attempt rate-limit guard
  app.post('/api/auth/login-guard', (req, res) => {
    const { identifier, success, failed } = req.body || {};
    if (typeof identifier !== 'string' || identifier.length > 254) {
      res.status(400).json({ error: 'Invalid identifier' });
      return;
    }
    const key = getAttemptKey(req.ip || 'unknown', identifier);
    const now = Date.now();
    const entry = loginAttemptMap.get(key) || { count: 0, lockedUntil: 0 };

    if (success === true) {
      loginAttemptMap.delete(key);
      res.json({ allowed: true, remaining: 5 });
      return;
    }

    if (entry.lockedUntil > now) {
      const waitSec = Math.ceil((entry.lockedUntil - now) / 1000);
      res.status(429).json({
        allowed: false,
        waitSec,
        error: `Too many failed login attempts. Try again in ${waitSec}s.`,
      });
      return;
    }

    if (failed === true) {
      entry.count += 1;
      if (entry.count >= 5) {
        entry.lockedUntil = now + 5 * 60 * 1000;
        entry.count = 0;
      }
      loginAttemptMap.set(key, entry);
    }

    res.json({ allowed: entry.lockedUntil <= now, remaining: Math.max(0, 5 - entry.count) });
  });

  const resetIpLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 12,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      allowed: false,
      error: 'Too many password reset requests from this network. Please wait a few minutes.',
    },
  });

  // Neutral password-reset rate-limit & 60s cooldown guard (never reveals account existence)
  app.post('/api/auth/password-reset-guard', resetIpLimiter, (req, res) => {
    const { email, commit } = req.body || {};
    if (typeof email !== 'string') {
      res.status(400).json({ allowed: false, error: 'Please enter a valid email address.' });
      return;
    }
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || cleanEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      res.status(400).json({ allowed: false, error: 'Please enter a valid email address.' });
      return;
    }

    const { key, hashPrefix } = getHashedResetKey(req.ip || 'unknown', cleanEmail);
    const now = Date.now();
    const existing = passwordResetMap.get(key);
    const entry =
      existing && now - existing.windowStart < RESET_WINDOW_MS
        ? existing
        : { lastSentAt: 0, windowStart: now, count: 0 };

    const elapsed = now - entry.lastSentAt;
    if (entry.lastSentAt > 0 && elapsed < RESET_COOLDOWN_MS) {
      const waitSec = Math.ceil((RESET_COOLDOWN_MS - elapsed) / 1000);
      console.warn('[WAQAS AUTH] Password reset cooldown active', {
        emailHashPrefix: hashPrefix,
        waitSec,
      });
      res.status(429).json({
        allowed: false,
        waitSec,
        error: `Please wait ${waitSec}s before requesting another password reset link.`,
      });
      return;
    }

    if (entry.count >= RESET_MAX_PER_WINDOW) {
      const waitSec = Math.ceil((RESET_WINDOW_MS - (now - entry.windowStart)) / 1000);
      console.warn('[WAQAS AUTH] Password reset window rate limit reached', {
        emailHashPrefix: hashPrefix,
        waitSec,
      });
      res.status(429).json({
        allowed: false,
        waitSec,
        error: `Too many password reset requests. Please try again in ${Math.ceil(waitSec / 60)} minute(s).`,
      });
      return;
    }

    if (commit === true) {
      entry.lastSentAt = now;
      entry.count += 1;
      passwordResetMap.set(key, entry);
    }

    res.json({
      allowed: true,
      cooldownSec: 60,
      remaining: Math.max(0, RESET_MAX_PER_WINDOW - entry.count),
    });
  });

  // WebRTC ICE / TURN configuration (validated at startup; falls back to Google STUN when TURN is not configured)
  app.get('/api/webrtc/ice-servers', requireFirebaseAuth, (_req, res) => {
    const latestTurn = parseTurnIceConfiguration();
    res.json({
      iceServers: latestTurn.iceServers,
      hasTurn: latestTurn.turnStatus === 'configured',
      turnStatus: latestTurn.turnStatus,
    });
  });

  // Authenticated media upload (supports purpose=avatar with 5MB image-only enforcement)
  app.post(
    '/api/media/upload',
    uploadLimiter,
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      const isAvatar = req.query.purpose === 'avatar';
      const middleware = isAvatar ? avatarUpload.single('file') : upload.single('file');
      middleware(req, res, (err: unknown) => {
        if (err) {
          const rawMsg = err instanceof Error ? err.message : 'File upload failed.';
          const friendly =
            rawMsg === 'File too large'
              ? isAvatar
                ? 'Profile photo exceeds the 5 MB maximum size limit.'
                : `File exceeds the ${MAX_MEDIA_UPLOAD_MB} MB server upload limit.`
              : rawMsg;
          res.status(400).json({ error: friendly, source: 'storage' });
          return;
        }
        if (!req.file) {
          res.status(400).json({ error: 'No file provided.', source: 'storage' });
          return;
        }
        const purpose = parsePurpose(req.query.purpose);
        const mime = (req.file.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase();
        const original = req.file.originalname.slice(0, 255);

        if (CLOUDINARY_ENABLED) {
          const tmpPath = req.file.path;
          if (req.file.size > maxBytesForMime(mime, purpose)) {
            safeUnlink(tmpPath);
            res.status(400).json({ error: sizeLimitMessage(mime, purpose), source: 'storage' });
            return;
          }
          const kind = sniffMediaKind(tmpPath);
          const wantsMedia = /^(image|video)\//.test(mime);
          if (wantsMedia && kind !== mime.split('/')[0]) {
            safeUnlink(tmpPath);
            res.status(400).json({ error: 'File contents do not match its declared type.', source: 'storage' });
            return;
          }
          pushFileToCloudinary(tmpPath, {
            uid: req.authUid!,
            purpose,
            mime,
            originalName: original,
            size: req.file.size,
          })
            .then((asset) => {
              res.status(201).json({
                ...asset,
                mediaName: original,
                mediaSize: req.file!.size,
                mediaMime: mime,
              });
            })
            .catch((e: unknown) => {
              logCloudinaryError('upload', e);
              res.status(502).json({ error: 'Media storage upload failed. Please try again.', source: 'storage' });
            })
            .finally(() => safeUnlink(tmpPath));
          return;
        }

        const filename = req.file.filename;
        if (isAvatar && req.authUid) {
          const safeUid = path.basename(req.authUid).replace(/[^a-zA-Z0-9_-]/g, '');
          const signTarget = `avatars/${safeUid}/${filename}`;
          const sig = signMediaFilename(signTarget);
          const mediaUrl = `/api/media/avatars/${encodeURIComponent(safeUid)}/${encodeURIComponent(filename)}?sig=${sig}`;
          res.status(201).json({
            mediaUrl,
            mediaName: original,
            mediaSize: req.file.size,
            mediaMime: mime,
          });
          return;
        }
        const sig = signMediaFilename(filename);
        const mediaUrl = `/api/media/${encodeURIComponent(filename)}?sig=${sig}`;
        res.status(201).json({
          mediaUrl,
          mediaName: original,
          mediaSize: req.file.size,
          mediaMime: mime,
        });
      });
    }
  );

  // Chunked & resumable upload session endpoints for large files (no 25MB limit)
  app.post(
    '/api/media/upload/init',
    uploadLimiter,
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      pruneStaleChunkUploads();
      const { filename, mimeType, totalSize, totalChunks } = req.body || {};
      const initPurpose = parsePurpose(req.body?.purpose);
      const cleanName = typeof filename === 'string' && filename.trim() ? filename.trim().slice(0, 255) : 'attachment';
      const baseMime =
        typeof mimeType === 'string' && mimeType.trim()
          ? mimeType.split(';')[0].trim().toLowerCase()
          : 'application/octet-stream';

      if (!isAllowedChatMime(baseMime) || (initPurpose === 'status' && !/^(image|video)\//.test(baseMime))) {
        res.status(400).json({ error: `Unsupported file type: ${baseMime}`, source: 'storage' });
        return;
      }
      if (typeof totalSize !== 'number' || !Number.isFinite(totalSize) || totalSize <= 0) {
        res.status(400).json({ error: 'Invalid file size.', source: 'storage' });
        return;
      }
      if (CLOUDINARY_ENABLED && totalSize > maxBytesForMime(baseMime, initPurpose)) {
        res.status(400).json({ error: sizeLimitMessage(baseMime, initPurpose), source: 'storage' });
        return;
      }
      if (totalSize > MAX_MEDIA_UPLOAD_BYTES) {
        res.status(400).json({
          error: `File exceeds the ${MAX_MEDIA_UPLOAD_MB} MB server upload limit.`,
          source: 'storage',
        });
        return;
      }
      if (
        typeof totalChunks !== 'number' ||
        !Number.isInteger(totalChunks) ||
        totalChunks < 1 ||
        totalChunks > 2048
      ) {
        res.status(400).json({ error: 'Invalid chunk count.', source: 'storage' });
        return;
      }

      const uploadId = crypto.randomUUID();
      const sessionDir = path.resolve(CHUNKS_ROOT_DIR, uploadId);
      fs.mkdirSync(sessionDir, { recursive: true });
      const meta: ChunkUploadMeta = {
        uploadId,
        uid: req.authUid!,
        filename: cleanName,
        mimeType: baseMime,
        totalSize,
        totalChunks,
        chunkSize: CHUNK_SIZE_BYTES,
        createdAtMs: Date.now(),
        purpose: initPurpose,
      };
      fs.writeFileSync(path.join(sessionDir, 'meta.json'), JSON.stringify(meta), 'utf-8');
      res.status(201).json({
        uploadId,
        chunkSize: CHUNK_SIZE_BYTES,
        maxBytes: MAX_MEDIA_UPLOAD_BYTES,
      });
    }
  );

  app.get(
    '/api/media/upload/status/:uploadId',
    chunkUploadLimiter,
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      const uploadId = String(req.params.uploadId || '').trim();
      if (!/^[a-f0-9-]{8,64}$/i.test(uploadId)) {
        res.status(400).json({ error: 'Invalid uploadId.', source: 'storage' });
        return;
      }
      const sessionDir = path.resolve(CHUNKS_ROOT_DIR, uploadId);
      const metaPath = path.join(sessionDir, 'meta.json');
      if (!fs.existsSync(metaPath)) {
        res.status(404).json({ error: 'Upload session not found or expired.', source: 'storage' });
        return;
      }
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as ChunkUploadMeta;
      if (meta.uid !== req.authUid) {
        res.status(403).json({ error: 'Forbidden upload session access.', source: 'storage' });
        return;
      }
      const receivedChunks: number[] = [];
      for (let i = 0; i < meta.totalChunks; i += 1) {
        const partPath = path.join(sessionDir, `part_${i}`);
        if (fs.existsSync(partPath) && fs.statSync(partPath).size > 0) {
          receivedChunks.push(i);
        }
      }
      res.json({
        uploadId,
        totalChunks: meta.totalChunks,
        receivedChunks,
        totalSize: meta.totalSize,
        chunkSize: meta.chunkSize,
      });
    }
  );

  app.put(
    '/api/media/upload/chunk/:uploadId/:chunkIndex',
    chunkUploadLimiter,
    requireFirebaseAuth,
    express.raw({ type: '*/*', limit: '6mb' }),
    (req: AuthenticatedRequest, res: Response) => {
      const uploadId = String(req.params.uploadId || '').trim();
      const chunkIndex = Number(req.params.chunkIndex);
      if (!/^[a-f0-9-]{8,64}$/i.test(uploadId)) {
        res.status(400).json({ error: 'Invalid uploadId.', source: 'storage' });
        return;
      }
      const sessionDir = path.resolve(CHUNKS_ROOT_DIR, uploadId);
      const metaPath = path.join(sessionDir, 'meta.json');
      if (!fs.existsSync(metaPath)) {
        res.status(404).json({ error: 'Upload session not found or expired.', source: 'storage' });
        return;
      }
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as ChunkUploadMeta;
      if (meta.uid !== req.authUid) {
        res.status(403).json({ error: 'Forbidden upload session access.', source: 'storage' });
        return;
      }
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
        res.status(400).json({ error: 'Invalid chunk index.', source: 'storage' });
        return;
      }
      if (!Buffer.isBuffer(req.body) || req.body.length <= 0 || req.body.length > CHUNK_SIZE_BYTES + 1024) {
        res.status(400).json({ error: 'Invalid chunk payload size.', source: 'storage' });
        return;
      }
      const tmpPath = path.join(sessionDir, `part_${chunkIndex}.tmp`);
      const partPath = path.join(sessionDir, `part_${chunkIndex}`);
      fs.writeFileSync(tmpPath, req.body);
      fs.renameSync(tmpPath, partPath);
      res.json({ ok: true, chunkIndex, receivedBytes: req.body.length });
    }
  );

  app.post(
    '/api/media/upload/complete/:uploadId',
    uploadLimiter,
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const uploadId = String(req.params.uploadId || '').trim();
      if (!/^[a-f0-9-]{8,64}$/i.test(uploadId)) {
        res.status(400).json({ error: 'Invalid uploadId.', source: 'storage' });
        return;
      }
      const sessionDir = path.resolve(CHUNKS_ROOT_DIR, uploadId);
      const metaPath = path.join(sessionDir, 'meta.json');
      if (!fs.existsSync(metaPath)) {
        res.status(404).json({ error: 'Upload session not found or expired.', source: 'storage' });
        return;
      }
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as ChunkUploadMeta;
      if (meta.uid !== req.authUid) {
        res.status(403).json({ error: 'Forbidden upload session access.', source: 'storage' });
        return;
      }
      for (let i = 0; i < meta.totalChunks; i += 1) {
        if (!fs.existsSync(path.join(sessionDir, `part_${i}`))) {
          res.status(400).json({ error: `Missing chunk ${i} of ${meta.totalChunks}.`, source: 'storage' });
          return;
        }
      }

      const ext = path.extname(meta.filename).toLowerCase().replace(/[^a-z0-9.]/g, '');
      const finalFilename = `${Date.now()}-${crypto.randomUUID()}${ext}`;
      const finalPath = path.resolve(CLOUDINARY_ENABLED ? TMP_UPLOADS_DIR : UPLOADS_DIR, finalFilename);

      try {
        await new Promise<void>((resolve, reject) => {
          const outStream = fs.createWriteStream(finalPath);
          outStream.on('error', reject);
          outStream.on('finish', () => resolve());

          const writeNext = (idx: number) => {
            if (idx >= meta.totalChunks) {
              outStream.end();
              return;
            }
            const partPath = path.join(sessionDir, `part_${idx}`);
            const inStream = fs.createReadStream(partPath);
            inStream.on('error', reject);
            inStream.on('end', () => writeNext(idx + 1));
            inStream.pipe(outStream, { end: false });
          };
          writeNext(0);
        });

        const finalStat = fs.statSync(finalPath);
        if (
          finalStat.size <= 0 ||
          finalStat.size > MAX_MEDIA_UPLOAD_BYTES ||
          finalStat.size !== meta.totalSize
        ) {
          fs.rmSync(finalPath, { force: true });
          res.status(400).json({
            error: `Assembled file size mismatch (${finalStat.size} vs expected ${meta.totalSize}).`,
            source: 'storage',
          });
          return;
        }
        if (!CLOUDINARY_ENABLED) fs.rmSync(sessionDir, { recursive: true, force: true });

        if (CLOUDINARY_ENABLED) {
          try {
            const wantsMedia = /^(image|video)\//.test(meta.mimeType);
            if (wantsMedia && sniffMediaKind(finalPath) !== meta.mimeType.split('/')[0]) {
              res.status(400).json({ error: 'File contents do not match its declared type.', source: 'storage' });
              return;
            }
            const asset = await pushFileToCloudinary(finalPath, {
              uid: meta.uid,
              purpose: meta.purpose || 'chat',
              mime: meta.mimeType,
              originalName: meta.filename,
              size: finalStat.size,
            });
            fs.rmSync(sessionDir, { recursive: true, force: true });
            res.status(201).json({
              ...asset,
              mediaName: meta.filename.slice(0, 255),
              mediaSize: finalStat.size,
              mediaMime: meta.mimeType,
            });
          } catch (e) {
            // Chunks are kept so the client can retry "complete" without re-uploading
            logCloudinaryError('chunked upload', e);
            res.status(502).json({ error: 'Media storage upload failed. Please try again.', source: 'storage' });
          } finally {
            safeUnlink(finalPath);
          }
          return;
        }

        const sig = signMediaFilename(finalFilename);
        const mediaUrl = `/api/media/${encodeURIComponent(finalFilename)}?sig=${sig}`;
        res.status(201).json({
          mediaUrl,
          mediaName: meta.filename.slice(0, 255),
          mediaSize: finalStat.size,
          mediaMime: meta.mimeType,
        });
      } catch (err) {
        fs.rmSync(finalPath, { force: true });
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to assemble uploaded file.',
          source: 'storage',
        });
      }
    }
  );

  // Public, non-secret upload limits so clients can validate before uploading
  app.get('/api/media/limits', (_req, res) => {
    res.json({
      storage: CLOUDINARY_ENABLED ? 'cloudinary' : 'local',
      imageBytes: maxBytesForMime('image/jpeg', 'chat'),
      videoBytes: maxBytesForMime('video/mp4', 'chat'),
      fileBytes: maxBytesForMime('application/pdf', 'chat'),
      avatarBytes: maxBytesForMime('image/jpeg', 'avatar'),
    });
  });

  // Delete a Cloudinary asset the caller uploaded (ownership enforced by per-user folder)
  app.post('/api/media/cloudinary/delete', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!CLOUDINARY_ENABLED) {
      res.status(503).json({ error: 'Cloudinary is not configured.' });
      return;
    }
    const mediaUrl = typeof req.body?.mediaUrl === 'string' ? req.body.mediaUrl : '';
    const parsed = parseCloudinaryUrl(mediaUrl);
    const safeUid = (req.authUid || '').replace(/[^a-zA-Z0-9_-]/g, '');
    // Chat media may be removed by a recipient (View Once consumption); profile and status media only by their owner.
    const allowed =
      !!parsed &&
      !!safeUid &&
      (parsed.publicId.startsWith(`${CLOUDINARY_ROOT_FOLDER}/chat/`) ||
        new RegExp(`^${CLOUDINARY_ROOT_FOLDER}/(avatar|status)/${safeUid}/`).test(parsed.publicId));
    if (!parsed || !allowed) {
      res.status(403).json({ error: 'You can only delete media you uploaded.' });
      return;
    }
    try {
      await cloudinary.uploader.destroy(parsed.publicId, { resource_type: parsed.resourceType, invalidate: true });
      res.json({ ok: true });
    } catch (e) {
      logCloudinaryError('delete', e);
      res.status(502).json({ error: 'Failed to delete media.' });
    }
  });

  // Secure profile photo serving with HMAC signature or authenticated Bearer verification
  app.get('/api/media/avatars/:uid/:filename', async (req: Request, res: Response) => {
    const uid = path.basename(String(req.params.uid || ''));
    const filename = path.basename(String(req.params.filename || ''));
    if (
      !uid ||
      !/^[a-zA-Z0-9_-]+$/.test(uid) ||
      !filename ||
      filename.startsWith('.') ||
      !/^[a-zA-Z0-9._-]+$/.test(filename)
    ) {
      res.status(400).json({ error: 'Invalid avatar path.', source: 'storage' });
      return;
    }

    const sig = typeof req.query.sig === 'string' ? req.query.sig : '';
    const signTarget = `avatars/${uid}/${filename}`;
    let authorized = verifyMediaSignature(signTarget, sig);

    if (!authorized) {
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        try {
          await adminAuth.verifyIdToken(authHeader.slice(7).trim());
          authorized = true;
        } catch {
          authorized = false;
        }
      }
    }

    if (!authorized) {
      res.status(403).json({ error: 'Unauthorized avatar access.', source: 'storage' });
      return;
    }

    const resolvedPath = path.resolve(UPLOADS_DIR, 'avatars', uid, filename);
    const expectedPrefix = path.resolve(UPLOADS_DIR, 'avatars', uid) + path.sep;
    if (!resolvedPath.startsWith(expectedPrefix)) {
      res.status(403).json({ error: 'Forbidden file path.', source: 'storage' });
      return;
    }

    if (!fs.existsSync(resolvedPath)) {
      res.status(404).json({ error: 'Profile photo not found.', source: 'storage' });
      return;
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(resolvedPath);
  });

  // Secure media serving with HMAC signature or Bearer verification + path confinement + HTTP Range support
  app.get('/api/media/:filename', async (req: Request, res: Response) => {
    const filename = path.basename(String(req.params.filename || ''));
    if (!filename || filename.startsWith('.') || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
      res.status(400).json({ error: 'Invalid filename.' });
      return;
    }

    const sig = typeof req.query.sig === 'string' ? req.query.sig : '';
    let authorized = verifyMediaSignature(filename, sig);

    if (!authorized) {
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        try {
          await adminAuth.verifyIdToken(authHeader.slice(7).trim());
          authorized = true;
        } catch {
          authorized = false;
        }
      }
    }

    if (!authorized) {
      res.status(403).json({ error: 'Unauthorized media access.' });
      return;
    }

    const resolvedPath = path.resolve(UPLOADS_DIR, filename);
    if (!resolvedPath.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(403).json({ error: 'Forbidden file path.' });
      return;
    }

    if (!fs.existsSync(resolvedPath)) {
      res.status(404).json({ error: 'Media file not found.' });
      return;
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Accept-Ranges', 'bytes');

    if (req.query.download === '1') {
      res.download(resolvedPath, filename);
      return;
    }

    res.sendFile(resolvedPath);
  });

  // Delete ephemeral / View Once media file after consumption or message deletion
  app.delete('/api/media/:filename', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const filename = path.basename(String(req.params.filename || ''));
    if (!filename || filename.startsWith('.') || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
      res.status(400).json({ error: 'Invalid filename.' });
      return;
    }
    const sig = typeof req.query.sig === 'string' ? req.query.sig : '';
    if (!verifyMediaSignature(filename, sig)) {
      res.status(403).json({ error: 'Valid media signature required to delete media.' });
      return;
    }
    const resolvedPath = path.resolve(UPLOADS_DIR, filename);
    if (!resolvedPath.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(403).json({ error: 'Forbidden file path.' });
      return;
    }
    try {
      if (fs.existsSync(resolvedPath)) {
        fs.unlinkSync(resolvedPath);
      }
      res.json({ ok: true, deleted: true });
    } catch {
      res.status(500).json({ error: 'Failed to delete media file.' });
    }
  });

  // Sync user's blocked UIDs for server-side call/push enforcement
  app.post('/api/push/block-sync', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = req.authUid!;
    const blockedUids = Array.isArray(req.body?.blockedUids)
      ? req.body.blockedUids.filter((id: unknown): id is string => typeof id === 'string' && id.length <= 128)
      : [];
    blockedPeersByUid.set(uid, new Set(blockedUids.slice(0, 500)));
    res.json({ ok: true, count: blockedPeersByUid.get(uid)?.size || 0 });
  });

  // Register FCM Web Push token & notification privacy preferences
  app.post('/api/push/register', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = req.authUid!;
    const { token, notifySound, notifyVibrate, hideLockedPreviews } = req.body || {};
    if (typeof token === 'string' && token.trim().length > 10 && token.trim().length <= 512) {
      let set = fcmTokensByUid.get(uid);
      if (!set) {
        set = new Set<string>();
        fcmTokensByUid.set(uid, set);
      }
      set.add(token.trim());
    }
    pushPrefsByUid.set(uid, {
      notifySound: typeof notifySound === 'boolean' ? notifySound : true,
      notifyVibrate: typeof notifyVibrate === 'boolean' ? notifyVibrate : true,
      hideLockedPreviews: typeof hideLockedPreviews === 'boolean' ? hideLockedPreviews : true,
    });
    res.json({
      ok: true,
      tokenCount: fcmTokensByUid.get(uid)?.size || 0,
      fcmServerEnabled: runtimeEnv.fcmServerEnabled,
    });
  });

  // Dispatch background FCM Web Push (calls & messages) while enforcing block rules
  app.post('/api/push/send', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const senderUid = req.authUid!;
    const {
      targetUids,
      kind,
      convId,
      callId,
      callType,
      callerName,
      callerPhoto,
      title,
      body,
      lockedChat,
    } = req.body || {};

    const targets = Array.isArray(targetUids)
      ? targetUids.filter((id: unknown): id is string => typeof id === 'string' && id !== senderUid)
      : [];

    if (targets.length === 0) {
      res.json({ ok: true, sent: 0, reason: 'no_targets' });
      return;
    }

    const tokensToSend: string[] = [];
    for (const targetUid of targets.slice(0, 50)) {
      if (isBlockedPair(senderUid, targetUid)) continue;
      const set = fcmTokensByUid.get(targetUid);
      if (set) {
        for (const tkn of set.values()) {
          tokensToSend.push(tkn);
        }
      }
    }

    if (tokensToSend.length === 0) {
      res.json({ ok: true, sent: 0, reason: 'no_registered_tokens' });
      return;
    }

    if (!runtimeEnv.fcmServerEnabled) {
      res.json({ ok: true, sent: 0, reason: 'fcm_admin_disabled' });
      return;
    }

    try {
      const response = await adminMessaging.sendEachForMulticast({
        tokens: tokensToSend.slice(0, 500),
        data: {
          kind: typeof kind === 'string' ? kind : 'message',
          convId: typeof convId === 'string' ? convId : '',
          callId: typeof callId === 'string' ? callId : '',
          callType: typeof callType === 'string' ? callType : 'voice',
          callerId: senderUid,
          callerName: typeof callerName === 'string' ? callerName.slice(0, 80) : '',
          callerPhoto: typeof callerPhoto === 'string' ? callerPhoto.slice(0, 1000) : '',
          title: typeof title === 'string' ? title.slice(0, 80) : 'WAQAS CHAT',
          body: typeof body === 'string' ? body.slice(0, 200) : 'New message',
          lockedChat: lockedChat === true ? 'true' : 'false',
        },
        webpush: {
          headers: {
            Urgency: 'high',
          },
        },
      });
      res.json({
        ok: true,
        sent: response.successCount,
        failed: response.failureCount,
      });
    } catch (err) {
      console.warn('[WAQAS PUSH] FCM send failed (check Admin IAM Messaging permissions):', err);
      res.json({ ok: false, sent: 0, reason: 'fcm_admin_credentials_unavailable' });
    }
  });

  const pairingCreateLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many device pairing QR requests. Please wait a few minutes.' },
  });

  // New device requests a single-use short-lived QR pairing token (no secrets or user info)
  app.post('/api/devices/pairing/create', pairingCreateLimiter, (req, res) => {
    pruneExpiredPairingSessions();
    const { deviceName, osType, browserName } = detectDeviceMeta(
      req.headers['user-agent'] || '',
      req.body?.osType,
      req.body?.deviceName
    );
    const pairId = crypto.randomBytes(12).toString('base64url');
    const nonce = crypto.randomBytes(18).toString('base64url');
    const now = Date.now();
    const session: DevicePairingSession = {
      pairId,
      nonce,
      deviceName,
      osType,
      browserName,
      status: 'pending',
      createdAtMs: now,
      expiresAtMs: now + DEVICE_PAIRING_TTL_MS,
    };
    devicePairingSessions.set(pairId, session);
    res.status(201).json({
      pairId,
      nonce,
      deviceName,
      osType,
      expiresAtMs: session.expiresAtMs,
    });
  });

  // Main phone inspects scanned QR pairing request before owner confirms
  app.get('/api/devices/pairing/inspect/:pairId', requireFirebaseAuth, (req, res) => {
    pruneExpiredPairingSessions();
    const pairId = String(req.params.pairId || '').trim();
    const nonce = typeof req.query.nonce === 'string' ? req.query.nonce.trim() : '';
    const session = devicePairingSessions.get(pairId);
    if (!session || !timingSafeMatch(session.nonce, nonce)) {
      res.status(404).json({ error: 'QR code is invalid or no longer active.' });
      return;
    }
    if (Date.now() > session.expiresAtMs) {
      devicePairingSessions.delete(pairId);
      res.status(410).json({ error: 'QR code has expired. Generate a fresh QR code on the new device.' });
      return;
    }
    if (session.status !== 'pending') {
      res.status(409).json({ error: 'This QR code has already been used.' });
      return;
    }
    res.json({
      pairId: session.pairId,
      deviceName: session.deviceName,
      osType: session.osType,
      browserName: session.browserName,
      expiresAtMs: session.expiresAtMs,
      status: session.status,
    });
  });

  // Main phone approves or rejects linking after biometric/PIN confirmation
  app.post('/api/devices/pairing/approve', requireFirebaseAuth, async (req: AuthenticatedRequest, res) => {
    pruneExpiredPairingSessions();
    const { pairId, nonce, deviceId, action } = req.body || {};
    if (typeof pairId !== 'string' || typeof nonce !== 'string') {
      res.status(400).json({ error: 'Invalid pairing approval payload.' });
      return;
    }
    const session = devicePairingSessions.get(pairId.trim());
    if (!session || !timingSafeMatch(session.nonce, nonce.trim())) {
      res.status(404).json({ error: 'QR pairing session not found or nonce mismatch.' });
      return;
    }
    if (Date.now() > session.expiresAtMs) {
      devicePairingSessions.delete(pairId);
      res.status(410).json({ error: 'QR code expired before approval.' });
      return;
    }
    if (session.status !== 'pending') {
      res.status(409).json({ error: 'QR code has already been processed.' });
      return;
    }

    if (action === 'reject') {
      session.status = 'rejected';
      res.json({ ok: true, status: 'rejected' });
      return;
    }

    const uid = req.authUid!;
    const cleanDeviceId =
      typeof deviceId === 'string' && /^[a-zA-Z0-9_-]{6,64}$/.test(deviceId)
        ? deviceId
        : `dev_${crypto.randomUUID().slice(0, 12)}`;

    let customToken: string | null = null;
    let customTokenMode: 'custom_token' | 'owner_reauth_required' = 'owner_reauth_required';

    if (runtimeEnv.customTokenLinkingEnabled) {
      try {
        customToken = await adminAuth.createCustomToken(uid, {
          linkedDeviceId: cleanDeviceId,
        });
        customTokenMode = 'custom_token';
      } catch (err) {
        console.warn('[WAQAS LINKED DEVICES] Custom token creation unavailable (IAM SignBlob not configured):', err);
      }
    }

    session.status = 'approved';
    session.approvedUid = uid;
    session.approvedDeviceId = cleanDeviceId;
    session.approvedEmailHint = req.authEmail ? req.authEmail.replace(/(^.).*(@.*$)/, '$1***$2') : '';
    session.customToken = customToken;
    session.customTokenMode = customTokenMode;

    // Broadcast real-time security notification to owner's active sessions
    sendToUid(uid, {
      type: 'notify:event',
      kind: 'device_linked',
      title: 'Security Alert: New Device Linked',
      body: `${session.deviceName} (${session.osType}) was approved for your WAQAS CHAT account.`,
    });

    res.json({
      ok: true,
      status: 'approved',
      deviceId: cleanDeviceId,
      deviceName: session.deviceName,
      osType: session.osType,
      browserName: session.browserName,
      customTokenMode,
    });
  });

  // New device polls once-per-2s until main phone approves/rejects, burning token after claim
  app.get('/api/devices/pairing/status/:pairId', (req, res) => {
    pruneExpiredPairingSessions();
    const pairId = String(req.params.pairId || '').trim();
    const nonce = typeof req.query.nonce === 'string' ? req.query.nonce.trim() : '';
    const session = devicePairingSessions.get(pairId);
    if (!session || !timingSafeMatch(session.nonce, nonce)) {
      res.status(404).json({ status: 'expired', error: 'Pairing session not found.' });
      return;
    }
    if (Date.now() > session.expiresAtMs && session.status === 'pending') {
      devicePairingSessions.delete(pairId);
      res.json({ status: 'expired' });
      return;
    }
    if (session.status === 'pending') {
      res.json({ status: 'pending', expiresAtMs: session.expiresAtMs });
      return;
    }
    if (session.status === 'rejected') {
      devicePairingSessions.delete(pairId);
      res.json({ status: 'rejected' });
      return;
    }
    if (session.status === 'approved') {
      const payload = {
        status: 'approved',
        deviceId: session.approvedDeviceId,
        deviceName: session.deviceName,
        osType: session.osType,
        approvedUid: session.approvedUid,
        approvedEmailHint: session.approvedEmailHint || '',
        customToken: session.customToken || null,
        customTokenMode: session.customTokenMode || 'owner_reauth_required',
      };
      // Single-use guarantee: consume & burn immediately upon retrieval
      session.status = 'consumed';
      session.customToken = null;
      devicePairingSessions.delete(pairId);
      res.json(payload);
      return;
    }
    res.status(410).json({ status: 'expired' });
  });

  // Owner revokes a linked device immediately (kicks active WebSocket sessions)
  app.post('/api/devices/revoke', requireFirebaseAuth, (req: AuthenticatedRequest, res) => {
    const uid = req.authUid!;
    const { deviceId } = req.body || {};
    if (typeof deviceId !== 'string' || !/^[a-zA-Z0-9_-]{6,64}$/.test(deviceId)) {
      res.status(400).json({ error: 'Invalid deviceId.' });
      return;
    }
    let map = revokedDevicesByUid.get(uid);
    if (!map) {
      map = new Map<string, number>();
      revokedDevicesByUid.set(uid, map);
    }
    map.set(deviceId, Date.now());

    const sessions = userSessions.get(uid);
    let closedCount = 0;
    if (sessions) {
      for (const s of Array.from(sessions.values())) {
        if (s.deviceId === deviceId || s.sessionId === deviceId) {
          try {
            if (s.ws.readyState === WebSocket.OPEN) {
              s.ws.send(JSON.stringify({ type: 'device:revoked', deviceId }));
              s.ws.close(4009, 'Device removed by account owner');
            }
          } catch {
            // ignore
          }
          detachSession(uid, s.sessionId, s.ws);
          closedCount += 1;
        }
      }
    }
    res.json({ ok: true, revokedDeviceId: deviceId, disconnectedSockets: closedCount });
  });

  const server = http.createServer(app);

  // Real-time WebSocket server for WebRTC signaling, typing indicators, and multi-device presence
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    try {
      const reqUrl = new URL(request.url || '/', 'http://localhost');
      if (reqUrl.pathname === '/ws') {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
        return;
      }
      if (reqUrl.pathname !== '/__vite_hmr') {
        socket.destroy();
      }
    } catch {
      socket.destroy();
    }
  });

  type ServerPresenceActivity = 'active' | 'online';
  interface ActiveWsSession {
    ws: WebSocket;
    uid: string;
    sessionId: string;
    deviceId: string;
    activity: ServerPresenceActivity;
    platform: string;
    connectedAtMs: number;
    lastAliveAtMs: number;
    isAlive: boolean;
  }

  // uid -> Map<sessionId, ActiveWsSession>
  const userSessions = new Map<string, Map<string, ActiveWsSession>>();
  // Server-authoritative lastSeen timestamp per UID (never trusted from client clocks)
  const serverLastSeenByUid = new Map<string, number>();

  function getUserOpenSockets(uid: string): WebSocket[] {
    const sessions = userSessions.get(uid);
    if (!sessions) return [];
    const list: WebSocket[] = [];
    for (const s of sessions.values()) {
      if (s.ws.readyState === WebSocket.OPEN) {
        list.push(s.ws);
      }
    }
    return list;
  }

  function sendToUid(uid: string, payload: unknown): boolean {
    const sockets = getUserOpenSockets(uid);
    if (sockets.length === 0) return false;
    const serialized = JSON.stringify(payload);
    let delivered = false;
    for (const sock of sockets) {
      sock.send(serialized);
      delivered = true;
    }
    return delivered;
  }

  function getAggregatePresence(uid: string): {
    uid: string;
    online: boolean;
    activity: 'active' | 'online' | 'offline';
    sessionCount: number;
    lastSeenMs: number | null;
    ts: number;
  } {
    const sessions = userSessions.get(uid);
    const now = Date.now();
    if (!sessions || sessions.size === 0) {
      return {
        uid,
        online: false,
        activity: 'offline',
        sessionCount: 0,
        lastSeenMs: serverLastSeenByUid.get(uid) ?? null,
        ts: now,
      };
    }
    let hasActive = false;
    let openCount = 0;
    for (const s of sessions.values()) {
      if (s.ws.readyState === WebSocket.OPEN) {
        openCount += 1;
        if (s.activity === 'active') {
          hasActive = true;
        }
      }
    }
    if (openCount === 0) {
      return {
        uid,
        online: false,
        activity: 'offline',
        sessionCount: 0,
        lastSeenMs: serverLastSeenByUid.get(uid) ?? null,
        ts: now,
      };
    }
    return {
      uid,
      online: true,
      activity: hasActive ? 'active' : 'online',
      sessionCount: openCount,
      lastSeenMs: serverLastSeenByUid.get(uid) ?? null,
      ts: now,
    };
  }

  function buildPresenceSnapshotPayload() {
    const onlineUids: string[] = [];
    const presenceSnapshot: Array<{
      uid: string;
      online: boolean;
      activity: 'active' | 'online' | 'offline';
      sessionCount: number;
      lastSeenMs: number | null;
      ts: number;
    }> = [];

    for (const uid of userSessions.keys()) {
      const agg = getAggregatePresence(uid);
      if (agg.online) {
        onlineUids.push(uid);
        presenceSnapshot.push(agg);
      }
    }

    const recentLastSeen: Record<string, number> = {};
    for (const [uid, ts] of serverLastSeenByUid.entries()) {
      recentLastSeen[uid] = ts;
    }

    return {
      onlineUids,
      presenceSnapshot,
      recentLastSeen,
      serverNowMs: Date.now(),
    };
  }

  function broadcastPresence(uid: string): void {
    const agg = getAggregatePresence(uid);
    const msg = JSON.stringify({
      type: 'presence:update',
      ...agg,
    });
    for (const sessions of userSessions.values()) {
      for (const s of sessions.values()) {
        if (s.ws.readyState === WebSocket.OPEN) {
          s.ws.send(msg);
        }
      }
    }
  }

  function detachSession(uid: string, sessionId: string, expectedWs: WebSocket): void {
    const sessions = userSessions.get(uid);
    if (!sessions) return;
    const current = sessions.get(sessionId);
    if (!current || current.ws !== expectedWs) return;

    sessions.delete(sessionId);
    if (sessions.size === 0) {
      userSessions.delete(uid);
      serverLastSeenByUid.set(uid, Date.now());
    }
    broadcastPresence(uid);
  }

  const heartbeatInterval = setInterval(() => {
    for (const sessions of userSessions.values()) {
      for (const session of sessions.values()) {
        if (session.ws.readyState !== WebSocket.OPEN) {
          detachSession(session.uid, session.sessionId, session.ws);
          continue;
        }
        if (!session.isAlive) {
          session.ws.terminate();
          detachSession(session.uid, session.sessionId, session.ws);
          continue;
        }
        session.isAlive = false;
        try {
          session.ws.ping();
        } catch {
          session.ws.terminate();
          detachSession(session.uid, session.sessionId, session.ws);
        }
      }
    }
  }, 15000);
  heartbeatInterval.unref?.();

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  wss.on('connection', (ws) => {
    let authedUid: string | null = null;
    let boundSessionId = '';
    const authTimeout = setTimeout(() => {
      if (!authedUid) {
        try {
          ws.send(
            JSON.stringify({
              type: 'auth:error',
              code: 4001,
              message: 'WebSocket authentication timed out.',
            })
          );
        } catch {
          // ignore
        }
        ws.close(4001, 'Authentication timeout');
      }
    }, 8000);

    ws.on('error', (err) => {
      console.warn('[WS socket error]', err instanceof Error ? err.message : String(err));
    });

    ws.on('pong', () => {
      if (!authedUid || !boundSessionId) return;
      const s = userSessions.get(authedUid)?.get(boundSessionId);
      if (s && s.ws === ws) {
        s.isAlive = true;
        s.lastAliveAtMs = Date.now();
      }
    });

    ws.on('message', async (raw) => {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (data.type === 'ping') {
        try {
          ws.send(JSON.stringify({ type: 'pong', serverNowMs: Date.now() }));
        } catch {
          // ignore
        }
        return;
      }

      if (data.type === 'auth' && typeof data.token === 'string') {
        try {
          const decoded = await adminAuth.verifyIdToken(data.token);
          const isVerified =
            decoded.email_verified === true ||
            decoded.firebase?.sign_in_provider === 'phone';
          if (!isVerified) {
            try {
              ws.send(
                JSON.stringify({
                  type: 'auth:error',
                  code: 4003,
                  message: 'Account email or phone verification is required.',
                })
              );
            } catch {
              // ignore
            }
            ws.close(4003, 'Identity not verified');
            return;
          }
          clearTimeout(authTimeout);
          authedUid = decoded.uid;
          boundSessionId =
            typeof data.sessionId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(data.sessionId)
              ? data.sessionId
              : crypto.randomUUID();
          const boundDeviceId =
            typeof data.deviceId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(data.deviceId)
              ? data.deviceId
              : boundSessionId;
          const revokedAt = revokedDevicesByUid.get(authedUid)?.get(boundDeviceId);
          if (revokedAt) {
            ws.send(JSON.stringify({ type: 'device:revoked', deviceId: boundDeviceId }));
            ws.close(4009, 'Device access has been revoked');
            return;
          }
          const activity: ServerPresenceActivity =
            data.activity === 'online' ? 'online' : 'active';
          const platform =
            typeof data.platform === 'string' ? data.platform.slice(0, 32) : 'web';

          let sessions = userSessions.get(authedUid);
          if (!sessions) {
            sessions = new Map<string, ActiveWsSession>();
            userSessions.set(authedUid, sessions);
          }

          // Deduplicate same sessionId if client reconnected before stale socket closed
          const previous = sessions.get(boundSessionId);
          if (previous && previous.ws !== ws) {
            try {
              previous.ws.close(4000, 'Replaced by newer session connection');
            } catch {
              // ignore
            }
          }

          const now = Date.now();
          sessions.set(boundSessionId, {
            ws,
            uid: authedUid,
            sessionId: boundSessionId,
            deviceId: boundDeviceId,
            activity,
            platform,
            connectedAtMs: now,
            lastAliveAtMs: now,
            isAlive: true,
          });

          ws.send(
            JSON.stringify({
              type: 'auth:ok',
              uid: authedUid,
              sessionId: boundSessionId,
              ...buildPresenceSnapshotPayload(),
            })
          );
          broadcastPresence(authedUid);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.warn('[WS auth rejected]', reason);
          try {
            ws.send(
              JSON.stringify({
                type: 'auth:error',
                code: 4002,
                message: 'Authentication token rejected or expired.',
              })
            );
          } catch {
            // ignore
          }
          ws.close(4002, 'Invalid token');
        }
        return;
      }

      if (!authedUid || !boundSessionId) return;

      const currentSession = userSessions.get(authedUid)?.get(boundSessionId);
      if (currentSession && currentSession.ws === ws) {
        currentSession.isAlive = true;
        currentSession.lastAliveAtMs = Date.now();
      }

      switch (data.type) {
        case 'typing': {
          const targetUids = Array.isArray(data.targetUids)
            ? data.targetUids.filter((id): id is string => typeof id === 'string')
            : [];
          for (const targetUid of targetUids) {
            if (targetUid !== authedUid) {
              sendToUid(targetUid, {
                type: 'typing',
                convId: data.convId,
                senderId: authedUid,
                senderName: data.senderName,
                isTyping: Boolean(data.isTyping),
              });
            }
          }
          break;
        }

        case 'call:invite': {
          if (typeof data.targetUid !== 'string') break;
          if (isBlockedPair(authedUid, data.targetUid)) {
            ws.send(
              JSON.stringify({
                type: 'call:blocked',
                callId: data.callId,
                targetUid: data.targetUid,
              })
            );
            break;
          }
          const delivered = sendToUid(data.targetUid, {
            type: 'call:invite',
            callId: data.callId,
            callerId: authedUid,
            callerName: data.callerName,
            callerPhoto: data.callerPhoto,
            callType: data.callType,
            offer: data.offer,
          });
          if (!delivered) {
            ws.send(
              JSON.stringify({
                type: 'call:target_offline',
                callId: data.callId,
                targetUid: data.targetUid,
              })
            );
          }
          break;
        }

        case 'call:ringing':
        case 'call:answer':
        case 'call:ice':
        case 'call:reject':
        case 'call:hangup': {
          if (typeof data.targetUid !== 'string') break;
          sendToUid(data.targetUid, {
            ...data,
            fromUid: authedUid,
          });
          break;
        }

        case 'notify:event': {
          const targetUids = Array.isArray(data.targetUids)
            ? data.targetUids.filter((id): id is string => typeof id === 'string')
            : [];
          for (const targetUid of targetUids) {
            if (targetUid !== authedUid && !isBlockedPair(authedUid, targetUid)) {
              sendToUid(targetUid, {
                type: 'notify:event',
                convId: data.convId,
                title: data.title,
                body: data.body,
                kind: data.kind,
              });
            }
          }
          break;
        }

        case 'presence:activity': {
          if (currentSession && currentSession.ws === ws) {
            const nextActivity: ServerPresenceActivity =
              data.activity === 'online' ? 'online' : 'active';
            if (currentSession.activity !== nextActivity) {
              currentSession.activity = nextActivity;
              broadcastPresence(authedUid);
            }
          }
          break;
        }

        case 'presence:heartbeat': {
          if (currentSession && currentSession.ws === ws) {
            const nextActivity: ServerPresenceActivity =
              data.activity === 'online' ? 'online' : 'active';
            const changed = currentSession.activity !== nextActivity;
            currentSession.activity = nextActivity;
            if (changed) {
              broadcastPresence(authedUid);
            }
          }
          ws.send(JSON.stringify({ type: 'presence:pong', serverNowMs: Date.now() }));
          break;
        }

        case 'presence:closing':
        case 'presence:logout': {
          detachSession(authedUid, boundSessionId, ws);
          break;
        }

        case 'presence:ping':
        case 'presence:refresh': {
          ws.send(
            JSON.stringify({
              type: 'presence:list',
              ...buildPresenceSnapshotPayload(),
            })
          );
          break;
        }
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      if (authedUid && boundSessionId) {
        detachSession(authedUid, boundSessionId, ws);
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: process.env.DISABLE_HMR !== 'true',
        ws: {
          server,
          path: '/__vite_hmr',
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, 'dist');

    // Explicit PWA manifest handler (never allow SPA fallback HTML)
    app.get(['/manifest.webmanifest', '/manifest.json'], (_req, res) => {
      const manifestPath = path.join(distDir, 'manifest.webmanifest');
      if (!fs.existsSync(manifestPath)) {
        res.status(404).json({ error: 'Web App Manifest not found.' });
        return;
      }
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(manifestPath);
    });

    // Explicit Service Worker handlers (always fresh, proper JS MIME, scope '/')
    app.get(['/sw.js', '/registerSW.js', '/push-sw.js'], (req, res) => {
      const fileName = path.basename(req.path);
      const swPath = path.join(distDir, fileName);
      if (!fs.existsSync(swPath)) {
        res.status(404).type('application/javascript').send('// Service worker not built');
        return;
      }
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(swPath);
    });

    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.webmanifest')) {
            res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
          } else if (
            filePath.endsWith('sw.js') ||
            filePath.endsWith('push-sw.js') ||
            filePath.endsWith('registerSW.js') ||
            path.basename(filePath).startsWith('workbox-')
          ) {
            res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
            res.setHeader('Service-Worker-Allowed', '/');
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (/\.(png|svg|ico|webp|jpg|jpeg)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=86400');
          }
        },
      })
    );

    // SPA HTML fallback strictly for route navigations — never return HTML for missing PWA/asset files
    app.get('*', (req, res) => {
      const ext = path.extname(req.path).toLowerCase();
      if (
        req.path.startsWith('/api/') ||
        req.path.startsWith('/ws') ||
        (ext && ext !== '.html')
      ) {
        res.status(404).json({ error: 'Resource not found.' });
        return;
      }
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Clean orphaned temp uploads and schedule status media expiry sweeps
  try {
    for (const f of fs.readdirSync(TMP_UPLOADS_DIR)) safeUnlink(path.resolve(TMP_UPLOADS_DIR, f));
  } catch {
    // ignore
  }
  if (CLOUDINARY_ENABLED) {
    setTimeout(() => void sweepExpiredStatusMedia(), 60_000).unref();
    setInterval(() => void sweepExpiredStatusMedia(), 60 * 60 * 1000).unref();
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`WAQAS CHAT server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start WAQAS CHAT server:', err);
  process.exit(1);
});
