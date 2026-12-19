import 'dotenv/config';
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
import os from 'os';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import {
  CLOUDINARY_CONFIG_MESSAGE,
  CLOUDINARY_CONFIG_REASON,
  CLOUDINARY_ENABLED,
  CLOUDINARY_LIMITS_BYTES,
  deleteStatusAssetByUrl,
  describeCloudinaryError,
  logCloudinaryError,
  maxBytesForMime,
  parsePurpose,
  pushFileToCloudinary,
  safeUnlink,
  sizeLimitMessage,
  sniffMediaKind,
  sweepExpiredStatusMedia,
  checkCloudinaryAuth,
  getCloudinaryAuthStatus,
  TMP_UPLOADS_DIR,
  UploadPurpose,
} from './server/cloudinaryMedia';
import {
  downloadSocialVideoToTempFile,
  inspectSocialVideoSource,
} from './server/socialVideoResolver';
import { whatsappBridge } from './server/whatsappService';

dotenv.config();

const IS_RAILWAY = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_SERVICE_ID ||
    process.env.RAILWAY_PUBLIC_DOMAIN
);
const REQUIRE_PERSISTENT_MEDIA_STORAGE =
  IS_RAILWAY ||
  (process.env.NODE_ENV === 'production' && process.env.ALLOW_LOCAL_MEDIA_FALLBACK !== 'true');
const MEDIA_STORAGE_PROVIDER: 'cloudinary' | 'local_disk_fallback' | 'unconfigured' =
  CLOUDINARY_ENABLED
    ? 'cloudinary'
    : REQUIRE_PERSISTENT_MEDIA_STORAGE
      ? 'unconfigured'
      : 'local_disk_fallback';
const UNCONFIGURED_MEDIA_MESSAGE =
  CLOUDINARY_CONFIG_REASON === 'partial_vars' || CLOUDINARY_CONFIG_REASON === 'invalid_url'
    ? `Media storage is not configured properly on the server. ${CLOUDINARY_CONFIG_MESSAGE}`
    : 'Media storage is not configured on the server yet. Please set CLOUDINARY_URL (or CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET) in Railway Variables and redeploy.';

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
  mediaStorageProvider: MEDIA_STORAGE_PROVIDER,
  cloudinaryConfigured: CLOUDINARY_ENABLED,
  cloudinaryReason: CLOUDINARY_CONFIG_REASON,
  isRailway: IS_RAILWAY,
  maxMediaUploadMb: MAX_MEDIA_UPLOAD_MB,
});
if (runtimeEnv.warnings.length > 0) {
  console.warn('[WAQAS ENV] Configuration notices:', runtimeEnv.warnings);
}
if (!CLOUDINARY_ENABLED && REQUIRE_PERSISTENT_MEDIA_STORAGE) {
  console.error(`[WAQAS MEDIA] ${UNCONFIGURED_MEDIA_MESSAGE}`);
}
if (CLOUDINARY_ENABLED) {
  // Periodic background cleanup of expired (25h+) Cloudinary status assets
  const statusSweepInterval = setInterval(() => {
    void sweepExpiredStatusMedia();
  }, 6 * 60 * 60 * 1000);
  statusSweepInterval.unref?.();
  // Verify credentials against Cloudinary at startup and hourly (status only, no secrets) so
  // a rejected key shows up in logs and /api/health instead of only in user-facing upload errors.
  void checkCloudinaryAuth();
  const authInterval = setInterval(() => void checkCloudinaryAuth(), 60 * 60 * 1000);
  authInterval.unref?.();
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
  } catch (err) {
    console.warn(
      '[WAQAS AUTH] ID token verification failed:',
      err instanceof Error ? err.message : 'unknown'
    );
    res.status(401).json({ error: 'Invalid or expired authentication token.' });
  }
}

// Allowed upload MIME types & extensions
const AVATAR_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
]);

function inferMediaMimeByExtension(filename: string): string {
  const ext = path.extname(filename || '').toLowerCase();
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.heic':
      return 'image/heic';
    case '.heif':
      return 'image/heif';
    case '.mp4':
    case '.m4v':
      return 'video/mp4';
    case '.mov':
      return 'video/quicktime';
    case '.webm':
      return 'video/webm';
    case '.mkv':
      return 'video/x-matroska';
    case '.3gp':
      return 'video/3gpp';
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
      return 'audio/mp4';
    case '.ogg':
      return 'audio/ogg';
    case '.wav':
      return 'audio/wav';
    case '.pdf':
      return 'application/pdf';
    default:
      return '';
  }
}

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'video/mp4',
  'video/mp4v-es',
  'video/x-m4v',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'video/3gpp',
  'video/3gpp2',
  'video/mpeg',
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

