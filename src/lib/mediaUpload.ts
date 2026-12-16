import { auth, ensureFreshVerifiedToken } from './firebase';

export const AVATAR_ALLOWED_MIME_TYPES = new Set([
  'image/heic',
  'image/heif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024; // 5 MB (after resize)
const AVATAR_MAX_SOURCE_BYTES = 30 * 1024 * 1024; // phone photos are shrunk in the browser before upload

// Raised from 25 MB to 500 MB across chat media, documents, and statuses
export const MAX_MEDIA_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks matching server.ts

export interface ServerMediaLimits {
  storage: 'cloudinary' | 'local';
  imageBytes: number;
  videoBytes: number;
  fileBytes: number;
  avatarBytes: number;
}
let limitsPromise: Promise<ServerMediaLimits | null> | null = null;
export function getServerMediaLimits(): Promise<ServerMediaLimits | null> {
  if (!limitsPromise) {
    limitsPromise = fetch('/api/media/limits')
      .then((r) => (r.ok ? (r.json() as Promise<ServerMediaLimits>) : null))
      .catch(() => null);
    // Don't cache a failed lookup forever
    limitsPromise.then((v) => {
      if (!v) limitsPromise = null;
    });
  }
  return limitsPromise;
}

async function assertWithinServerLimit(file: Blob, mime: string, purpose: string): Promise<void> {
  const limits = await getServerMediaLimits();
  if (!limits) return; // server re-validates anyway
  const max =
    purpose === 'avatar'
      ? limits.avatarBytes
      : mime.startsWith('image/')
        ? limits.imageBytes
        : mime.startsWith('video/') || mime.startsWith('audio/')
          ? limits.videoBytes
          : limits.fileBytes;
  if (file.size > max) {
    const mb = Math.round(max / (1024 * 1024));
    throw new MediaStorageError(`Media Storage error: File is too large. The limit for this type is ${mb} MB.`);
  }
}

export class MediaStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaStorageError';
  }
}

export interface UploadedMediaResult {
  mediaUrl: string;
  mediaName: string;
  mediaSize: number;
  mediaMime: string;
  /** Cloudinary asset id (public_id) when stored on Cloudinary */
  mediaPublicId?: string;
  mediaResourceType?: string;
}

export interface UploadTaskHandle {
  promise: Promise<UploadedMediaResult>;
  cancel: () => void;
}

type ProgressCallback = (
  percent: number,
  bytesTransferred?: number,
  totalBytes?: number
) => void;

const STATUS_ALLOWED_MIME_TYPES = new Set([
  'image/heic',
  'image/heif',
  'video/3gpp',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
]);

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  heic: 'image/heic', heif: 'image/heif',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', '3gp': 'video/3gpp', '3gpp': 'video/3gpp',
};

/** Android/iOS pickers often return files with an empty or generic type; fall back to the extension. */
export function inferMediaMime(file: { type?: string; name?: string }): string {
  const declared = (file.type || '').split(';')[0].trim().toLowerCase();
  if (declared && declared !== 'application/octet-stream') return declared;
  const ext = (file.name || '').split('.').pop()?.toLowerCase() || '';
  return EXT_TO_MIME[ext] || declared;
}

/** Return the file with a reliable MIME type so the server accepts it. */
export function withInferredMime(file: File): File {
  const mime = inferMediaMime(file);
  if (!mime || mime === file.type) return file;
  return new File([file], file.name || `status.${mime.split('/')[1] || 'bin'}`, {
    type: mime,
    lastModified: file.lastModified,
  });
}

function uploadSingleXhr(
  file: Blob,
  filename: string,
  purpose: 'chat' | 'avatar' | 'status',
  token: string,
  onProgress?: ProgressCallback
): { promise: Promise<UploadedMediaResult>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<UploadedMediaResult>((resolve, reject) => {
    const formData = new FormData();
    formData.append('file', file, filename);
    const endpoint = `/api/media/upload?purpose=${purpose}`;
    xhr.open('POST', endpoint, true);
    xhr.timeout = 10 * 60 * 1000;
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && onProgress) {
        onProgress(Math.round((evt.loaded / evt.total) * 100), evt.loaded, evt.total);
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed as UploadedMediaResult);
        } else {
          reject(
            new MediaStorageError(
              `Media Storage error: ${parsed.error || `Upload failed (${xhr.status})`}`
            )
          );
        }
      } catch {
        reject(new MediaStorageError(`Media Storage error: Upload failed (${xhr.status})`));
      }
    };

    xhr.onerror = () => {
      reject(new MediaStorageError('Media Storage error: Network error during file upload.'));
    };

    xhr.ontimeout = () => {
      reject(new MediaStorageError('Media Storage error: Upload timed out. Check your connection and retry.'));
    };

    xhr.onabort = () => {
      reject(new MediaStorageError('Media Storage error: Upload canceled.'));
    };

    xhr.send(formData);
  });

  return { promise, abort: () => xhr.abort() };
}


