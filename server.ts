import crypto from 'crypto';
import dotenv from 'dotenv';
import express, { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import fs from 'fs';
import http from 'http';
import multer from 'multer';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';

dotenv.config();

const PORT = 3000;
const ROOT_DIR = process.cwd();
const UPLOADS_DIR = path.resolve(ROOT_DIR, 'uploads');

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Load Firebase projectId from firebase-applet-config.json for ID token verification (no IAM required)
const firebaseConfigPath = path.resolve(ROOT_DIR, 'firebase-applet-config.json');
let firebaseProjectId = process.env.FIREBASE_PROJECT_ID || '';
if (fs.existsSync(firebaseConfigPath)) {
  try {
    const rawConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf-8'));
    if (rawConfig?.projectId && rawConfig.projectId !== 'remixed-project-id') {
      firebaseProjectId = rawConfig.projectId;
    }
  } catch (err) {
    console.error('Failed to read firebase-applet-config.json:', err);
  }
}

const adminApp = getApps().length
  ? getApp()
  : initializeApp(firebaseProjectId ? { projectId: firebaseProjectId } : {});
const adminAuth = getAuth(adminApp);

const MEDIA_HMAC_SECRET =
  process.env.MEDIA_HMAC_SECRET || crypto.randomBytes(32).toString('hex');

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
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/wav',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'application/zip',
]);

const storage = multer.diskStorage({
  destination: (req: AuthenticatedRequest, _file, cb) => {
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
    fileSize: 25 * 1024 * 1024, // 25MB cap (5MB enforced for avatars below)
  },
  fileFilter: (req, file, cb) => {
    const baseMime = file.mimetype.split(';')[0].trim().toLowerCase();
    const isAvatar = req.query.purpose === 'avatar';
    if (isAvatar) {
      if (AVATAR_MIME_TYPES.has(baseMime)) {
        cb(null, true);
      } else {
        cb(new Error(`Profile photos must be JPEG, PNG, WebP, or GIF images (received ${baseMime}).`));
      }
      return;
    }
    if (ALLOWED_MIME_TYPES.has(baseMime)) {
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

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
  });

  const uploadLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 40,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Upload rate limit exceeded. Please wait a few minutes.' },
  });

  app.use('/api', apiLimiter);

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'waqas-chat-server' });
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

  // WebRTC ICE / TURN configuration
  app.get('/api/webrtc/ice-servers', requireFirebaseAuth, (_req, res) => {
    const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    ];
    if (process.env.TURN_URL) {
      iceServers.push({
        urls: process.env.TURN_URL,
        ...(process.env.TURN_USERNAME ? { username: process.env.TURN_USERNAME } : {}),
        ...(process.env.TURN_CREDENTIAL ? { credential: process.env.TURN_CREDENTIAL } : {}),
      });
    }
    res.json({ iceServers, hasTurn: Boolean(process.env.TURN_URL) });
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
                : 'File exceeds the 25 MB maximum size limit.'
              : rawMsg;
          res.status(400).json({ error: friendly, source: 'storage' });
          return;
        }
        if (!req.file) {
          res.status(400).json({ error: 'No file provided.', source: 'storage' });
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
            mediaName: req.file.originalname.slice(0, 255),
            mediaSize: req.file.size,
            mediaMime: req.file.mimetype.split(';')[0].trim(),
          });
          return;
        }
        const sig = signMediaFilename(filename);
        const mediaUrl = `/api/media/${encodeURIComponent(filename)}?sig=${sig}`;
        res.status(201).json({
          mediaUrl,
          mediaName: req.file.originalname.slice(0, 255),
          mediaSize: req.file.size,
          mediaMime: req.file.mimetype.split(';')[0].trim(),
        });
      });
    }
  );

  // Secure profile photo serving with HMAC signature or authenticated Bearer verification
  app.get('/api/media/avatars/:uid/:filename', async (req: Request, res: Response) => {
    const uid = path.basename(String(req.params.uid || ''));
    const filename = path.basename(String(req.params.filename || ''));
    if (
      !uid ||
      !/^[a-zA-Z0-9_-]+$/.test(uid) ||
      !filename ||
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

    res.sendFile(resolvedPath);
  });

  // Secure media serving with HMAC signature or Bearer verification + path confinement
  app.get('/api/media/:filename', async (req: Request, res: Response) => {
    const filename = path.basename(String(req.params.filename || ''));
    if (!filename || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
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

    if (req.query.download === '1') {
      res.download(resolvedPath, filename);
      return;
    }

    res.sendFile(resolvedPath);
  });

  const server = http.createServer(app);

  // Real-time WebSocket server for WebRTC signaling, typing indicators, and multi-device presence
  const wss = new WebSocketServer({ server, path: '/ws' });

  type ServerPresenceActivity = 'active' | 'online';
  interface ActiveWsSession {
    ws: WebSocket;
    uid: string;
    sessionId: string;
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
        ws.close(4001, 'Authentication timeout');
      }
    }, 8000);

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

      if (data.type === 'auth' && typeof data.token === 'string') {
        try {
          const decoded = await adminAuth.verifyIdToken(data.token);
          const isVerified =
            decoded.email_verified === true ||
            decoded.firebase?.sign_in_provider === 'phone';
          if (!isVerified) {
            ws.close(4003, 'Identity not verified');
            return;
          }
          clearTimeout(authTimeout);
          authedUid = decoded.uid;
          boundSessionId =
            typeof data.sessionId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(data.sessionId)
              ? data.sessionId
              : crypto.randomUUID();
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
        } catch {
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
            if (targetUid !== authedUid) {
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
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(ROOT_DIR, 'dist');
    app.get('/sw.js', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Service-Worker-Allowed', '/');
      res.type('application/javascript').sendFile(path.join(distDir, 'sw.js'));
    });
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.webmanifest')) {
            res.setHeader('Content-Type', 'application/manifest+json');
            res.setHeader('Cache-Control', 'no-cache');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      })
    );
    // Missing files with an extension must 404, not fall back to index.html.
    app.get(/\.[a-zA-Z0-9]+$/, (_req, res) => {
      res.status(404).end();
    });
    app.get('*', (_req, res) => {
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