interface ChunkUploadMeta {
  uploadId: string;
  uid: string;
  purpose?: UploadPurpose;
  filename: string;
  mimeType: string;
  totalSize: number;
  totalChunks: number;
  chunkSize: number;
  createdAtMs: number;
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
    // When Cloudinary is enabled, stage uploads in TMP_UPLOADS_DIR and delete after uploading
    if (CLOUDINARY_ENABLED) {
      if (!fs.existsSync(TMP_UPLOADS_DIR)) {
        fs.mkdirSync(TMP_UPLOADS_DIR, { recursive: true });
      }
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
    const rawMime = (file.mimetype || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const isAvatar = req.query.purpose === 'avatar';
    if (isAvatar) {
      const effectiveMime =
        rawMime && rawMime !== 'application/octet-stream'
          ? rawMime
          : inferMediaMimeByExtension(file.originalname || '');
      if (AVATAR_MIME_TYPES.has(effectiveMime)) {
        cb(null, true);
      } else {
        cb(new Error(`Profile photos must be JPEG, PNG, WebP, or GIF images (received ${effectiveMime || rawMime}).`));
      }
      return;
    }
    if (isAllowedChatMime(rawMime)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${rawMime}`));
    }
  },
});

const avatarUpload = multer({
  storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB cap for profile photos
  },
  fileFilter: (_req, file, cb) => {
    const rawMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
    const effectiveMime =
      rawMime && rawMime !== 'application/octet-stream'
        ? rawMime
        : inferMediaMimeByExtension(file.originalname || '');
    if (AVATAR_MIME_TYPES.has(effectiveMime)) {
      cb(null, true);
    } else {
      cb(new Error(`Profile photos must be JPEG, PNG, WebP, or GIF images (received ${effectiveMime || rawMime}).`));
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

interface NearbyOfflineInviteRecord {
  inviteId: string;
  pairingCode: string;
  hostSecret: string;
  hostIdentity: Record<string, unknown>;
  offerSdp: { type: string; sdp: string };
  answerSdp?: { type: string; sdp: string };
  responderIdentity?: Record<string, unknown>;
  status: 'waiting' | 'accepted' | 'rejected' | 'cancelled' | 'used';
  createdAt: number;
  expiresAt: number;
}

const NEARBY_OFFLINE_MAX_TTL_MS = 10 * 60 * 1000;
const nearbyOfflineInvites = new Map<string, NearbyOfflineInviteRecord>();
const nearbyPairingCodeIndex = new Map<string, string>(); // pairingCode -> inviteId

function pruneNearbyOfflineInvites(): void {
  const now = Date.now();
  for (const [id, rec] of nearbyOfflineInvites.entries()) {
    // Retain briefly for clear "expired" / "cancelled" errors up to 15 min
    if (rec.expiresAt + 15 * 60 * 1000 < now) {
      nearbyOfflineInvites.delete(id);
      if (nearbyPairingCodeIndex.get(rec.pairingCode) === id) {
        nearbyPairingCodeIndex.delete(rec.pairingCode);
      }
    }
  }
}

function normalizeNearbyCode(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\s-]+/g, '').trim();
}

const SHARE_TMP_DIR = path.resolve(UPLOADS_DIR, '.share-tmp');
if (!fs.existsSync(SHARE_TMP_DIR)) {
  fs.mkdirSync(SHARE_TMP_DIR, { recursive: true });
}
const SHARE_ONLINE_TTL_MS = 20 * 60 * 1000;

interface OnlineShareFileMeta {
  fileIndex: number;
  itemId: string;
  fileName: string;
  kind: string;
  subcategory: string;
  folderName: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string;
  packageName?: string;
  totalChunks: number;
  uploadedChunks: number[];
  uploadCompleted: boolean;
}

interface OnlineShareSessionRecord {
  sessionId: string;
  pairingCode: string;
  senderUid: string;
  senderName: string;
  senderDevice: string;
  receiverUid?: string;
  receiverName?: string;
  status: 'waiting-peer' | 'accepted' | 'rejected' | 'cancelled' | 'completed';
  totalFiles: number;
  totalBytes: number;
  files: OnlineShareFileMeta[];
  createdAtMs: number;
  expiresAtMs: number;
}

const onlineShareSessions = new Map<string, OnlineShareSessionRecord>();
const onlineShareCodeIndex = new Map<string, string>();

function pruneOnlineShareSessions(): void {
  const now = Date.now();
  for (const [id, rec] of onlineShareSessions.entries()) {
    if (rec.expiresAtMs < now || rec.status === 'cancelled' || rec.status === 'rejected') {
      if (rec.expiresAtMs + 60 * 1000 < now) {
        onlineShareSessions.delete(id);
        if (onlineShareCodeIndex.get(rec.pairingCode) === id) {
          onlineShareCodeIndex.delete(rec.pairingCode);
        }
        try {
          fs.rmSync(path.resolve(SHARE_TMP_DIR, id), { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }
}

function getLocalLanUrls(port: number): string[] {
  const urls: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const addrs of Object.values(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        urls.push(`http://${addr.address}:${port}`);
      }
    }
  }
  return Array.from(new Set(urls)).slice(0, 4);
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
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        const reqUrl = (req as express.Request).originalUrl || (req as express.Request).url || '';
        if (reqUrl.startsWith('/api/whatsapp/webhook')) {
          (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
        }
      },
    })
  );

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
      mediaStorageProvider: MEDIA_STORAGE_PROVIDER,
      cloudinaryConfigured: CLOUDINARY_ENABLED,
      cloudinaryReason: CLOUDINARY_CONFIG_REASON,
      cloudinaryAuth: getCloudinaryAuthStatus(),
      persistentMediaStorageRequired: REQUIRE_PERSISTENT_MEDIA_STORAGE,
      cloudinaryLimitsBytes: CLOUDINARY_ENABLED ? CLOUDINARY_LIMITS_BYTES : null,
      mediaLimits: {
        imageBytes: CLOUDINARY_ENABLED
          ? Math.min(CLOUDINARY_LIMITS_BYTES.image, MAX_MEDIA_UPLOAD_BYTES)
          : MAX_MEDIA_UPLOAD_BYTES,
        videoBytes: CLOUDINARY_ENABLED
          ? Math.min(CLOUDINARY_LIMITS_BYTES.video, MAX_MEDIA_UPLOAD_BYTES)
          : MAX_MEDIA_UPLOAD_BYTES,
        rawBytes: CLOUDINARY_ENABLED
          ? Math.min(CLOUDINARY_LIMITS_BYTES.raw, MAX_MEDIA_UPLOAD_BYTES)
          : MAX_MEDIA_UPLOAD_BYTES,
      },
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

  // Authenticated media upload (supports purpose=avatar|status|chat; permanently stores in Cloudinary when configured)
  app.post(
    '/api/media/upload',
    uploadLimiter,
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      if (!CLOUDINARY_ENABLED && REQUIRE_PERSISTENT_MEDIA_STORAGE) {
        res.status(503).json({ error: UNCONFIGURED_MEDIA_MESSAGE, source: 'storage' });
        return;
      }
      const purpose = parsePurpose(req.query.purpose);
      const isAvatar = purpose === 'avatar';
      const middleware = isAvatar ? avatarUpload.single('file') : upload.single('file');
      middleware(req, res, async (err: unknown) => {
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

        const rawMime = (req.file.mimetype || '').split(';')[0].trim().toLowerCase();
        const effectiveMime =
          rawMime && rawMime !== 'application/octet-stream'
            ? rawMime === 'image/jpg'
              ? 'image/jpeg'
              : rawMime
            : inferMediaMimeByExtension(req.file.originalname || '') ||
              (isAvatar ? 'image/jpeg' : 'application/octet-stream');

        if (CLOUDINARY_ENABLED) {
          const stagedPath = req.file.path;
          try {
            const maxAllowed = maxBytesForMime(effectiveMime, purpose);
            if (req.file.size > maxAllowed) {
              res.status(400).json({
                error: sizeLimitMessage(effectiveMime, purpose),
                source: 'storage',
              });
              return;
            }
            const sniffed = sniffMediaKind(stagedPath);
            if (
              (effectiveMime.startsWith('image/') && sniffed !== 'image') ||
              (effectiveMime.startsWith('video/') && sniffed !== 'video')
            ) {
              res.status(400).json({
                error: 'The selected file does not match a valid photo or video format.',
                source: 'storage',
              });
              return;
            }
            const stored = await pushFileToCloudinary(stagedPath, {
              uid: req.authUid || 'unknown',
              purpose,
              mime: effectiveMime,
              originalName: req.file.originalname,
              size: req.file.size,
            });
            res.status(201).json({
              mediaUrl: stored.mediaUrl,
              mediaName: req.file.originalname.slice(0, 255),
              mediaSize: req.file.size,
              mediaMime: effectiveMime,
            });
          } catch (cloudErr) {
            logCloudinaryError(`upload (${purpose})`, cloudErr);
            res.status(502).json({
              error: describeCloudinaryError(cloudErr),
              source: 'storage',
            });
          } finally {
            safeUnlink(stagedPath);
          }
          return;
        }

        // Local dev / AI Studio preview fallback when CLOUDINARY_URL is not configured
        const filename = req.file.filename;
        if (isAvatar && req.authUid) {
          const safeUid = path.basename(req.authUid).replace(/[^a-zA-Z0-9_-]/g, '');
          const signTarget = `avatars/${safeUid}/${filename}`;
          const sig = signMediaFilename(signTarget);
          const mediaUrl = `/api/media/avatars/${encodeURIComponent(safeUid)}/${encodeURIComponent(filename)}?sig=${sig}`;
          res.status(201).json({
            mediaUrl,
            mediaName: req.file.originalname.slice(0, 255),
            mediaSize: req.file.size,
            mediaMime: effectiveMime,
          });
          return;
        }
        const sig = signMediaFilename(filename);
        const mediaUrl = `/api/media/${encodeURIComponent(filename)}?sig=${sig}`;
        res.status(201).json({
          mediaUrl,
          mediaName: req.file.originalname.slice(0, 255),
          mediaSize: req.file.size,
          mediaMime: effectiveMime,
        });
      });
    }
  );

  // Chunked & resumable upload session endpoints for large files
  app.post(
    '/api/media/upload/init',
    uploadLimiter,
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      if (!CLOUDINARY_ENABLED && REQUIRE_PERSISTENT_MEDIA_STORAGE) {
        res.status(503).json({ error: UNCONFIGURED_MEDIA_MESSAGE, source: 'storage' });
        return;
      }
      pruneStaleChunkUploads();
      const { filename, mimeType, totalSize, totalChunks, purpose: rawPurpose } = req.body || {};
      const purpose = parsePurpose(rawPurpose);
      const cleanName = typeof filename === 'string' && filename.trim() ? filename.trim().slice(0, 255) : 'attachment';
      const rawMime =
        typeof mimeType === 'string' && mimeType.trim()
          ? mimeType.split(';')[0].trim().toLowerCase()
          : '';
      const baseMime =
        rawMime && rawMime !== 'application/octet-stream'
          ? rawMime === 'image/jpg'
            ? 'image/jpeg'
            : rawMime
          : inferMediaMimeByExtension(cleanName) || 'application/octet-stream';

      if (!isAllowedChatMime(baseMime)) {
        res.status(400).json({ error: `Unsupported file type: ${baseMime}`, source: 'storage' });
        return;
      }
      if (typeof totalSize !== 'number' || !Number.isFinite(totalSize) || totalSize <= 0) {
        res.status(400).json({ error: 'Invalid file size.', source: 'storage' });
        return;
      }
      const maxAllowed = CLOUDINARY_ENABLED
        ? maxBytesForMime(baseMime, purpose)
        : MAX_MEDIA_UPLOAD_BYTES;
      if (totalSize > maxAllowed) {
        res.status(400).json({
          error: CLOUDINARY_ENABLED
            ? sizeLimitMessage(baseMime, purpose)
            : `File exceeds the ${MAX_MEDIA_UPLOAD_MB} MB server upload limit.`,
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
        purpose,
        filename: cleanName,
        mimeType: baseMime,
        totalSize,
        totalChunks,
        chunkSize: CHUNK_SIZE_BYTES,
        createdAtMs: Date.now(),
      };
      fs.writeFileSync(path.join(sessionDir, 'meta.json'), JSON.stringify(meta), 'utf-8');
      res.status(201).json({
        uploadId,
        chunkSize: CHUNK_SIZE_BYTES,
        maxBytes: maxAllowed,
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

      if (!CLOUDINARY_ENABLED && REQUIRE_PERSISTENT_MEDIA_STORAGE) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        res.status(503).json({ error: UNCONFIGURED_MEDIA_MESSAGE, source: 'storage' });
        return;
      }

      const purpose = parsePurpose(meta.purpose);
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
        const maxAllowed = CLOUDINARY_ENABLED
          ? maxBytesForMime(meta.mimeType, purpose)
          : MAX_MEDIA_UPLOAD_BYTES;
        if (
          finalStat.size <= 0 ||
          finalStat.size > maxAllowed ||
          finalStat.size !== meta.totalSize
        ) {
          safeUnlink(finalPath);
          res.status(400).json({
            error: `Assembled file size mismatch or exceeds limit (${finalStat.size} vs expected ${meta.totalSize}).`,
            source: 'storage',
          });
          return;
        }
        fs.rmSync(sessionDir, { recursive: true, force: true });

        if (CLOUDINARY_ENABLED) {
          try {
            const sniffed = sniffMediaKind(finalPath);
            if (
              (meta.mimeType.startsWith('image/') && sniffed !== 'image') ||
              (meta.mimeType.startsWith('video/') && sniffed !== 'video')
            ) {
              res.status(400).json({
                error: 'The uploaded file does not match a valid photo or video format.',
                source: 'storage',
              });
              return;
            }
            const stored = await pushFileToCloudinary(finalPath, {
              uid: req.authUid!,
              purpose,
              mime: meta.mimeType,
              originalName: meta.filename,
              size: finalStat.size,
            });
            res.status(201).json({
              mediaUrl: stored.mediaUrl,
              mediaName: meta.filename.slice(0, 255),
              mediaSize: finalStat.size,
              mediaMime: meta.mimeType,
            });
          } catch (cloudErr) {
            logCloudinaryError(`chunked upload (${purpose})`, cloudErr);
            res.status(502).json({
              error: describeCloudinaryError(cloudErr),
              source: 'storage',
            });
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
        safeUnlink(finalPath);
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Failed to assemble uploaded file.',
          source: 'storage',
        });
      }
    }
  );

  // Delete caller's own Cloudinary status asset when a status is deleted or discarded
  app.delete('/api/media/status-asset', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const mediaUrl =
      typeof req.body?.mediaUrl === 'string'
        ? req.body.mediaUrl.trim()
        : typeof req.query.url === 'string'
          ? req.query.url.trim()
          : '';
    if (!mediaUrl || !mediaUrl.startsWith('https://res.cloudinary.com/')) {
      res.status(400).json({ error: 'Valid Cloudinary status URL required.' });
      return;
    }
    if (!CLOUDINARY_ENABLED) {
      res.status(200).json({ ok: false, deleted: false, reason: CLOUDINARY_CONFIG_REASON });
      return;
    }
    try {
      const deleted = await deleteStatusAssetByUrl(mediaUrl, req.authUid);
      res.json({ ok: true, deleted });
    } catch (err) {
      logCloudinaryError('delete status asset', err);
      res.status(502).json({ error: describeCloudinaryError(err) });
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

    const inferredMime = inferMediaMimeByExtension(filename);
    if (inferredMime) {
      res.setHeader('Content-Type', inferredMime);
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

  // --- WAQAS CHANNELS: Server-side mute sync, deduplicated notifications, & invite validation ---
  const mutedChannelsByUid = new Map<string, Set<string>>();
  const recentChannelNotifyKeys = new Map<string, number>();
  const CHANNEL_NOTIFY_DEDUPE_MS = 10 * 60 * 1000;
  const channelNotifyLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many channel notification requests. Please wait a moment.' },
  });

  function pruneChannelNotifyKeys(): void {
    const now = Date.now();
    for (const [k, expiresAt] of recentChannelNotifyKeys.entries()) {
      if (expiresAt <= now) recentChannelNotifyKeys.delete(k);
    }
  }

  app.post('/api/channels/mute-sync', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = req.authUid!;
    const rawIds = Array.isArray(req.body?.mutedChannelIds) ? req.body.mutedChannelIds : [];
    const safeIds = rawIds
      .filter((id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id))
      .slice(0, 500);
    mutedChannelsByUid.set(uid, new Set(safeIds));
    res.json({ ok: true, count: safeIds.length });
  });

  app.get('/api/channels/invite-check/:code', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
    const valid = /^[a-zA-Z0-9_-]{6,32}$/.test(code);
    if (!valid) {
      res.status(400).json({ ok: false, valid: false, error: 'Invalid channel invite code format.' });
      return;
    }
    res.json({ ok: true, valid: true, inviteCode: code });
  });

  app.post(
    '/api/channels/notify',
    channelNotifyLimiter,
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      pruneChannelNotifyKeys();
      const senderUid = req.authUid!;
      const { channelId, postId, channelName, preview, targetUids } = req.body || {};

      if (
        typeof channelId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(channelId) ||
        typeof postId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(postId)
      ) {
        res.status(400).json({ ok: false, error: 'Invalid channelId or postId.' });
        return;
      }

      const safeChannelName =
        typeof channelName === 'string' && channelName.trim()
          ? channelName.trim().slice(0, 80)
          : 'WAQAS Channel';
      const safePreview =
        typeof preview === 'string' && preview.trim()
          ? preview.trim().slice(0, 200)
          : 'New channel update';

      const targets = Array.isArray(targetUids)
        ? Array.from(
            new Set(
              targetUids.filter(
                (id: unknown): id is string =>
                  typeof id === 'string' &&
                  /^[a-zA-Z0-9_-]{1,128}$/.test(id) &&
                  id !== senderUid
              )
            )
          ).slice(0, 200)
        : [];

      if (targets.length === 0) {
        res.json({ ok: true, sent: 0, skipped: 0, reason: 'no_targets' });
        return;
      }

      const now = Date.now();
      const eligibleTokens: string[] = [];
      let skipped = 0;

      for (const targetUid of targets) {
        if (isBlockedPair(senderUid, targetUid)) {
          skipped += 1;
          continue;
        }
        if (mutedChannelsByUid.get(targetUid)?.has(channelId)) {
          skipped += 1;
          continue;
        }
        const dedupeKey = `${channelId}:${postId}:${targetUid}`;
        if ((recentChannelNotifyKeys.get(dedupeKey) || 0) > now) {
          skipped += 1;
          continue;
        }
        recentChannelNotifyKeys.set(dedupeKey, now + CHANNEL_NOTIFY_DEDUPE_MS);

        const set = fcmTokensByUid.get(targetUid);
        if (set) {
          for (const tkn of set.values()) {
            eligibleTokens.push(tkn);
          }
        }
      }

      if (eligibleTokens.length === 0 || !runtimeEnv.fcmServerEnabled) {
        res.json({
          ok: true,
          sent: 0,
          skipped,
          reason: eligibleTokens.length === 0 ? 'no_registered_tokens' : 'fcm_admin_disabled',
        });
        return;
      }

      try {
        const response = await adminMessaging.sendEachForMulticast({
          tokens: eligibleTokens.slice(0, 500),
          data: {
            kind: 'channel',
            channelId,
            postId,
            title: safeChannelName,
            body: safePreview,
          },
          webpush: {
            headers: {
              Urgency: 'normal',
            },
          },
        });
        res.json({
          ok: true,
          sent: response.successCount,
          failed: response.failureCount,
          skipped,
        });
      } catch (err) {
        console.warn('[WAQAS CHANNELS] FCM send failed:', err);
        res.json({ ok: false, sent: 0, skipped, reason: 'fcm_admin_credentials_unavailable' });
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Social Video Link Conversion for existing 24-Hour Status composer
  // Strictly authenticated, rate-limited, SSRF-protected, and honest about
  // platform access restrictions (never bypasses login or private videos).
  // ---------------------------------------------------------------------------
  const socialVideoLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      ok: false,
      code: 'blocked_by_platform',
      message: 'Too many video conversion attempts. Please wait a few minutes and try again.',
      canPickFromPhone: true,
    },
  });

  app.post(
    '/api/status/social-video/inspect',
    requireFirebaseAuth,
    socialVideoLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      if (!rawUrl || rawUrl.length > 2048) {
        res.status(400).json({
          ok: false,
          code: 'invalid_url',
          resolvable: false,
          message: 'Please paste a valid public video link.',
        });
        return;
      }

      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on('close', onClose);
      try {
        const result = await inspectSocialVideoSource(rawUrl, ac.signal);
        if (!res.writableEnded) {
          res.json(result);
        }
      } catch {
        if (!res.writableEnded) {
          res.status(502).json({
            ok: false,
            code: 'network_error',
            resolvable: false,
            message: 'Could not inspect this video link right now.',
          });
        }
      } finally {
        res.off('close', onClose);
      }
    }
  );

  app.post(
    '/api/status/social-video/download',
    requireFirebaseAuth,
    socialVideoLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      if (!rawUrl || rawUrl.length > 2048) {
        res.status(400).json({
          ok: false,
          code: 'invalid_url',
          message: 'Please paste a valid public video link.',
          canPickFromPhone: true,
        });
        return;
      }

      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on('close', onClose);

      let tempFilePath = '';
      try {
        const result = await downloadSocialVideoToTempFile(rawUrl, ac.signal);
        if (!result.ok) {
          if (!res.writableEnded) {
            res.status(result.httpStatus).json({
              ok: false,
              code: result.code,
              platform: result.platform,
              isReel: result.isReel,
              title: result.title || '',
              thumbnailUrl: result.thumbnailUrl || '',
              message: result.message,
              canPickFromPhone: true,
            });
          }
          return;
        }

        tempFilePath = result.tempFilePath;
        const resolved = path.resolve(tempFilePath);
        if (!resolved.startsWith(TMP_UPLOADS_DIR + path.sep)) {
          safeUnlink(tempFilePath);
          if (!res.writableEnded) {
            res.status(500).json({
              ok: false,
              code: 'network_error',
              message: 'Failed to read verified video file.',
              canPickFromPhone: true,
            });
          }
          return;
        }

        res.setHeader('Content-Type', result.mimeType);
        res.setHeader('Content-Length', String(result.sizeBytes));
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Video-Filename', encodeURIComponent(result.filename));
        res.setHeader('X-Video-Mime', result.mimeType);
        res.setHeader('X-Video-Platform', result.platform);
        if (result.title) {
          res.setHeader('X-Video-Title', encodeURIComponent(result.title));
        }
        if (result.thumbnailUrl) {
          res.setHeader('X-Video-Thumbnail', encodeURIComponent(result.thumbnailUrl));
        }

        const stream = fs.createReadStream(resolved);
        const cleanup = () => {
          safeUnlink(resolved);
        };
        stream.on('close', cleanup);
        stream.on('error', () => {
          cleanup();
          if (!res.headersSent) {
            res.status(500).json({
              ok: false,
              code: 'network_error',
              message: 'Failed while streaming video file.',
              canPickFromPhone: true,
            });
          } else {
            res.end();
          }
        });
        res.on('close', () => {
          if (!res.writableEnded) {
            stream.destroy();
            cleanup();
          }
        });
        stream.pipe(res);
        tempFilePath = '';
      } catch {
        if (tempFilePath) safeUnlink(tempFilePath);
        if (!res.writableEnded && !res.headersSent) {
          res.status(502).json({
            ok: false,
            code: 'network_error',
            message: 'Could not convert this video link right now.',
            canPickFromPhone: true,
          });
        }
      } finally {
        res.off('close', onClose);
      }
    }
  );

  // --- Official WhatsApp ↔ WAQAS CHAT Cross-App Messaging Gateway ---
  const whatsappWebhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 180,
    standardHeaders: true,
    legacyHeaders: false,
  });

  const whatsappSendLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'Too many WhatsApp send requests. Please wait a moment.' },
  });

  const requireWhatsAppAdmin = (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): void => {
    const uid = req.authUid;
    if (!uid || !whatsappBridge.isAuthorizedOwner(uid)) {
      res.status(403).json({
        ok: false,
        code: 'forbidden_admin',
        error: 'Only the authorized WhatsApp gateway admin can perform this action.',
      });
      return;
    }
    next();
  };

  // Meta webhook verification handshake (public, verify_token constant-time checked)
  app.get('/api/whatsapp/webhook', whatsappWebhookLimiter, (req: Request, res: Response) => {
    const mode = typeof req.query['hub.mode'] === 'string' ? req.query['hub.mode'] : undefined;
    const token =
      typeof req.query['hub.verify_token'] === 'string'
        ? req.query['hub.verify_token']
        : undefined;
    const challenge =
      typeof req.query['hub.challenge'] === 'string' ? req.query['hub.challenge'] : undefined;
    const result = whatsappBridge.verifyWebhookChallenge(mode, token, challenge);
    res.status(result.status).type('text/plain').send(result.body);
  });

  // Meta incoming webhook events & delivery statuses (public, HMAC-SHA256 verified)
  app.post('/api/whatsapp/webhook', whatsappWebhookLimiter, (req: Request, res: Response) => {
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
    const sigHeader = req.headers['x-hub-signature-256'];
    const signature = typeof sigHeader === 'string' ? sigHeader : undefined;
    const check = whatsappBridge.verifyWebhookSignature(rawBody, signature);
    if (!check.ok) {
      res.status(check.status).json({ ok: false, error: check.error || 'Unauthorized webhook.' });
      return;
    }
    try {
      const summary = whatsappBridge.processWebhookPayload(req.body);
      // Real-time push strictly to the matched WAQAS CHAT recipient UID (never broadcast!)
      for (const ev of summary.incomingEvents) {
        if (!ev.ownerUid) continue;
        sendToUid(ev.ownerUid, {
          type: 'whatsapp:incoming',
          waId: ev.waId,
          displayName: ev.displayName,
          preview: ev.preview,
          messageId: ev.messageId,
          timestampMs: ev.timestampMs,
        });
        sendToUid(ev.ownerUid, {
          type: 'notify:event',
          kind: 'whatsapp',
          convId: `wa:${ev.waId}`,
          title: `WhatsApp · ${ev.displayName}`,
          body: ev.preview,
        });
      }
      for (const st of summary.statusEvents) {
        if (!st.ownerUid) continue;
        sendToUid(st.ownerUid, {
          type: 'whatsapp:status',
          waId: st.waId,
          messageId: st.messageId,
          status: st.status,
          errorMessage: st.errorMessage,
        });
      }
      res.status(200).json({
        ok: true,
        processedMessages: summary.processedMessages,
        processedStatuses: summary.processedStatuses,
        ignoredDuplicates: summary.ignoredDuplicates,
      });
    } catch {
      res.status(200).json({ ok: true, warning: 'Event received.' });
    }
  });

  // Authenticated status check (returns non-secret readiness diagnostics only)
  app.get('/api/whatsapp/status', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    res.json(whatsappBridge.getConfigStatus(req.authUid));
  });

  // Connect & verify gateway directly against Meta Graph API (never fakes connected status)
  app.post(
    '/api/whatsapp/connect',
    requireFirebaseAuth,
    whatsappSendLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUid;
      if (!uid) {
        res.status(401).json({ ok: false, error: 'Authentication required.' });
        return;
      }
      const result = await whatsappBridge.connectAndVerify(uid);
      if (!result.ok) {
        const httpStatus =
          result.code === 'forbidden_owner'
            ? 403
            : result.code === 'missing_credentials'
              ? 503
              : 400;
        res.status(httpStatus).json(result);
        return;
      }
      res.json(result);
    }
  );

  // Disconnect active Business API gateway session (admin only)
  app.post('/api/whatsapp/disconnect', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = req.authUid;
    if (!uid) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const result = whatsappBridge.disconnect(uid);
    if (!result.ok) {
      res.status(403).json(result);
      return;
    }
    res.json({ ok: true, status: whatsappBridge.getConfigStatus(uid) });
  });

  // --- Per-User Gateway Routing Registration (any signed-in WAQAS CHAT user) ---
  app.get('/api/whatsapp/registration', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = req.authUid;
    if (!uid) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const defaultLabel = typeof req.authEmail === 'string' ? req.authEmail.split('@')[0] : 'WAQAS CHAT User';
    res.json({ ok: true, registration: whatsappBridge.getOrCreateUserRegistration(uid, defaultLabel) });
  });

  app.put('/api/whatsapp/registration', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = req.authUid;
    if (!uid) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const result = whatsappBridge.updateUserRegistration(uid, {
      routingCode: typeof req.body?.routingCode === 'string' ? req.body.routingCode : undefined,
      displayLabel: typeof req.body?.displayLabel === 'string' ? req.body.displayLabel : undefined,
      ownWhatsAppPhone:
        typeof req.body?.ownWhatsAppPhone === 'string' ? req.body.ownWhatsAppPhone : undefined,
    });
    res.status(result.statusCode).json(result);
  });

  // --- Per-User Linked External WhatsApp Contacts (conflict-protected) ---
  app.get('/api/whatsapp/contacts', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = req.authUid;
    if (!uid) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    res.json({ ok: true, contacts: whatsappBridge.listLinkedContactsForUser(uid) });
  });

  app.post('/api/whatsapp/contacts', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = req.authUid;
    if (!uid) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const phone = typeof req.body?.phone === 'string' ? req.body.phone : '';
    const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName : undefined;
    const result = whatsappBridge.linkExternalContact(uid, { phone, displayName });
    res.status(result.statusCode).json(result);
  });

  app.delete('/api/whatsapp/contacts/:waId', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = req.authUid;
    if (!uid) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const result = whatsappBridge.unlinkExternalContact(uid, String(req.params.waId || ''));
    res.status(result.ok ? 200 : 404).json(result);
  });

  // --- Admin-only Unrouted Queue (prevents misdelivery to unrelated users) ---
  app.get(
    '/api/whatsapp/unrouted',
    requireFirebaseAuth,
    requireWhatsAppAdmin,
    (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUid!;
      res.json({ ok: true, conversations: whatsappBridge.listUnroutedConversationsForAdmin(uid) });
    }
  );

  app.post(
    '/api/whatsapp/unrouted/assign',
    requireFirebaseAuth,
    requireWhatsAppAdmin,
    (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUid!;
      const waId = typeof req.body?.waId === 'string' ? req.body.waId : '';
      const target = typeof req.body?.targetRoutingCode === 'string' ? req.body.targetRoutingCode : '';
      const result = whatsappBridge.assignUnroutedConversation(uid, waId, target);
      res.status(result.statusCode).json(result);
    }
  );

  // --- Strictly User-Scoped Conversations & Messaging ---
  app.get(
    '/api/whatsapp/conversations',
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUid;
      if (!uid) {
        res.status(401).json({ ok: false, error: 'Authentication required.' });
        return;
      }
      const includeUnrouted = req.query.includeUnrouted === 'true';
      res.json({
        ok: true,
        conversations: whatsappBridge.listConversationsForUser(uid, {
          includeUnroutedForAdmin: includeUnrouted,
        }),
      });
    }
  );

  app.get(
    '/api/whatsapp/conversations/:waId/messages',
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUid;
      if (!uid) {
        res.status(401).json({ ok: false, error: 'Authentication required.' });
        return;
      }
      const waId = String(req.params.waId || '').replace(/\D/g, '');
      if (!waId || waId.length < 7 || waId.length > 15) {
        res.status(400).json({ ok: false, error: 'Invalid WhatsApp phone ID.' });
        return;
      }
      const result = whatsappBridge.getMessagesForUser(uid, waId);
      res.status(result.statusCode).json(result);
    }
  );

  app.post(
    '/api/whatsapp/conversations/:waId/read',
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUid;
      if (!uid) {
        res.status(401).json({ ok: false, error: 'Authentication required.' });
        return;
      }
      const waId = String(req.params.waId || '').replace(/\D/g, '');
      if (!waId) {
        res.status(400).json({ ok: false, error: 'Invalid WhatsApp phone ID.' });
        return;
      }
      const result = whatsappBridge.markConversationReadForUser(uid, waId);
      res.status(result.ok ? 200 : 403).json(result);
    }
  );

  app.get(
    '/api/whatsapp/templates',
    requireFirebaseAuth,
    async (_req: AuthenticatedRequest, res: Response) => {
      const result = await whatsappBridge.fetchTemplates();
      res.status(result.ok ? 200 : 400).json(result);
    }
  );

  app.post(
    '/api/whatsapp/messages/send',
    requireFirebaseAuth,
    whatsappSendLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUid;
      if (!uid) {
        res.status(401).json({ ok: false, error: 'Authentication required.' });
        return;
      }
      const kind = req.body?.kind === 'template' ? 'template' : 'text';
      const to = typeof req.body?.to === 'string' ? req.body.to : '';
      const displayName =
        typeof req.body?.displayName === 'string' ? req.body.displayName.slice(0, 80) : undefined;

      if (kind === 'template') {
        const templateName = typeof req.body?.templateName === 'string' ? req.body.templateName : '';
        const languageCode =
          typeof req.body?.languageCode === 'string' ? req.body.languageCode : 'en_US';
        const bodyParams = Array.isArray(req.body?.bodyParams) ? req.body.bodyParams : [];
        const result = await whatsappBridge.sendTemplateMessage({
          senderUid: uid,
          to,
          templateName,
          languageCode,
          bodyParams,
          displayName,
        });
        res.status(result.statusCode).json(result);
        return;
      }

      const text = typeof req.body?.text === 'string' ? req.body.text : '';
      const result = await whatsappBridge.sendTextMessage({ senderUid: uid, to, text, displayName });
      res.status(result.statusCode).json(result);
    }
  );

  app.post(
    '/api/whatsapp/messages/send-media',
    requireFirebaseAuth,
    whatsappSendLimiter,
    (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      upload.single('file')(req, res, (err) => {
        if (err) {
          res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Invalid file upload.' });
          return;
        }
        next();
      });
    },
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUid;
      if (!uid) {
        res.status(401).json({ ok: false, error: 'Authentication required.' });
        return;
      }
      const file = req.file;
      if (!file) {
        res.status(400).json({ ok: false, error: 'Please select a file to send.' });
        return;
      }
      try {
        const to = typeof req.body?.to === 'string' ? req.body.to : '';
        const caption = typeof req.body?.caption === 'string' ? req.body.caption : '';
        const displayName =
          typeof req.body?.displayName === 'string' ? req.body.displayName.slice(0, 80) : undefined;
        const result = await whatsappBridge.sendMediaMessage({
          senderUid: uid,
          to,
          filePath: file.path,
          mimeType: file.mimetype,
          originalName: file.originalname,
          caption,
          displayName,
        });
        res.status(result.statusCode).json(result);
      } finally {
        safeUnlink(file.path);
      }
    }
  );

  app.get(
    '/api/whatsapp/media/:mediaId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const uid = req.authUid;
      const mediaId = String(req.params.mediaId || '');
      if (!uid || !whatsappBridge.canUserAccessMedia(uid, mediaId)) {
        res.status(403).json({ ok: false, error: 'You do not have permission to view this media.' });
        return;
      }
      const result = await whatsappBridge.fetchMediaBytes(mediaId);
      if (!result.ok || !result.buffer) {
        res.status(result.statusCode).json({ ok: false, error: result.error || 'Media unavailable.' });
        return;
      }
      res.setHeader('Content-Type', result.mimeType || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.send(result.buffer);
    }
  );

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

  // =========================================================================
  // WAQAS NEARBY OFFLINE PAIRING — Zero-Internet Local Wi-Fi / Hotspot LAN API
  // Stores ephemeral SDP handshake pointers in RAM only (no Firebase / internet).
  // =========================================================================
  app.use('/api/nearby/invite', (_req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (_req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.post('/api/nearby/invite', (req, res) => {
    pruneNearbyOfflineInvites();
    const body = req.body || {};
    const rawInviteId = typeof body.inviteId === 'string' ? body.inviteId.trim() : '';
    const pairingCode = normalizeNearbyCode(body.pairingCode);
    const hostIdentity =
      body.hostIdentity && typeof body.hostIdentity === 'object' ? body.hostIdentity : null;
    const offerSdp =
      body.offerSdp &&
      typeof body.offerSdp === 'object' &&
      typeof body.offerSdp.type === 'string' &&
      typeof body.offerSdp.sdp === 'string'
        ? { type: body.offerSdp.type, sdp: body.offerSdp.sdp }
        : null;

    if (!rawInviteId || !/^[a-zA-Z0-9_-]{6,32}$/.test(rawInviteId)) {
      res.status(400).json({ error: 'Invalid offline invitation ID.' });
      return;
    }
    if (!/^\d{6,8}$/.test(pairingCode)) {
      res.status(400).json({ error: 'Pairing code must be 6 to 8 digits.' });
      return;
    }
    if (!hostIdentity || !offerSdp) {
      res.status(400).json({ error: 'Offer details and host identity are required.' });
      return;
    }

    const now = Date.now();
    const requestedExpiresAt =
      typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)
        ? body.expiresAt
        : now + 5 * 60 * 1000;
    const expiresAt = Math.min(now + NEARBY_OFFLINE_MAX_TTL_MS, Math.max(now + 15000, requestedExpiresAt));

    const existingForCode = nearbyPairingCodeIndex.get(pairingCode);
    if (existingForCode && existingForCode !== rawInviteId) {
      const existingRec = nearbyOfflineInvites.get(existingForCode);
      if (existingRec && existingRec.status === 'waiting' && existingRec.expiresAt > now) {
        res.status(409).json({
          error: 'Pairing code is already active. Generate a new code.',
          code: 'DUPLICATE_PAIRING_CODE',
        });
        return;
      }
    }

    const hostSecret = crypto.randomBytes(16).toString('hex');
    const record: NearbyOfflineInviteRecord = {
      inviteId: rawInviteId,
      pairingCode,
      hostSecret,
      hostIdentity,
      offerSdp,
      status: 'waiting',
      createdAt: now,
      expiresAt,
    };
    nearbyOfflineInvites.set(rawInviteId, record);
    nearbyPairingCodeIndex.set(pairingCode, rawInviteId);

    res.status(201).json({
      ok: true,
      inviteId: rawInviteId,
      pairingCode,
      hostSecret,
      expiresAt,
      lanUrls: getLocalLanUrls(PORT),
    });
  });

  app.get('/api/nearby/invite/resolve', (req, res) => {
    pruneNearbyOfflineInvites();
    const code = normalizeNearbyCode(req.query.code);
    const inviteIdQuery = typeof req.query.inviteId === 'string' ? req.query.inviteId.trim() : '';

    let resolvedId = inviteIdQuery;
    if (!resolvedId && code) {
      resolvedId = nearbyPairingCodeIndex.get(code) || '';
    }
    const rec = resolvedId ? nearbyOfflineInvites.get(resolvedId) : undefined;
    if (!rec) {
      res.status(404).json({
        error: 'Offer unavailable. Invalid pairing code or invitation not found.',
        code: 'INVITE_NOT_FOUND',
      });
      return;
    }
    if (code && rec.pairingCode !== code) {
      res.status(404).json({
        error: 'Offer unavailable. Pairing code does not match this invitation.',
        code: 'INVITE_MISMATCH',
      });
      return;
    }
    if (rec.status === 'cancelled') {
      res.status(410).json({
        error: 'This invitation was cancelled by the host.',
        code: 'INVITE_CANCELLED',
      });
      return;
    }
    if (Date.now() > rec.expiresAt) {
      res.status(410).json({
        error: 'This invitation has expired. Ask your friend to tap Refresh Code.',
        code: 'INVITE_EXPIRED',
      });
      return;
    }
    if (rec.status === 'accepted' || rec.status === 'used') {
      res.status(409).json({
        error: 'This pairing code has already been used.',
        code: 'INVITE_ALREADY_USED',
      });
      return;
    }
    if (rec.status === 'rejected') {
      res.status(410).json({
        error: 'This invitation was declined.',
        code: 'INVITE_REJECTED',
      });
      return;
    }

    res.json({
      ok: true,
      inviteId: rec.inviteId,
      pairingCode: rec.pairingCode,
      expiresAt: rec.expiresAt,
      hostIdentity: rec.hostIdentity,
      offerSdp: rec.offerSdp,
    });
  });

  app.post('/api/nearby/invite/accept', (req, res) => {
    pruneNearbyOfflineInvites();
    const body = req.body || {};
    const inviteIdBody = typeof body.inviteId === 'string' ? body.inviteId.trim() : '';
    const code = normalizeNearbyCode(body.pairingCode);
    const peerIdentity =
      body.peerIdentity && typeof body.peerIdentity === 'object' ? body.peerIdentity : null;
    const answerSdp =
      body.answerSdp &&
      typeof body.answerSdp === 'object' &&
      typeof body.answerSdp.type === 'string' &&
      typeof body.answerSdp.sdp === 'string'
        ? { type: body.answerSdp.type, sdp: body.answerSdp.sdp }
        : null;

    if (!peerIdentity || !answerSdp) {
      res.status(400).json({ error: 'Peer identity and answer details are required.' });
      return;
    }

    const resolvedId = inviteIdBody || (code ? nearbyPairingCodeIndex.get(code) || '' : '');
    const rec = resolvedId ? nearbyOfflineInvites.get(resolvedId) : undefined;
    if (!rec) {
      res.status(404).json({
        error: 'Offer unavailable. Invitation not found or already closed.',
        code: 'INVITE_NOT_FOUND',
      });
      return;
    }
    if (rec.status === 'cancelled') {
      res.status(410).json({
        error: 'This invitation was cancelled.',
        code: 'INVITE_CANCELLED',
      });
      return;
    }
    if (Date.now() > rec.expiresAt) {
      res.status(410).json({
        error: 'This invitation has expired.',
        code: 'INVITE_EXPIRED',
      });
      return;
    }
    if (rec.status !== 'waiting') {
      res.status(409).json({
        error: 'This pairing invitation has already been accepted or used.',
        code: 'INVITE_ALREADY_USED',
      });
      return;
    }

    rec.status = 'accepted';
    rec.responderIdentity = peerIdentity;
    rec.answerSdp = answerSdp;

    res.json({
      ok: true,
      status: 'accepted',
      inviteId: rec.inviteId,
    });
  });

  app.post('/api/nearby/invite/reject', (req, res) => {
    pruneNearbyOfflineInvites();
    const body = req.body || {};
    const inviteIdBody = typeof body.inviteId === 'string' ? body.inviteId.trim() : '';
    const code = normalizeNearbyCode(body.pairingCode);
    const resolvedId = inviteIdBody || (code ? nearbyPairingCodeIndex.get(code) || '' : '');
    const rec = resolvedId ? nearbyOfflineInvites.get(resolvedId) : undefined;
    if (!rec) {
      res.status(404).json({ error: 'Invitation not found.' });
      return;
    }
    if (rec.status === 'waiting') {
      rec.status = 'rejected';
    }
    res.json({ ok: true, status: rec.status });
  });

  app.get('/api/nearby/invite/poll/:inviteId', (req, res) => {
    pruneNearbyOfflineInvites();
    const inviteId = String(req.params.inviteId || '').trim();
    const hostSecret = typeof req.query.hostSecret === 'string' ? req.query.hostSecret.trim() : '';
    const rec = nearbyOfflineInvites.get(inviteId);
    if (!rec || !timingSafeMatch(rec.hostSecret, hostSecret)) {
      res.status(404).json({ status: 'expired', error: 'Invitation not found.' });
      return;
    }
    if (rec.status === 'cancelled') {
      res.json({ status: 'cancelled' });
      return;
    }
    if (rec.status === 'rejected') {
      res.json({ status: 'rejected' });
      return;
    }
    if (Date.now() > rec.expiresAt && rec.status === 'waiting') {
      res.json({ status: 'expired', expiresAt: rec.expiresAt });
      return;
    }
    if (rec.status === 'accepted' && rec.answerSdp && rec.responderIdentity) {
      const payload = {
        status: 'accepted',
        expiresAt: rec.expiresAt,
        responderIdentity: rec.responderIdentity,
        answerSdp: rec.answerSdp,
      };
      // Enforce single-use strictly
      rec.status = 'used';
      res.json(payload);
      return;
    }
    res.json({
      status: rec.status,
      expiresAt: rec.expiresAt,
    });
  });

  app.post('/api/nearby/invite/cancel', (req, res) => {
    pruneNearbyOfflineInvites();
    const body = req.body || {};
    const inviteId = typeof body.inviteId === 'string' ? body.inviteId.trim() : '';
    const pairingCode = normalizeNearbyCode(body.pairingCode);
    const hostSecret = typeof body.hostSecret === 'string' ? body.hostSecret.trim() : '';

    const resolvedId = inviteId || (pairingCode ? nearbyPairingCodeIndex.get(pairingCode) || '' : '');
    const rec = resolvedId ? nearbyOfflineInvites.get(resolvedId) : undefined;
    if (!rec) {
      res.json({ ok: true, status: 'cancelled' });
      return;
    }
    if (hostSecret && !timingSafeMatch(rec.hostSecret, hostSecret)) {
      res.status(403).json({ error: 'Invalid invitation secret.' });
      return;
    }
    rec.status = 'cancelled';
    if (nearbyPairingCodeIndex.get(rec.pairingCode) === rec.inviteId) {
      nearbyPairingCodeIndex.delete(rec.pairingCode);
    }
    res.json({ ok: true, status: 'cancelled' });
  });

  // =========================================================================
  // WAQAS SHARE — Authenticated Online Chunked Relay Endpoints
  // Strictly requires Firebase Auth token; clearly distinct from Offline LAN.
  // =========================================================================
  app.post('/api/share/online/session', uploadLimiter, requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    pruneOnlineShareSessions();
    const body = req.body || {};
    const pairingCode = normalizeNearbyCode(body.pairingCode);
    const senderName = typeof body.senderName === 'string' && body.senderName.trim()
      ? body.senderName.trim().slice(0, 64)
      : 'WAQAS User';
    const senderDevice = typeof body.senderDevice === 'string' && body.senderDevice.trim()
      ? body.senderDevice.trim().slice(0, 64)
      : 'WAQAS Device';
    const rawFiles = Array.isArray(body.files) ? body.files : [];

    if (!/^\d{6,8}$/.test(pairingCode)) {
      res.status(400).json({ error: 'Pairing code must be 6 to 8 digits.' });
      return;
    }
    if (rawFiles.length === 0 || rawFiles.length > 5000) {
      res.status(400).json({ error: 'Between 1 and 5000 files are required.' });
      return;
    }

    const sessionId = `shr_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    let totalBytes = 0;
    const files: OnlineShareFileMeta[] = [];

    for (let i = 0; i < rawFiles.length; i += 1) {
      const f = rawFiles[i] as Record<string, unknown>;
      const sizeBytes = typeof f.sizeBytes === 'number' && Number.isFinite(f.sizeBytes) && f.sizeBytes >= 0
        ? Math.min(f.sizeBytes, MAX_MEDIA_UPLOAD_BYTES)
        : 0;
      totalBytes += sizeBytes;
      files.push({
        fileIndex: i,
        itemId: typeof f.itemId === 'string' ? f.itemId.slice(0, 120) : `item_${i}`,
        fileName: typeof f.fileName === 'string' && f.fileName.trim() ? f.fileName.trim().slice(0, 255) : `file_${i}`,
        kind: typeof f.kind === 'string' ? f.kind.slice(0, 32) : 'other',
        subcategory: typeof f.subcategory === 'string' ? f.subcategory.slice(0, 48) : 'other-files',
        folderName: typeof f.folderName === 'string' ? f.folderName.slice(0, 80) : 'Shared',
        sizeBytes,
        mimeType: typeof f.mimeType === 'string' ? f.mimeType.slice(0, 120) : 'application/octet-stream',
        sha256: typeof f.sha256 === 'string' ? f.sha256.slice(0, 128) : '',
        packageName: typeof f.packageName === 'string' ? f.packageName.slice(0, 160) : undefined,
        totalChunks: 0,
        uploadedChunks: [],
        uploadCompleted: false,
      });
    }

    const now = Date.now();
    const expiresAtMs = now + SHARE_ONLINE_TTL_MS;
    const rec: OnlineShareSessionRecord = {
      sessionId,
      pairingCode,
      senderUid: req.authUid!,
      senderName,
      senderDevice,
      status: 'waiting-peer',
      totalFiles: files.length,
      totalBytes,
      files,
      createdAtMs: now,
      expiresAtMs,
    };

    const sessionDir = path.resolve(SHARE_TMP_DIR, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    onlineShareSessions.set(sessionId, rec);
    onlineShareCodeIndex.set(pairingCode, sessionId);

    const compactMeta = {
      v: 1,
      s: sessionId,
      c: pairingCode,
      n: senderName.slice(0, 20),
      e: Math.floor(expiresAtMs / 1000),
    };
    const qrToken = `WSO1:${Buffer.from(JSON.stringify(compactMeta), 'utf8').toString('base64url')}`;

    res.status(201).json({
      ok: true,
      sessionId,
      pairingCode,
      qrToken,
      expiresAtMs,
      totalFiles: files.length,
      totalBytes,
    });
  });

  app.get('/api/share/online/resolve', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    pruneOnlineShareSessions();
    const code = normalizeNearbyCode(req.query.code);
    const sidQuery = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
    const sessionId = sidQuery || (code ? onlineShareCodeIndex.get(code) || '' : '');
    const rec = sessionId ? onlineShareSessions.get(sessionId) : undefined;

    if (!rec) {
      res.status(404).json({ error: 'Online WAQAS SHARE session not found or expired.' });
      return;
    }
    if (code && rec.pairingCode !== code) {
      res.status(404).json({ error: 'Share pairing code mismatch.' });
      return;
    }
    if (rec.status === 'cancelled' || rec.status === 'rejected') {
      res.status(410).json({ error: `This share session was ${rec.status}.` });
      return;
    }
    if (Date.now() > rec.expiresAtMs) {
      res.status(410).json({ error: 'This online share session has expired.' });
      return;
    }

    res.json({
      ok: true,
      sessionId: rec.sessionId,
      pairingCode: rec.pairingCode,
      senderName: rec.senderName,
      senderDevice: rec.senderDevice,
      totalFiles: rec.totalFiles,
      totalBytes: rec.totalBytes,
      expiresAtMs: rec.expiresAtMs,
      status: rec.status,
      files: rec.files.map((f) => ({
        fileIndex: f.fileIndex,
        itemId: f.itemId,
        fileName: f.fileName,
        kind: f.kind,
        subcategory: f.subcategory,
        folderName: f.folderName,
        sizeBytes: f.sizeBytes,
        mimeType: f.mimeType,
        sha256: f.sha256,
        packageName: f.packageName,
      })),
    });
  });

  app.post('/api/share/online/decision', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    pruneOnlineShareSessions();
    const body = req.body || {};
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const decision = body.decision === 'accept' ? 'accept' : body.decision === 'reject' ? 'reject' : '';
    const receiverName = typeof body.receiverName === 'string' && body.receiverName.trim()
      ? body.receiverName.trim().slice(0, 64)
      : 'Receiver';

    const rec = sessionId ? onlineShareSessions.get(sessionId) : undefined;
    if (!rec) {
      res.status(404).json({ error: 'Online share session not found.' });
      return;
    }
    if (!decision) {
      res.status(400).json({ error: 'Decision must be accept or reject.' });
      return;
    }
    if (Date.now() > rec.expiresAtMs) {
      res.status(410).json({ error: 'Share session expired.' });
      return;
    }
    if (rec.status !== 'waiting-peer' && rec.receiverUid !== req.authUid) {
      res.status(409).json({ error: 'Share session was already claimed by another receiver.' });
      return;
    }

    rec.receiverUid = req.authUid!;
    rec.receiverName = receiverName;
    rec.status = decision === 'accept' ? 'accepted' : 'rejected';

    if (decision === 'reject') {
      try {
        fs.rmSync(path.resolve(SHARE_TMP_DIR, rec.sessionId), { recursive: true, force: true });
      } catch {
        // ignore
      }
    }

    res.json({ ok: true, status: rec.status, sessionId: rec.sessionId });
  });

  app.put(
    '/api/share/online/file/:sessionId/:fileIndex/chunk/:chunkIndex',
    chunkUploadLimiter,
    requireFirebaseAuth,
    express.raw({ type: '*/*', limit: '2mb' }),
    (req: AuthenticatedRequest, res: Response) => {
      const sessionId = String(req.params.sessionId || '').trim();
      const fileIndex = Number(req.params.fileIndex);
      const chunkIndex = Number(req.params.chunkIndex);
      const rec = onlineShareSessions.get(sessionId);
      if (!rec) {
        res.status(404).json({ error: 'Share session not found.' });
        return;
      }
      if (rec.senderUid !== req.authUid) {
        res.status(403).json({ error: 'Only the sender can upload chunks for this session.' });
        return;
      }
      if (rec.status === 'cancelled' || rec.status === 'rejected') {
        res.status(410).json({ error: `Session ${rec.status}.` });
        return;
      }
      const fileMeta = rec.files[fileIndex];
      if (!fileMeta || !Number.isInteger(chunkIndex) || chunkIndex < 0) {
        res.status(400).json({ error: 'Invalid file or chunk index.' });
        return;
      }
      if (!Buffer.isBuffer(req.body) || req.body.length > 2 * 1024 * 1024) {
        res.status(400).json({ error: 'Invalid chunk buffer.' });
        return;
      }
      const sessionDir = path.resolve(SHARE_TMP_DIR, sessionId);
      if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
      }
      const partPath = path.join(sessionDir, `f${fileIndex}_c${chunkIndex}`);
      fs.writeFileSync(partPath, req.body);
      if (!fileMeta.uploadedChunks.includes(chunkIndex)) {
        fileMeta.uploadedChunks.push(chunkIndex);
      }
      res.json({ ok: true, fileIndex, chunkIndex, bytes: req.body.length });
    }
  );

  app.post('/api/share/online/file/:sessionId/:fileIndex/done', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const sessionId = String(req.params.sessionId || '').trim();
    const fileIndex = Number(req.params.fileIndex);
    const rec = onlineShareSessions.get(sessionId);
    if (!rec) {
      res.status(404).json({ error: 'Share session not found.' });
      return;
    }
    if (rec.senderUid !== req.authUid) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }
    const fileMeta = rec.files[fileIndex];
    if (!fileMeta) {
      res.status(400).json({ error: 'Invalid file index.' });
      return;
    }
    const body = req.body || {};
    if (typeof body.totalChunks === 'number' && Number.isInteger(body.totalChunks) && body.totalChunks >= 1) {
      fileMeta.totalChunks = body.totalChunks;
    }
    if (typeof body.sha256 === 'string' && body.sha256.trim()) {
      fileMeta.sha256 = body.sha256.trim();
    }
    fileMeta.uploadCompleted = true;
    res.json({ ok: true, fileIndex, sha256: fileMeta.sha256, totalChunks: fileMeta.totalChunks });
  });

  app.get('/api/share/online/file/:sessionId/:fileIndex/chunk/:chunkIndex', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const sessionId = String(req.params.sessionId || '').trim();
    const fileIndex = Number(req.params.fileIndex);
    const chunkIndex = Number(req.params.chunkIndex);
    const rec = onlineShareSessions.get(sessionId);
    if (!rec) {
      res.status(404).json({ error: 'Share session not found.' });
      return;
    }
    if (rec.senderUid !== req.authUid && rec.receiverUid !== req.authUid) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }
    const partPath = path.resolve(SHARE_TMP_DIR, sessionId, `f${fileIndex}_c${chunkIndex}`);
    if (!fs.existsSync(partPath)) {
      res.status(404).json({ error: 'Chunk not uploaded yet.' });
      return;
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.send(fs.readFileSync(partPath));
  });

  app.get('/api/share/online/status/:sessionId', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    pruneOnlineShareSessions();
    const sessionId = String(req.params.sessionId || '').trim();
    const rec = onlineShareSessions.get(sessionId);
    if (!rec) {
      res.status(404).json({ status: 'expired', error: 'Share session not found or expired.' });
      return;
    }
    if (rec.senderUid !== req.authUid && rec.receiverUid !== req.authUid && rec.status !== 'waiting-peer') {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }
    res.json({
      ok: true,
      sessionId: rec.sessionId,
      status: rec.status,
      receiverName: rec.receiverName,
      expiresAtMs: rec.expiresAtMs,
      files: rec.files.map((f) => ({
        fileIndex: f.fileIndex,
        totalChunks: f.totalChunks,
        uploadedCount: f.uploadedChunks.length,
        uploadCompleted: f.uploadCompleted,
        sha256: f.sha256,
      })),
    });
  });

  app.post('/api/share/online/cancel', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    const rec = sessionId ? onlineShareSessions.get(sessionId) : undefined;
    if (!rec) {
      res.json({ ok: true, status: 'cancelled' });
      return;
    }
    if (rec.senderUid !== req.authUid && rec.receiverUid !== req.authUid) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }
    rec.status = 'cancelled';
    if (onlineShareCodeIndex.get(rec.pairingCode) === rec.sessionId) {
      onlineShareCodeIndex.delete(rec.pairingCode);
    }
    try {
      fs.rmSync(path.resolve(SHARE_TMP_DIR, rec.sessionId), { recursive: true, force: true });
    } catch {
      // ignore
    }
    res.json({ ok: true, status: 'cancelled' });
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
    // Clear any previously cached VitePWA dev service worker that can trap mobile navigations
    app.get('/dev-sw.js', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Service-Worker-Allowed', '/');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.send(
        `self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>{e.waitUntil((async()=>{try{const keys=await caches.keys();await Promise.all(keys.map((k)=>caches.delete(k)));}catch{}try{await self.registration.unregister();}catch{}try{const cs=await self.clients.matchAll({type:'window'});cs.forEach((c)=>{try{c.navigate(c.url);}catch{}});}catch{}})());});`
      );
    });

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

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`WAQAS CHAT server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start WAQAS CHAT server:', err);
  process.exit(1);
});