async function uploadWithRetry(
  file: Blob,
  filename: string,
  purpose: 'chat' | 'avatar' | 'status',
  user: NonNullable<typeof auth.currentUser>,
  onProgress: ProgressCallback | undefined,
  registerCancel: (fn: () => void) => void
): Promise<UploadedMediaResult> {
  let canceled = false;
  let abortCurrent: () => void = () => {};
  registerCancel(() => {
    canceled = true;
    abortCurrent();
  });
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (canceled) throw new MediaStorageError('Media Storage error: Upload canceled.');
    try {
      const token = await user.getIdToken();
      const task = uploadSingleXhr(file, filename, purpose, token, onProgress);
      abortCurrent = task.abort;
      return await task.promise;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : '';
      const transient = /Network error|timed out|\(5\d\d\)|storage upload failed/i.test(msg);
      if (canceled || !transient || attempt === 3) break;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw lastErr instanceof Error ? lastErr : new MediaStorageError('Media Storage error: Upload failed.');
}

async function uploadChunkedExpress(
  file: Blob,
  filename: string,
  mimeType: string,
  uid: string,
  getToken: () => Promise<string>,
  onProgress: ProgressCallback | undefined,
  registerCancel: (fn: () => void) => void,
  purpose: 'chat' | 'status' = 'chat'
): Promise<UploadedMediaResult> {
  const totalSize = file.size;
  const totalChunks = Math.max(1, Math.ceil(totalSize / CHUNK_SIZE_BYTES));
  const sessionKey = `waqas_chunk_sess:${uid}:${filename}:${totalSize}`;

  let canceled = false;
  let activeXhr: XMLHttpRequest | null = null;
  registerCancel(() => {
    canceled = true;
    activeXhr?.abort();
  });

  let token = await getToken();
  let uploadId = '';
  const receivedSet = new Set<number>();

  // Try resuming an existing incomplete upload session for the same file
  try {
    const savedId = sessionStorage.getItem(sessionKey);
    if (savedId) {
      const statusRes = await fetch(`/api/media/upload/status/${encodeURIComponent(savedId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (statusRes.ok) {
        const statusData = (await statusRes.json()) as {
          uploadId: string;
          totalChunks: number;
          totalSize: number;
          receivedChunks: number[];
        };
        if (statusData.totalSize === totalSize && statusData.totalChunks === totalChunks) {
          uploadId = statusData.uploadId;
          statusData.receivedChunks.forEach((idx) => receivedSet.add(idx));
        }
      } else {
        sessionStorage.removeItem(sessionKey);
      }
    }
  } catch {
    // ignore stale resume metadata
  }

  if (!uploadId) {
    const initRes = await fetch('/api/media/upload/init', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        filename,
        mimeType,
        totalSize,
        totalChunks,
        purpose,
      }),
    });
    const initJson = (await initRes.json().catch(() => ({}))) as {
      uploadId?: string;
      error?: string;
    };
    if (!initRes.ok || !initJson.uploadId) {
      throw new MediaStorageError(
        `Media Storage error: ${initJson.error || `Failed to initialize upload (${initRes.status})`}`
      );
    }
    uploadId = initJson.uploadId;
    try {
      sessionStorage.setItem(sessionKey, uploadId);
    } catch {
      // ignore storage quota
    }
  }

  let completedBytes = 0;
  for (let i = 0; i < totalChunks; i += 1) {
    if (receivedSet.has(i)) {
      const start = i * CHUNK_SIZE_BYTES;
      const end = Math.min(totalSize, start + CHUNK_SIZE_BYTES);
      completedBytes += end - start;
    }
  }
  if (onProgress && totalSize > 0) {
    onProgress(Math.min(99, Math.round((completedBytes / totalSize) * 100)), completedBytes, totalSize);
  }

  for (let idx = 0; idx < totalChunks; idx += 1) {
    if (canceled) throw new MediaStorageError('Upload canceled.');
    if (receivedSet.has(idx)) continue;

    const start = idx * CHUNK_SIZE_BYTES;
    const end = Math.min(totalSize, start + CHUNK_SIZE_BYTES);
    const slice = file.slice(start, end);

    let attempt = 0;
    let uploadedChunk = false;
    let lastChunkErr: unknown = null;

    while (attempt < 3 && !uploadedChunk) {
      if (canceled) throw new MediaStorageError('Upload canceled.');
      attempt += 1;
      try {
        token = await getToken();
        await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          activeXhr = xhr;
          xhr.open(
            'PUT',
            `/api/media/upload/chunk/${encodeURIComponent(uploadId)}/${idx}`,
            true
          );
          xhr.setRequestHeader('Authorization', `Bearer ${token}`);
          xhr.setRequestHeader('Content-Type', 'application/octet-stream');

          xhr.upload.onprogress = (evt) => {
            if (evt.lengthComputable && onProgress && totalSize > 0) {
              const currentTotal = Math.min(totalSize, completedBytes + evt.loaded);
              onProgress(
                Math.min(99, Math.round((currentTotal / totalSize) * 100)),
                currentTotal,
                totalSize
              );
            }
          };

          xhr.onload = () => {
            activeXhr = null;
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve();
            } else {
              let msg = `Chunk ${idx + 1}/${totalChunks} failed (${xhr.status})`;
              try {
                const parsed = JSON.parse(xhr.responseText || '{}') as { error?: string };
                if (parsed.error) msg = parsed.error;
              } catch {
                // ignore
              }
              reject(new MediaStorageError(`Media Storage error: ${msg}`));
            }
          };
          xhr.onerror = () => {
            activeXhr = null;
            reject(new MediaStorageError('Network interruption while uploading chunk.'));
          };
          xhr.onabort = () => {
            activeXhr = null;
            reject(new MediaStorageError('Upload canceled.'));
          };

          xhr.send(slice);
        });
        uploadedChunk = true;
        completedBytes += end - start;
        if (onProgress && totalSize > 0) {
          onProgress(
            Math.min(99, Math.round((completedBytes / totalSize) * 100)),
            completedBytes,
            totalSize
          );
        }
      } catch (err) {
        lastChunkErr = err;
        if (canceled) throw err;
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 800 * attempt));
        }
      }
    }

    if (!uploadedChunk) {
      throw lastChunkErr instanceof Error
        ? lastChunkErr
        : new MediaStorageError('Failed to upload file chunk.');
    }
  }

  if (canceled) throw new MediaStorageError('Upload canceled.');

  type CompleteBody = (UploadedMediaResult & { error?: undefined }) | { error?: string };
  let completeJson: CompleteBody = {};
  let completeOk = false;
  for (let attempt = 1; attempt <= 3 && !completeOk; attempt += 1) {
    if (canceled) throw new MediaStorageError('Upload canceled.');
    try {
      token = await getToken();
      const completeRes = await fetch(`/api/media/upload/complete/${encodeURIComponent(uploadId)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      completeJson = (await completeRes.json().catch(() => ({}))) as CompleteBody;
      completeOk = completeRes.ok && 'mediaUrl' in completeJson;
      if (!completeOk) {
        const err = new MediaStorageError(
          `Media Storage error: ${(completeJson as { error?: string }).error || `Assembly failed (${completeRes.status})`}`
        );
        // Only server-side (5xx) failures are worth retrying; the server keeps the uploaded chunks.
        if (completeRes.status < 500 || attempt === 3) throw err;
      }
    } catch (err) {
      if (err instanceof MediaStorageError || attempt === 3) throw err;
      // network failure: fall through to retry
    }
    if (!completeOk) await new Promise((r) => setTimeout(r, 1500 * attempt));
  }
  if (!completeOk || !('mediaUrl' in completeJson)) {
    throw new MediaStorageError('Media Storage error: Upload could not be completed.');
  }

  try {
    sessionStorage.removeItem(sessionKey);
  } catch {
    // ignore
  }
  onProgress?.(100, totalSize, totalSize);
  return completeJson as UploadedMediaResult;
}

export function validateProfilePhotoFile(file: File): void {
  const baseMime = (file.type || '').split(';')[0].trim().toLowerCase();
  if (!AVATAR_ALLOWED_MIME_TYPES.has(baseMime)) {
    throw new MediaStorageError(
      `Media Storage error: Invalid profile photo type (${baseMime || 'unknown'}). Please choose a JPEG, PNG, WebP, or GIF image.`
    );
  }
  if (file.size <= 0) {
    throw new MediaStorageError('Media Storage error: Selected image file is empty.');
  }
  if (file.size > AVATAR_MAX_SOURCE_BYTES) {
    throw new MediaStorageError(
      'Media Storage error: Profile photo is too large. Please choose a smaller image.'
    );
  }
}

// Resize large phone photos to 1024px JPEG in the browser; falls back to the original if the browser can't decode it.
async function prepareAvatarFile(file: File): Promise<File> {
  const baseMime = (file.type || '').split(';')[0].toLowerCase();
  if (baseMime === 'image/gif' || (file.size <= 1024 * 1024 && baseMime !== 'image/heic' && baseMime !== 'image/heif')) {
    return file;
  }
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
    if (!blob || blob.size === 0) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

export function uploadProfilePhoto(
  file: File,
  expectedUid: string,
  onProgress?: ProgressCallback
): UploadTaskHandle {
  try {
    validateProfilePhotoFile(file);
  } catch (err) {
    return {
      promise: Promise.reject(err),
      cancel: () => {},
    };
  }

  let activeCancel: () => void = () => {};

  const promise = (async (): Promise<UploadedMediaResult> => {
    const user = auth.currentUser;
    if (!user || user.uid !== expectedUid) {
      throw new MediaStorageError(
        'Media Storage permission denied: You can only upload profile photos for your own signed-in account.'
      );
    }
    await ensureFreshVerifiedToken(user);
    const prepared = await prepareAvatarFile(file);
    if (prepared.size > AVATAR_MAX_BYTES) {
      throw new MediaStorageError(
        'Media Storage error: Profile photo exceeds the 5 MB maximum size limit.'
      );
    }
    const xhrTask = uploadWithRetry(prepared, prepared.name, 'avatar', user, onProgress, (fn) => {
      activeCancel = fn;
    });
    return xhrTask;
  })();

  return {
    promise,
    cancel: () => {
      activeCancel();
    },
  };
}

export function uploadStatusMedia(
  rawFile: File,
  expectedUid: string,
  onProgress?: ProgressCallback
): UploadTaskHandle {
  const file = withInferredMime(rawFile);
  const baseMime = (file.type || '').split(';')[0].trim().toLowerCase();
  if (!STATUS_ALLOWED_MIME_TYPES.has(baseMime)) {
    return {
      promise: Promise.reject(
        new MediaStorageError(
          `Status media must be an image or MP4/WebM/QuickTime video (received ${baseMime || 'unknown'}).`
        )
      ),
      cancel: () => {},
    };
  }
  if (file.size <= 0 || file.size > MAX_MEDIA_UPLOAD_BYTES) {
    return {
      promise: Promise.reject(
        new MediaStorageError('Status media file must be between 1 byte and 500 MB.')
      ),
      cancel: () => {},
    };
  }

  let activeCancel: () => void = () => {};

  const promise = (async (): Promise<UploadedMediaResult> => {
    const user = auth.currentUser;
    if (!user || user.uid !== expectedUid) {
      throw new MediaStorageError('You must be signed in to upload a status.');
    }
    await ensureFreshVerifiedToken(user);

    const handle = uploadMediaFile(file, file.name, onProgress, 'status');
    activeCancel = handle.cancel;
    return handle.promise;
  })();

  return {
    promise,
    cancel: () => {
      activeCancel();
    },
  };
}

export function uploadMediaFile(
  file: Blob,
  filename: string,
  onProgress?: ProgressCallback,
  purpose: 'chat' | 'avatar' | 'status' = 'chat'
): UploadTaskHandle {
  const maxBytes = purpose === 'avatar' ? AVATAR_MAX_BYTES : MAX_MEDIA_UPLOAD_BYTES;
  if (file.size <= 0) {
    return {
      promise: Promise.reject(new MediaStorageError('Media Storage error: Selected file is empty.')),
      cancel: () => {},
    };
  }
  if (file.size > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    return {
      promise: Promise.reject(
        new MediaStorageError(`Media Storage error: File exceeds the ${maxMb} MB maximum limit.`)
      ),
      cancel: () => {},
    };
  }

  let activeCancel: () => void = () => {};

  const promise = (async (): Promise<UploadedMediaResult> => {
    const user = auth.currentUser;
    if (!user) {
      throw new MediaStorageError('Media Storage error: You must be signed in to upload files.');
    }
    await ensureFreshVerifiedToken(user);
    const baseMime =
      (file.type || '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    await assertWithinServerLimit(file, baseMime, purpose);

    // Chunked server upload (resumable, retried) for large files; single request for small ones.
    // The backend validates the file and uploads it to Cloudinary with its own credentials.
    if (file.size <= CHUNK_SIZE_BYTES || purpose === 'avatar') {
      return uploadWithRetry(file, filename, purpose, user, onProgress, (fn) => {
        activeCancel = fn;
      });
    }

    return uploadChunkedExpress(
      file,
      filename,
      baseMime,
      user.uid,
      async () => {
        const u = auth.currentUser;
        if (!u) throw new MediaStorageError('Authentication session expired during upload.');
        return u.getIdToken();
      },
      onProgress,
      (fn) => {
        activeCancel = fn;
      },
      purpose === 'status' ? 'status' : 'chat'
    );
  })();

  return {
    promise,
    cancel: () => {
      activeCancel();
    },
  };
}

export async function downloadMediaWithProgress(
  mediaUrl: string,
  filename: string,
  onProgress?: (percent: number) => void
): Promise<void> {
  // For same-origin Express media URLs, let browser download manager stream directly (avoids mobile OOM on large files)
  if (mediaUrl.startsWith('/api/media/')) {
    onProgress?.(100);
    const sep = mediaUrl.includes('?') ? '&' : '?';
    const anchor = document.createElement('a');
    anchor.href = `${mediaUrl}${sep}download=1`;
    anchor.download = filename || 'waqas-chat-file';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return;
  }

  const headSize = await fetch(mediaUrl, { method: 'HEAD' })
    .then((r) => Number(r.headers.get('content-length') || 0))
    .catch(() => 0);

  if (headSize > 40 * 1024 * 1024) {
    onProgress?.(100);
    const anchor = document.createElement('a');
    anchor.href = mediaUrl;
    anchor.download = filename || 'waqas-chat-file';
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return;
  }

  const response = await fetch(mediaUrl);
  if (!response.ok) {
    throw new Error(`Download failed (${response.status})`);
  }
  const contentLength = Number(response.headers.get('content-length') || 0);
  const reader = response.body?.getReader();
  if (!reader) {
    const blob = await response.blob();
    triggerBlobDownload(blob, filename);
    return;
  }

  const chunks: Uint8Array[] = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.length;
      if (contentLength > 0 && onProgress) {
        onProgress(Math.round((received / contentLength) * 100));
      }
    }
  }
  const blob = new Blob(chunks as BlobPart[]);
  triggerBlobDownload(blob, filename);
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename || 'waqas-chat-file';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function deleteUploadedMediaFile(mediaUrl?: string, scope?: 'status'): Promise<void> {
  if (!mediaUrl) return;
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return;
    if (mediaUrl.startsWith('https://res.cloudinary.com/')) {
      // Server enforces that the caller owns the asset; others' media is left untouched.
      await fetch('/api/media/cloudinary/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ mediaUrl, ...(scope ? { scope } : {}) }),
      });
      return;
    }
    if (!mediaUrl.startsWith('/api/media/') || mediaUrl.startsWith('/api/media/avatars/')) return;
    await fetch(mediaUrl, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    // Ignore cleanup errors if already removed
  }
}

/** Duplicate a Cloudinary chat asset so a forwarded message is independent of the original. Falls back to the same URL. */
export async function copyMediaForForward(mediaUrl: string): Promise<string> {
  if (!mediaUrl.startsWith('https://res.cloudinary.com/')) return mediaUrl;
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return mediaUrl;
    const res = await fetch('/api/media/cloudinary/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ mediaUrl }),
    });
    if (!res.ok) return mediaUrl;
    const json = (await res.json()) as { mediaUrl?: string };
    return json.mediaUrl || mediaUrl;
  } catch {
    return mediaUrl;
  }
}
