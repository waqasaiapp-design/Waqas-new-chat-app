import crypto from 'crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

// ---------------------------------------------------------------------------
// Backblaze B2 through its S3-compatible API.
// Credentials come ONLY from environment variables and are never logged, returned to clients or committed.
//   B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET_NAME, B2_ENDPOINT, B2_REGION
// ---------------------------------------------------------------------------

export const B2_ROOT_PREFIX = 'waqas-chat';
export const B2_REQUIRED_VARS = ['B2_KEY_ID', 'B2_APPLICATION_KEY', 'B2_BUCKET_NAME', 'B2_ENDPOINT', 'B2_REGION'] as const;

// Backblaze S3 API facts (https://www.backblaze.com/docs/cloud-storage-s3-compatible-api):
//  - multipart parts: 5 MB minimum (except the last), 5 GB maximum, at most 10,000 parts
//  - largest object: 10 TB; single PutObject: 5 GB
export const B2_MIN_PART_BYTES = 5 * 1024 * 1024;
export const B2_MAX_PARTS = 10_000;
/** Part size we ask the browser to use. Each part passes through server memory once, so keep it modest. */
export const B2_PART_BYTES = 8 * 1024 * 1024;

function envMb(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
/** App-level cap per file (B2 itself allows up to 10 TB). Raise with B2_MAX_UPLOAD_MB, hard ceiling 5 GB. */
export const B2_MAX_UPLOAD_BYTES = Math.min(envMb('B2_MAX_UPLOAD_MB', 2048), 5 * 1024) * 1024 * 1024;

export interface B2Config {
  keyId: string;
  applicationKey: string;
  bucket: string;
  endpoint: string;
  region: string;
}

export interface B2Diagnosis {
  missing: string[];
  problems: string[];
  config: B2Config | null;
}

/** Validate environment variables. Never includes any value in its output, only variable names and rules. */
export function diagnoseB2Env(env: Record<string, string | undefined>): B2Diagnosis {
  const get = (k: string) => (env[k] || '').trim();
  const missing = B2_REQUIRED_VARS.filter((k) => !get(k));
  const problems: string[] = [];
  const keyId = get('B2_KEY_ID');
  const endpoint = get('B2_ENDPOINT');
  const region = get('B2_REGION');
  const bucket = get('B2_BUCKET_NAME');
  // Application key IDs are 25 hex characters (older ones 12). A 31-char value is the secret key, not the ID.
  if (keyId && !/^[0-9a-f]{12}([0-9a-f]{13})?$/i.test(keyId)) {
    problems.push(
      'B2_KEY_ID does not look like a Backblaze keyID (expected 25 hex characters such as 005xxxxxxxxxxxx0000000001). ' +
        'Make sure you did not paste the applicationKey, the key name, or the bucket name here.'
    );
  }
  if (endpoint) {
    // Local S3 emulators (MinIO) are allowed for development tests only, never in production.
    const devEndpoint = env.NODE_ENV !== 'production' && env.B2_DEV_ALLOW_ANY_ENDPOINT === '1' && /^https?:\/\//.test(endpoint);
    if (devEndpoint) {
      // skip the backblazeb2.com shape check
    } else if (!/^https:\/\/s3\.[a-z0-9-]+\.backblazeb2\.com\/?$/i.test(endpoint)) {
      problems.push('B2_ENDPOINT must look like https://s3.<region>.backblazeb2.com (https, no bucket name, no path).');
    } else if (region) {
      const m = endpoint.match(/^https:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com/i);
      if (m && m[1].toLowerCase() !== region.toLowerCase()) {
        problems.push('B2_REGION does not match the region inside B2_ENDPOINT.');
      }
    }
  }
  if (region && !/^[a-z]{2}-[a-z]+-\d{3}$/i.test(region)) {
    problems.push('B2_REGION must look like us-west-004 or eu-central-003.');
  }
  if (bucket && !/^[a-zA-Z0-9-]{6,50}$/.test(bucket)) {
    problems.push('B2_BUCKET_NAME must be 6-50 characters: letters, digits and hyphens only.');
  }
  const ok = missing.length === 0 && problems.length === 0;
  return {
    missing,
    problems,
    config: ok
      ? {
          keyId,
          applicationKey: get('B2_APPLICATION_KEY'),
          bucket,
          endpoint: endpoint.replace(/\/$/, ''),
          region,
        }
      : null,
  };
}

const diagnosis = diagnoseB2Env(process.env);
export const B2_DIAGNOSIS = { missing: diagnosis.missing, problems: diagnosis.problems };
export const B2_CONFIGURED = diagnosis.config !== null;
const anyB2VarSet = B2_REQUIRED_VARS.some((k) => (process.env[k] || '').trim());
if (anyB2VarSet && !B2_CONFIGURED) {
  console.warn(
    `[b2] Backblaze B2 is only partly configured. Missing: ${diagnosis.missing.join(', ') || 'none'}.` +
      (diagnosis.problems.length ? ` Problems: ${diagnosis.problems.join(' ')}` : '') +
      ' B2 uploads stay disabled until fixed.'
  );
}

export type MediaProvider = 'b2' | 'cloudinary' | 'local';

/**
 * Which provider receives NEW uploads. MEDIA_STORAGE_PROVIDER=b2|cloudinary forces one; the default ("auto")
 * prefers B2 when fully configured, then Cloudinary. Existing Cloudinary URLs keep working either way.
 */
export function chooseProvider(opts: { pref?: string; b2: boolean; cloudinary: boolean }): MediaProvider {
  const pref = (opts.pref || 'auto').trim().toLowerCase();
  if (pref === 'cloudinary') return opts.cloudinary ? 'cloudinary' : opts.b2 ? 'b2' : 'local';
  if (pref === 'b2') return opts.b2 ? 'b2' : opts.cloudinary ? 'cloudinary' : 'local';
  return opts.b2 ? 'b2' : opts.cloudinary ? 'cloudinary' : 'local';
}

let client: S3Client | null = null;
function s3(): S3Client {
  if (!diagnosis.config) throw new Error('Backblaze B2 is not configured.');
  if (!client) {
    client = new S3Client({
      region: diagnosis.config.region,
      endpoint: diagnosis.config.endpoint,
      credentials: { accessKeyId: diagnosis.config.keyId, secretAccessKey: diagnosis.config.applicationKey },
      // B2 does not accept the SDK's newer default CRC32 trailer checksums
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      forcePathStyle: true, // B2 supports path-style; also needed by local S3 emulators
      maxAttempts: 3,
    });
  }
  return client;
}
function bucket(): string {
  return diagnosis.config!.bucket;
}

// --------------------------------------------------------------------------- keys & URLs
export type B2Purpose = 'avatar' | 'chat' | 'status';

export function safeUidSegment(uid: string): string {
  return uid.replace(/[^a-zA-Z0-9_-]/g, '');
}

export function safeFileName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.{2,}/g, '.').replace(/^\.+/, '').slice(-100);
  return cleaned || 'file';
}

