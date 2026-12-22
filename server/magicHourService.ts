/**
 * Official Magic Hour API v1 client (server-side only).
 * Documentation: https://docs.magichour.ai
 * Base URL: https://api.magichour.ai
 *
 * Security:
 * - Reads MAGIC_HOUR_API_KEY strictly from process.env (never exposed or logged).
 * - Validates download URLs to HTTPS public hosts only (SSRF protection).
 * - Never attaches Bearer token to pre-signed PUT upload URLs or CDN downloads.
 */

export const MAGIC_HOUR_API_BASE = 'https://api.magichour.ai';
export const DEFAULT_MAGIC_HOUR_IMAGE_MODEL = 'z-image-turbo';
export const DEFAULT_MAGIC_HOUR_IMAGE_RESOLUTION = '640px';
export const DEFAULT_MAGIC_HOUR_VIDEO_MODEL = 'ltx-2.5';
export const DEFAULT_MAGIC_HOUR_VIDEO_RESOLUTION = '480p';

export interface MagicHourAccountInfo {
  credits?: number;
  rawPlan?: string;
}

export interface MagicHourProjectStatus {
  id: string;
  status: 'queued' | 'rendering' | 'complete' | 'error' | 'canceled' | 'draft' | string;
  creditsCharged?: number;
  errorMessage?: string;
  downloads: Array<{ url: string; expiresAt?: string }>;
}

export class MagicHourApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'MagicHourApiError';
    this.status = status;
    this.code = code;
  }
}

export function isMagicHourConfigured(): boolean {
  return Boolean((process.env.MAGIC_HOUR_API_KEY || '').trim());
}

export function getMagicHourApiKey(): string {
  return (process.env.MAGIC_HOUR_API_KEY || '').trim();
}

export function mapDurationToSeconds(duration?: string): number {
  const match = String(duration || '').match(/(\d+(?:\.\d+)?)/);
  const parsed = match ? Number(match[1]) : 5;
  if (!Number.isFinite(parsed) || parsed <= 0) return 5;
  return Math.max(3, Math.min(10, Math.round(parsed)));
}

export function mapAspectRatioForMagicHour(ratio?: string): '1:1' | '16:9' | '9:16' {
  const clean = String(ratio || '1:1').trim();
  if (clean === '16:9' || clean === '4:3') return '16:9';
  if (clean === '9:16' || clean === '3:4') return '9:16';
  return '1:1';
}

export function extensionFromMimeType(mimeType: string): 'png' | 'jpg' | 'webp' {
  const lower = String(mimeType || '').toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  return 'png';
}

/**
 * Conservative zero-charge estimate of Magic Hour credits per official published rates:
 * - z-image-turbo: ~5 credits at 640px (free-tier resolution cap), higher at 1K/2K.
 * - ltx-2.5: ~24 credits/sec at 480p, ~48/sec at 720p, ~72/sec at 1080p.
 */
export function estimateMagicHourImageCredits(resolution?: string): number {
  const r = String(resolution || DEFAULT_MAGIC_HOUR_IMAGE_RESOLUTION).toLowerCase();
  if (r.includes('2048') || r.includes('2k')) return 30;
  if (r.includes('1024') || r.includes('1k')) return 15;
  return 5;
}

export function estimateMagicHourVideoCredits(duration?: string, resolution?: string): number {
  const seconds = mapDurationToSeconds(duration);
  const r = String(resolution || DEFAULT_MAGIC_HOUR_VIDEO_RESOLUTION).toLowerCase();
  let perSecond = 24; // 480p (free-tier resolution cap)
  if (r === '1080p') perSecond = 72;
  else if (r === '720p') perSecond = 48;
  return seconds * perSecond;
}

