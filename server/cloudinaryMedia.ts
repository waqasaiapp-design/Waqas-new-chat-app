import 'dotenv/config';
import fs from 'fs';
import path from 'path';

const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
const MAX_MEDIA_UPLOAD_BYTES = (() => {
  const raw = Number(process.env.MAX_MEDIA_UPLOAD_BYTES || '');
  return Number.isFinite(raw) && raw >= 25 * 1024 * 1024
    ? Math.min(raw, 2 * 1024 * 1024 * 1024)
    : 512 * 1024 * 1024;
})();

// ---------------------------------------------------------------------------
// Cloudinary media storage. Credentials come ONLY from server environment
// variables — either:
//   - CLOUDINARY_URL=cloudinary://<api_key>:<api_secret>@<cloud_name>
//   - or CLOUDINARY_CLOUD_NAME + CLOUDINARY_API_KEY + CLOUDINARY_API_SECRET
// Secrets never leave the server and are never logged or sent to clients.
// ---------------------------------------------------------------------------
export type CloudinaryConfigReason =
  | 'configured_url'
  | 'configured_vars'
  | 'missing'
  | 'invalid_url'
  | 'partial_vars';

// No part may contain '@' or '/', so a URL nested inside another is rejected instead of crashing the SDK.
const CLOUDINARY_URL_RE = /^cloudinary:\/\/[^:@\s/]+:([^@\s/]+)@[^@\s/?]+(\?\S*)?$/;

function stripSurroundingQuotes(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, '').trim();
}

const rawCloudinaryUrl = stripSurroundingQuotes(process.env.CLOUDINARY_URL || '');
const rawCloudName = stripSurroundingQuotes(process.env.CLOUDINARY_CLOUD_NAME || '');
const rawApiKey = stripSurroundingQuotes(process.env.CLOUDINARY_API_KEY || '');
const pastedApiSecret = stripSurroundingQuotes(process.env.CLOUDINARY_API_SECRET || '');
// Accept the whole cloudinary:// URL pasted into the secret field: use only its secret part.
const rawApiSecret = pastedApiSecret.match(CLOUDINARY_URL_RE)?.[1] ?? pastedApiSecret;

// Prevent the Cloudinary SDK from throwing at module-load time when a hosting
// dashboard passes a quoted or malformed CLOUDINARY_URL.
if (rawCloudinaryUrl) {
  if (CLOUDINARY_URL_RE.test(rawCloudinaryUrl)) {
    process.env.CLOUDINARY_URL = rawCloudinaryUrl;
  } else {
    delete process.env.CLOUDINARY_URL;
  }
}

const { v2: cloudinary } = await import('cloudinary');
export { cloudinary };

function initCloudinaryFromEnv(): {
  enabled: boolean;
  reason: CloudinaryConfigReason;
  cloudName: string;
  message: string;
} {
  const presentSeparate = [rawCloudName, rawApiKey, rawApiSecret].filter(Boolean).length;
  // A broken CLOUDINARY_URL does not disable storage when the three separate variables are complete.
  if (rawCloudinaryUrl && (CLOUDINARY_URL_RE.test(rawCloudinaryUrl) || presentSeparate < 3)) {
    if (!CLOUDINARY_URL_RE.test(rawCloudinaryUrl)) {
      return {
        enabled: false,
        reason: 'invalid_url',
        cloudName: '',
        message:
          'CLOUDINARY_URL is set but invalid. Expected format: cloudinary://<api_key>:<api_secret>@<cloud_name> (no spaces or extra quotes).',
      };
    }
    cloudinary.config({ secure: true });
    const detectedCloud = cloudinary.config().cloud_name || '';
    if (!detectedCloud) {
      return {
        enabled: false,
        reason: 'invalid_url',
        cloudName: '',
        message: 'CLOUDINARY_URL could not be parsed for a cloud name.',
      };
    }
    return {
      enabled: true,
      reason: 'configured_url',
      cloudName: detectedCloud,
      message: 'Cloudinary configured from CLOUDINARY_URL.',
    };
  }

  if (presentSeparate === 3) {
    cloudinary.config({
      cloud_name: rawCloudName,
      api_key: rawApiKey,
      api_secret: rawApiSecret,
      secure: true,
    });
    return {
      enabled: true,
      reason: 'configured_vars',
      cloudName: rawCloudName,
      message: 'Cloudinary configured from CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET.',
    };
  }

  if (presentSeparate > 0) {
    return {
      enabled: false,
      reason: 'partial_vars',
      cloudName: '',
      message:
        'Cloudinary configuration is incomplete: set all three of CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET (or set CLOUDINARY_URL).',
    };
  }

  return {
    enabled: false,
    reason: 'missing',
    cloudName: '',
    message:
      'Cloudinary credentials are not set. Set CLOUDINARY_URL (or CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET) on the server.',
  };
}

const cloudinaryInit = initCloudinaryFromEnv();