export function buildObjectKey(uid: string, purpose: B2Purpose, originalName: string, id = crypto.randomUUID()): string {
  return `${B2_ROOT_PREFIX}/${purpose}/${safeUidSegment(uid)}/${id}-${safeFileName(originalName)}`;
}

/** Keys we issue always look like waqas-chat/<purpose>/<uid>/<uuid>-<name>. Reject anything else. */
export function parseObjectKey(key: string): { purpose: B2Purpose; uid: string } | null {
  const m = /^waqas-chat\/(avatar|chat|status)\/([a-zA-Z0-9_-]+)\/[0-9a-f-]{36}-[a-zA-Z0-9._-]+$/.exec(key);
  return m ? { purpose: m[1] as B2Purpose, uid: m[2] } : null;
}

/** Same deletion policy as Cloudinary media: chat media by anyone in the chat, avatar/status only by the owner. */
export function canDeleteKey(key: string, uid: string, statusScoped: boolean): boolean {
  const p = parseObjectKey(key);
  const me = safeUidSegment(uid);
  if (!p || !me) return false;
  if (statusScoped) return p.purpose === 'status' && p.uid === me;
  if (p.purpose === 'chat') return true;
  return p.uid === me;
}

const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url').toString('utf8');

export function signValue(secret: string, value: string): string {
  return crypto.createHmac('sha256', secret).update(value).digest('hex');
}
function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Stable URL stored in Firestore messages/statuses. The server redirects it to a short-lived signed B2 link. */
export function buildMediaUrl(secret: string, key: string): string {
  return `/api/media/b2/${b64u(key)}?sig=${signValue(secret, `b2:${key}`)}`;
}