export function isSafePublicHttpsUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      return false;
    }
    // Reject obvious IPv4 private/loopback/link-local literals
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      const parts = host.split('.').map(Number);
      if (
        parts[0] === 10 ||
        parts[0] === 127 ||
        parts[0] === 0 ||
        (parts[0] === 169 && parts[1] === 254) ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 192 && parts[1] === 168)
      ) {
        return false;
      }
    }
    if (host.includes(':') && (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80'))) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function classifyMagicHourError(httpStatus: number, payload: unknown, fallbackMessage: string): MagicHourApiError {
  let detail = '';
  if (payload && typeof payload === 'object') {
    const rec = payload as { message?: unknown; error?: unknown };
    if (typeof rec.message === 'string' && rec.message.trim()) {
      detail = rec.message.trim();
    } else if (typeof rec.error === 'string' && rec.error.trim()) {
      detail = rec.error.trim();
    } else if (rec.error && typeof rec.error === 'object' && typeof (rec.error as { message?: unknown }).message === 'string') {
      detail = ((rec.error as { message: string }).message || '').trim();
    }
  }
  const combined = `${detail} ${fallbackMessage}`.toLowerCase();

  if (httpStatus === 401 || httpStatus === 403) {
    return new MagicHourApiError(
      503,
      'api_key_invalid',
      'Magic Hour API authentication failed. Verify MAGIC_HOUR_API_KEY in Settings > Secrets or Railway Variables.'
    );
  }
  if (httpStatus === 402 || combined.includes('insufficient credit') || combined.includes('not enough credit') || combined.includes('out of credits')) {
    return new MagicHourApiError(
      402,
      'insufficient_credits',
      'Your Magic Hour account does not have enough credits for this generation. Add credits manually if you want to continue — automatic billing is never enabled.'
    );
  }
  if (httpStatus === 429 || combined.includes('rate limit')) {
    return new MagicHourApiError(
      429,
      'quota_exceeded',
      'Magic Hour API rate limit reached. Please wait a moment and try again.'
    );
  }
  return new MagicHourApiError(
    httpStatus >= 400 && httpStatus < 600 ? httpStatus : 502,
    'provider_error',
    `Magic Hour API error: ${(detail || fallbackMessage).slice(0, 260)}`
  );
}

function parseProjectResponse(payload: unknown): MagicHourProjectStatus {
  const rec = (payload || {}) as {
    id?: unknown;
    status?: unknown;
    credits_charged?: unknown;
    error?: unknown;
    downloads?: Array<{ url?: unknown; expires_at?: unknown }>;
  };
  const errObj = rec.error as { message?: unknown; code?: unknown } | string | null | undefined;
  const errorMessage =
    typeof errObj === 'string'
      ? errObj
      : errObj && typeof errObj === 'object' && typeof errObj.message === 'string'
        ? errObj.message
        : undefined;

  const downloads = Array.isArray(rec.downloads)
    ? rec.downloads
        .filter((d) => d && typeof d.url === 'string' && d.url.trim())
        .map((d) => ({
          url: String(d.url).trim(),
          expiresAt: typeof d.expires_at === 'string' ? d.expires_at : undefined,
        }))
    : [];

  return {
    id: String(rec.id || ''),
    status: String(rec.status || 'queued'),
    creditsCharged: typeof rec.credits_charged === 'number' ? rec.credits_charged : undefined,
    errorMessage,
    downloads,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new MagicHourApiError(499, 'cancelled', 'Generation was cancelled.'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new MagicHourApiError(499, 'cancelled', 'Generation was cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class MagicHourService {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(options?: { baseUrl?: string; fetchFn?: typeof fetch }) {
    this.baseUrl = (options?.baseUrl || MAGIC_HOUR_API_BASE).replace(/\/+$/, '');
    this.fetchFn = options?.fetchFn || fetch;
  }

  private requireKey(): string {
    const key = getMagicHourApiKey();
    if (!key) {
      throw new MagicHourApiError(
        503,
        'api_key_invalid',
        'MAGIC_HOUR_API_KEY is not configured on the server. Add it in Settings > Secrets or Railway Variables.'
      );
    }
    return key;
  }

  private async requestJson(
    method: 'GET' | 'POST' | 'DELETE',
    apiPath: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<unknown> {
    const key = this.requireKey();
    const res = await this.fetchFn(`${this.baseUrl}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal,
    });

    const text = await res.text().catch(() => '');
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text.slice(0, 240) };
      }
    }

    if (!res.ok) {
      throw classifyMagicHourError(res.status, parsed, `HTTP ${res.status} on ${apiPath}`);
    }
    return parsed;
  }

  /** GET /v1/account — Verify API key & inspect remaining credits without charging anything. */
  public async getAccountInfo(signal?: AbortSignal): Promise<MagicHourAccountInfo> {
    const data = (await this.requestJson('GET', '/v1/account', undefined, signal)) as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return {};
    const candidates = [data.credits, data.remaining_credits, data.credit_balance, data.balance];
    const credits = candidates.find((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const rawPlan =
      typeof data.tier === 'string'
        ? data.tier
        : typeof data.plan === 'string'
        ? data.plan
        : typeof data.subscription_tier === 'string'
          ? data.subscription_tier
          : undefined;
    return { credits, rawPlan };
  }

  /** Upload a local image buffer via POST /v1/files/upload-urls + PUT to pre-signed URL. */
  public async uploadReferenceImage(params: {
    buffer: Buffer;
    mimeType: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const extension = extensionFromMimeType(params.mimeType);
    const resp = await this.requestJson(
      'POST',
      '/v1/files/upload-urls',
      { items: [{ type: 'image', extension }] },
      params.signal
    );

    const list = Array.isArray(resp)
      ? resp
      : resp && typeof resp === 'object' && Array.isArray((resp as { items?: unknown[] }).items)
        ? (resp as { items: unknown[] }).items
        : [];
    const first = (list[0] || {}) as { upload_url?: unknown; file_path?: unknown };
    const uploadUrl = typeof first.upload_url === 'string' ? first.upload_url.trim() : '';
    const filePath = typeof first.file_path === 'string' ? first.file_path.trim() : '';

    if (!uploadUrl || !filePath || !isSafePublicHttpsUrl(uploadUrl)) {
      throw new MagicHourApiError(502, 'provider_error', 'Magic Hour did not return a valid image upload URL.');
    }

    // Never send Magic Hour Bearer token to the pre-signed storage PUT URL
    const putRes = await this.fetchFn(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': params.mimeType || 'image/png',
      },
      body: new Uint8Array(params.buffer),
      signal: params.signal,
    });
    if (!putRes.ok) {
      throw new MagicHourApiError(putRes.status, 'provider_error', `Uploading reference image to Magic Hour failed (HTTP ${putRes.status}).`);
    }
    return filePath;
  }

  /** POST /v1/ai-image-generator */
  public async createImageProject(params: {
    prompt: string;
    aspectRatio?: string;
    resolution?: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<MagicHourProjectStatus> {
    const model = (params.model || process.env.MAGIC_HOUR_IMAGE_MODEL || DEFAULT_MAGIC_HOUR_IMAGE_MODEL).trim();
    const resolution = (params.resolution || process.env.MAGIC_HOUR_IMAGE_RESOLUTION || DEFAULT_MAGIC_HOUR_IMAGE_RESOLUTION).trim();
    const aspectRatio = mapAspectRatioForMagicHour(params.aspectRatio);

    const payload = await this.requestJson(
      'POST',
      '/v1/ai-image-generator',
      {
        model,
        image_count: 1,
        aspect_ratio: aspectRatio,
        resolution,
        name: `WAQAS AI Image ${Date.now()}`,
        style: {
          prompt: params.prompt.trim().slice(0, 2000),
          tool: 'general',
        },
      },
      params.signal
    );
    return parseProjectResponse(payload);
  }

  /** GET /v1/image-projects/{id} */
  public async getImageProject(projectId: string, signal?: AbortSignal): Promise<MagicHourProjectStatus> {
    const payload = await this.requestJson('GET', `/v1/image-projects/${encodeURIComponent(projectId)}`, undefined, signal);
    return parseProjectResponse(payload);
  }

  public async waitForImageProject(
    projectId: string,
    options?: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal }
  ): Promise<MagicHourProjectStatus> {
    const timeoutMs = options?.timeoutMs ?? 120_000;
    const intervalMs = options?.intervalMs ?? 2_000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const current = await this.getImageProject(projectId, options?.signal);
      if (current.status === 'complete') {
        return current;
      }
      if (current.status === 'error') {
        throw classifyMagicHourError(502, { message: current.errorMessage || 'Image generation failed.' }, 'Image project failed');
      }
      if (current.status === 'canceled') {
        throw new MagicHourApiError(499, 'cancelled', 'Image generation was cancelled.');
      }
      await sleep(intervalMs, options?.signal);
    }
    throw new MagicHourApiError(504, 'timeout', 'Magic Hour image generation timed out. Please try again.');
  }

  /** POST /v1/text-to-video */
  public async createTextToVideoProject(params: {
    prompt: string;
    aspectRatio?: string;
    duration?: string;
    resolution?: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<MagicHourProjectStatus> {
    const model = (params.model || process.env.MAGIC_HOUR_VIDEO_MODEL || DEFAULT_MAGIC_HOUR_VIDEO_MODEL).trim();
    const resolution = (params.resolution || process.env.MAGIC_HOUR_VIDEO_RESOLUTION || DEFAULT_MAGIC_HOUR_VIDEO_RESOLUTION).trim();
    const aspectRatio = mapAspectRatioForMagicHour(params.aspectRatio);
    const endSeconds = mapDurationToSeconds(params.duration);

    const payload = await this.requestJson(
      'POST',
      '/v1/text-to-video',
      {
        model,
        name: `WAQAS AI Video ${Date.now()}`,
        resolution,
        end_seconds: endSeconds,
        aspect_ratio: aspectRatio,
        audio: false,
        style: {
          prompt: params.prompt.trim().slice(0, 2000),
        },
      },
      params.signal
    );
    return parseProjectResponse(payload);
  }

  /** POST /v1/image-to-video */
  public async createImageToVideoProject(params: {
    prompt: string;
    imageFilePath: string;
    duration?: string;
    resolution?: string;
    model?: string;
    signal?: AbortSignal;
  }): Promise<MagicHourProjectStatus> {
    const model = (params.model || process.env.MAGIC_HOUR_VIDEO_MODEL || DEFAULT_MAGIC_HOUR_VIDEO_MODEL).trim();
    const resolution = (params.resolution || process.env.MAGIC_HOUR_VIDEO_RESOLUTION || DEFAULT_MAGIC_HOUR_VIDEO_RESOLUTION).trim();
    const endSeconds = mapDurationToSeconds(params.duration);

    const payload = await this.requestJson(
      'POST',
      '/v1/image-to-video',
      {
        model,
        name: `WAQAS AI Image-to-Video ${Date.now()}`,
        resolution,
        end_seconds: endSeconds,
        audio: false,
        assets: {
          image_file_path: params.imageFilePath,
        },
        style: {
          prompt: (params.prompt || 'Animate this image with smooth cinematic motion.').trim().slice(0, 2000),
        },
      },
      params.signal
    );
    return parseProjectResponse(payload);
  }

  /** GET /v1/video-projects/{id} */
  public async getVideoProject(projectId: string, signal?: AbortSignal): Promise<MagicHourProjectStatus> {
    const payload = await this.requestJson('GET', `/v1/video-projects/${encodeURIComponent(projectId)}`, undefined, signal);
    return parseProjectResponse(payload);
  }

  /** DELETE /v1/video-projects/{id} */
  public async deleteVideoProject(projectId: string): Promise<void> {
    try {
      await this.requestJson('DELETE', `/v1/video-projects/${encodeURIComponent(projectId)}`);
    } catch {
      // Best-effort remote cancellation cleanup
    }
  }

  public async waitForVideoProject(
    projectId: string,
    options?: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal }
  ): Promise<MagicHourProjectStatus> {
    const timeoutMs = options?.timeoutMs ?? 240_000;
    const intervalMs = options?.intervalMs ?? 3_000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const current = await this.getVideoProject(projectId, options?.signal);
      if (current.status === 'complete') {
        return current;
      }
      if (current.status === 'error') {
        throw classifyMagicHourError(502, { message: current.errorMessage || 'Video generation failed.' }, 'Video project failed');
      }
      if (current.status === 'canceled') {
        throw new MagicHourApiError(499, 'cancelled', 'Video generation was cancelled.');
      }
      await sleep(intervalMs, options?.signal);
    }
    throw new MagicHourApiError(504, 'timeout', 'Magic Hour video generation timed out. Please retry with a shorter duration.');
  }

  /** Download output image/video bytes safely from Magic Hour's verified HTTPS CDN URL. */
  public async downloadOutputBuffer(
    downloadUrl: string,
    maxBytes: number,
    signal?: AbortSignal
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    if (!isSafePublicHttpsUrl(downloadUrl)) {
      throw new MagicHourApiError(502, 'provider_error', 'Magic Hour returned an unsafe download URL.');
    }
    const res = await this.fetchFn(downloadUrl, { signal });
    if (!res.ok) {
      throw new MagicHourApiError(res.status, 'provider_error', `Downloading Magic Hour output failed (HTTP ${res.status}).`);
    }
    const contentLength = Number(res.headers.get('content-length') || 0);
    if (contentLength > maxBytes) {
      throw new MagicHourApiError(413, 'provider_error', 'Generated media file exceeded the maximum allowed size.');
    }
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new MagicHourApiError(413, 'provider_error', 'Generated media file exceeded the maximum allowed size.');
    }
    const mimeType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    return { buffer: Buffer.from(arr), mimeType };
  }
}