export const CLOUDINARY_ENABLED = cloudinaryInit.enabled;
export const CLOUDINARY_CONFIG_REASON: CloudinaryConfigReason = cloudinaryInit.reason;
export const CLOUDINARY_CONFIG_MESSAGE = cloudinaryInit.message;
export const CLOUDINARY_CLOUD_NAME = cloudinaryInit.cloudName;

if (CLOUDINARY_ENABLED) {
  console.info(
    `[cloudinary] Initialized (${CLOUDINARY_CONFIG_REASON}) for cloud "${CLOUDINARY_CLOUD_NAME}".`
  );
} else {
  console.warn(`[cloudinary] Disabled (${CLOUDINARY_CONFIG_REASON}): ${CLOUDINARY_CONFIG_MESSAGE}`);
}

export const CLOUDINARY_ROOT_FOLDER = 'waqas-chat';
export const TMP_UPLOADS_DIR = path.resolve(UPLOADS_DIR, '.tmp');
fs.mkdirSync(TMP_UPLOADS_DIR, { recursive: true });

export type UploadPurpose = 'avatar' | 'chat' | 'status';

// Cloudinary per-file limits depend on the account plan (free: 10 MB image/raw, 100 MB video).
// Defaults match the free plan; raise via env on a paid plan.
function envMb(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
export const CLOUDINARY_LIMITS_BYTES = {
  image: envMb('CLOUDINARY_MAX_IMAGE_MB', 10) * 1024 * 1024,
  video: envMb('CLOUDINARY_MAX_VIDEO_MB', 100) * 1024 * 1024,
  raw: envMb('CLOUDINARY_MAX_RAW_MB', 10) * 1024 * 1024,
};

export function cloudinaryKindForMime(mime: string): 'image' | 'video' | 'raw' {
  if (mime.startsWith('image/')) return 'image';
  // Cloudinary stores audio under the "video" resource type
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'video';
  return 'raw';
}

export function maxBytesForMime(mime: string, purpose: UploadPurpose): number {
  if (!CLOUDINARY_ENABLED) return purpose === 'avatar' ? 5 * 1024 * 1024 : MAX_MEDIA_UPLOAD_BYTES;
  const kind = cloudinaryKindForMime(mime);
  const cap = Math.min(CLOUDINARY_LIMITS_BYTES[kind], MAX_MEDIA_UPLOAD_BYTES);
  return purpose === 'avatar' ? Math.min(cap, 5 * 1024 * 1024) : cap;
}

export function sizeLimitMessage(mime: string, purpose: UploadPurpose): string {
  const mb = Math.round(maxBytesForMime(mime, purpose) / (1024 * 1024));
  return `File exceeds the ${mb} MB limit for this media type.`;
}

export function parsePurpose(raw: unknown): UploadPurpose {
  return raw === 'avatar' ? 'avatar' : raw === 'status' ? 'status' : 'chat';
}

// Verify real file contents match the declared MIME family (images/video) using magic bytes.
export function sniffMediaKind(filePath: string): 'image' | 'video' | 'other' {
  let head = Buffer.alloc(16);
  try {
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
  } catch {
    return 'other';
  }
  return sniffMediaKindFromBuffer(head);
}

export function sniffMediaKindFromBuffer(buf: Buffer): 'image' | 'video' | 'other' {
  const head = buf.subarray(0, 16);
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
  // QuickTime/MOV files recorded on iPhone may begin with a non-ftyp atom
  if (/^(moov|mdat|wide|free|skip|pnot)$/.test(ascii4)) return 'video';
  if (hex.startsWith('1a45dfa3') || head.subarray(0, 4).toString('latin1') === 'RIFF') return 'video';
  return 'other';
}

export interface StoredAsset {
  mediaUrl: string;
  mediaPublicId?: string;
  mediaResourceType?: string;
}

export function toDeliverableUrl(secureUrl: string, resourceType: string, mime: string): string {
  // iPhone .mov / 3gp clips: have Cloudinary deliver H.264 MP4 so Android and desktop Chrome can play them.
  if (resourceType === 'video' && /(quicktime|3gpp|x-msvideo|x-matroska)/.test(mime)) {
    return secureUrl.replace('/video/upload/', '/video/upload/f_mp4,vc_h264/').replace(/\.[a-z0-9]+$/i, '.mp4');
  }
  return secureUrl;
}

export async function pushFileToCloudinary(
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
export function parseCloudinaryUrl(rawUrl: string): { publicId: string; resourceType: 'image' | 'video' | 'raw' } | null {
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
export async function sweepExpiredStatusMedia(): Promise<void> {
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

// Delete one status asset by URL. Only files under waqas-chat/status/ are ever touched, so a status
// document that points at chat or avatar media cannot cause that media to be deleted.
// When ownerUid is supplied, only assets inside waqas-chat/status/<ownerUid>/ can be deleted.
// Returns true if an asset was removed, false if the URL is not a matching status asset of ours.
export async function deleteStatusAssetByUrl(mediaUrl: string, ownerUid?: string): Promise<boolean> {
  if (!CLOUDINARY_ENABLED) return false;
  const parsed = parseCloudinaryUrl(mediaUrl);
  const requiredPrefix = ownerUid
    ? `${CLOUDINARY_ROOT_FOLDER}/status/${ownerUid.replace(/[^a-zA-Z0-9_-]/g, '')}/`
    : `${CLOUDINARY_ROOT_FOLDER}/status/`;
  if (!parsed || !parsed.publicId.startsWith(requiredPrefix)) return false;
  await cloudinary.uploader.destroy(parsed.publicId, { resource_type: parsed.resourceType, invalidate: true });
  return true;
}

// Live credential check against the Cloudinary Admin API (api.ping). Never exposes secrets.
export type CloudinaryAuthState = 'unchecked' | 'ok' | 'rejected' | 'unreachable' | 'disabled';
let cloudinaryAuthState: CloudinaryAuthState = CLOUDINARY_ENABLED ? 'unchecked' : 'disabled';
let cloudinaryAuthCheckedAt = 0;

export function getCloudinaryAuthStatus() {
  return {
    state: cloudinaryAuthState,
    checkedAt: cloudinaryAuthCheckedAt ? new Date(cloudinaryAuthCheckedAt).toISOString() : null,
  };
}

export async function checkCloudinaryAuth(): Promise<CloudinaryAuthState> {
  if (!CLOUDINARY_ENABLED) {
    cloudinaryAuthState = 'disabled';
    return cloudinaryAuthState;
  }
  try {
    await cloudinary.api.ping();
    cloudinaryAuthState = 'ok';
    console.info(`[cloudinary] Credential check OK for cloud "${CLOUDINARY_CLOUD_NAME}".`);
  } catch (err) {
    const e = err as { http_code?: number; error?: { http_code?: number; message?: string }; message?: string };
    const code = e?.http_code ?? e?.error?.http_code;
    const msg = (e?.error?.message || e?.message || '').replace(/cloudinary:\/\/\S+/g, '[redacted]');
    cloudinaryAuthState = code === 401 || code === 403 ? 'rejected' : 'unreachable';
    console.error(`[cloudinary] Credential check ${cloudinaryAuthState} (http ${code ?? 'n/a'}): ${msg}`);
  }
  cloudinaryAuthCheckedAt = Date.now();
  return cloudinaryAuthState;
}

export function getCloudinaryDiagnostic() {
  return {
    enabled: CLOUDINARY_ENABLED,
    reason: CLOUDINARY_CONFIG_REASON,
    cloudNameConfigured: Boolean(CLOUDINARY_CLOUD_NAME),
    limitsBytes: CLOUDINARY_ENABLED ? CLOUDINARY_LIMITS_BYTES : null,
    message: CLOUDINARY_CONFIG_MESSAGE,
  };
}

export function safeUnlink(p: string | undefined): void {
  if (!p) return;
  try {
    fs.rmSync(p, { force: true });
  } catch {
    // ignore
  }
}

// Turn a Cloudinary SDK failure into a message a user can act on (never includes credentials).
export function describeCloudinaryError(err: unknown): string {
  const raw = err as { http_code?: number; message?: string; error?: { http_code?: number; message?: string } } | undefined;
  const e = { http_code: raw?.http_code ?? raw?.error?.http_code, message: raw?.message || raw?.error?.message };
  const msg = (e.message || '').toLowerCase();
  if (/cloud_name is disabled|disabled customer|account is disabled/.test(msg)) {
    return 'The media storage account is disabled. Please contact support.';
  }
  if (e?.http_code === 401 || e?.http_code === 403 || /invalid api|invalid signature|unauthorized|must supply api/.test(msg)) {
    return 'Media storage rejected the server credentials. Please contact support.';
  }
  if (/file size too large|too large|maximum is/.test(msg)) {
    return 'This file is too large for media storage. Choose a smaller photo or video.';
  }
  if (/invalid image file|invalid video file|unsupported|corrupt|not a valid/.test(msg)) {
    return 'This photo or video format could not be processed. Try a different file.';
  }
  if (e?.http_code === 420 || e?.http_code === 429 || /rate limit/.test(msg)) {
    return 'Media storage is busy right now. Please try again in a minute.';
  }
  if (/timeout|econnreset|enotfound|etimedout|network/.test(msg)) {
    return 'Network problem while saving the media. Please try again.';
  }
  return 'Media storage upload failed. Please try again.';
}

export function logCloudinaryError(context: string, err: unknown): string {
  const er = err as { message?: string; http_code?: number; error?: { message?: string; http_code?: number } };
  const msg = er?.message || er?.error?.message || 'Cloudinary request failed';
  const code = er?.http_code ?? er?.error?.http_code;
  // Message and HTTP status only: never log request options/config which could include credentials.
  console.error(`[cloudinary] ${context} (http ${code ?? 'n/a'}): ${msg.replace(/cloudinary:\/\/\S+/g, '[redacted]')}`);
  return msg.replace(/cloudinary:\/\/\S+/g, '[redacted]');
}