export function parseMediaUrl(secret: string, urlOrPath: string): string | null {
  try {
    const u = new URL(urlOrPath, 'http://local.invalid');
    const m = /^\/api\/media\/b2\/([A-Za-z0-9_-]+)$/.exec(u.pathname);
    if (!m) return null;
    const key = unb64u(m[1]);
    return parseObjectKey(key) && safeEqualHex(signValue(secret, `b2:${key}`), u.searchParams.get('sig') || '') ? key : null;
  } catch {
    return null;
  }
}

// Resumable-upload session: carried in a signed token, so no server disk or memory is needed and
// an upload can resume after a server restart as long as the signing secret is unchanged.
export interface B2UploadSession {
  key: string;
  uploadId: string;
  uid: string;
  mime: string;
  name: string;
  size: number;
  partSize: number;
  totalParts: number;
  purpose: B2Purpose;
  exp: number;
}
export function encodeSession(secret: string, s: B2UploadSession): string {
  const body = b64u(JSON.stringify(s));
  return `${body}.${signValue(secret, `sess:${body}`)}`;
}
export function decodeSession(secret: string, token: string, nowMs = Date.now()): B2UploadSession | null {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig || !safeEqualHex(signValue(secret, `sess:${body}`), sig)) return null;
  try {
    const s = JSON.parse(unb64u(body)) as B2UploadSession;
    return s.exp > nowMs ? s : null;
  } catch {
    return null;
  }
}

export function planParts(size: number, partSize = B2_PART_BYTES): { partSize: number; totalParts: number } {
  let ps = Math.max(partSize, B2_MIN_PART_BYTES);
  while (Math.ceil(size / ps) > B2_MAX_PARTS) ps *= 2;
  return { partSize: ps, totalParts: Math.max(1, Math.ceil(size / ps)) };
}

// --------------------------------------------------------------------------- S3 operations
const disposition = (name: string) => `inline; filename*=UTF-8''${encodeURIComponent(name.slice(0, 200))}`;

export async function startMultipart(key: string, mime: string, name: string): Promise<string> {
  const r = await s3().send(
    new CreateMultipartUploadCommand({ Bucket: bucket(), Key: key, ContentType: mime, ContentDisposition: disposition(name) })
  );
  if (!r.UploadId) throw new Error('B2 did not return an upload id.');
  return r.UploadId;
}

export async function uploadPart(key: string, uploadId: string, partNumber: number, body: Buffer): Promise<string> {
  const r = await s3().send(
    new UploadPartCommand({ Bucket: bucket(), Key: key, UploadId: uploadId, PartNumber: partNumber, Body: body, ContentLength: body.length })
  );
  return r.ETag || '';
}

export async function listUploadedParts(key: string, uploadId: string): Promise<{ partNumber: number; size: number; etag: string }[]> {
  const out: { partNumber: number; size: number; etag: string }[] = [];
  let marker: string | undefined;
  for (;;) {
    const r = await s3().send(new ListPartsCommand({ Bucket: bucket(), Key: key, UploadId: uploadId, PartNumberMarker: marker, MaxParts: 1000 }));
    for (const p of r.Parts || []) out.push({ partNumber: p.PartNumber!, size: p.Size || 0, etag: p.ETag || '' });
    if (!r.IsTruncated) break;
    marker = r.NextPartNumberMarker;
  }
  return out;
}

export async function finishMultipart(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void> {
  await s3().send(
    new CompleteMultipartUploadCommand({
      Bucket: bucket(),
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
    })
  );
}

export async function abortMultipart(key: string, uploadId: string): Promise<void> {
  await s3().send(new AbortMultipartUploadCommand({ Bucket: bucket(), Key: key, UploadId: uploadId }));
}

export async function putObject(key: string, body: Buffer, contentType: string, name?: string): Promise<void> {
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentLength: body.length,
      ContentType: contentType,
      ...(name ? { ContentDisposition: disposition(name) } : {}),
    })
  );
}

export async function getObjectBuffer(key: string): Promise<Buffer | null> {
  try {
    const r = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    return Buffer.from(await r.Body!.transformToByteArray());
  } catch (e) {
    const code = (e as { name?: string }).name;
    if (code === 'NoSuchKey' || code === 'NotFound') return null;
    throw e;
  }
}

export async function headObject(key: string): Promise<{ size: number; contentType?: string } | null> {
  try {
    const r = await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return { size: r.ContentLength || 0, contentType: r.ContentType };
  } catch (e) {
    const code = (e as { name?: string }).name;
    if (code === 'NotFound' || code === 'NoSuchKey') return null;
    throw e;
  }
}

export async function deleteObject(key: string): Promise<void> {
  await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}

export async function deletePrefix(prefix: string): Promise<number> {
  let n = 0;
  let token: string | undefined;
  do {
    const page = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ContinuationToken: token }));
    const keys = (page.Contents || []).map((o) => ({ Key: o.Key! }));
    if (keys.length) {
      await s3().send(new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: keys, Quiet: true } }));
      n += keys.length;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return n;
}

export async function copyObject(srcKey: string, destKey: string): Promise<void> {
  await s3().send(
    new CopyObjectCommand({
      Bucket: bucket(),
      Key: destKey,
      CopySource: `${bucket()}/${srcKey.split('/').map(encodeURIComponent).join('/')}`,
    })
  );
}

/** Short-lived download link. The bucket can stay private. */
export async function signedDownloadUrl(key: string, opts: { download?: boolean; fileName?: string; expiresInSec?: number } = {}): Promise<string> {
  const name = safeFileName(opts.fileName || key.split('/').pop() || 'waqas-chat-file');
  return getSignedUrl(
    s3(),
    new GetObjectCommand({
      Bucket: bucket(),
      Key: key,
      ...(opts.download ? { ResponseContentDisposition: `attachment; filename="${name}"` } : {}),
    }),
    { expiresIn: opts.expiresInSec ?? 3600 }
  );
}

/** Delete objects under a prefix older than maxAgeMs (expired statuses, abandoned WAQAS SHARE relay chunks). */
export async function sweepOldObjects(prefix: string, maxAgeMs: number): Promise<number> {
  if (!B2_CONFIGURED) return 0;
  let removed = 0;
  let token: string | undefined;
  try {
    do {
      const page = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: prefix, ContinuationToken: token }));
      const stale = (page.Contents || [])
        .filter((o) => o.LastModified && Date.now() - o.LastModified.getTime() > maxAgeMs)
        .map((o) => ({ Key: o.Key! }));
      for (let i = 0; i < stale.length; i += 1000) {
        const batch = stale.slice(i, i + 1000);
        await s3().send(new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: batch, Quiet: true } }));
        removed += batch.length;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  } catch (e) {
    logB2Error('sweep', e);
  }
  return removed;
}

export async function checkBucketReachable(): Promise<void> {
  await s3().send(new HeadBucketCommand({ Bucket: bucket() }));
}

// --------------------------------------------------------------------------- errors
export function describeB2Error(err: unknown): string {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number }; message?: string } | undefined;
  const status = e?.$metadata?.httpStatusCode;
  const name = e?.name || '';
  if (status === 401 || status === 403 || /InvalidAccessKeyId|SignatureDoesNotMatch|AccessDenied|InvalidToken/.test(name)) {
    return 'Media storage rejected the server credentials. Please contact support.';
  }
  if (name === 'NoSuchBucket') return 'Media storage bucket was not found. Please contact support.';
  if (name === 'NoSuchUpload') return 'This upload session expired. Please start the upload again.';
  if (status === 429 || status === 503 || /SlowDown|ServiceUnavailable/.test(name)) {
    return 'Media storage is busy right now. Please try again in a minute.';
  }
  if (/timeout|econnreset|enotfound|etimedout|network/i.test(`${name} ${e?.message || ''}`)) {
    return 'Network problem while saving the media. Please try again.';
  }
  return 'Media storage upload failed. Please try again.';
}

export function logB2Error(context: string, err: unknown): void {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  // Name and HTTP status only: SDK messages/requests can echo request details.
  console.error(`[b2] ${context}: ${e?.name || 'Error'} (HTTP ${e?.$metadata?.httpStatusCode ?? 'n/a'})`);
}
