import { getDownloadURL, ref, uploadBytesResumable } from 'firebase/storage';
import { auth, ensureFreshVerifiedToken, storage } from './firebase';
import {
  isVideoMediaFile,
  resolveStatusMediaMime,
  STATUS_ALLOWED_MIME_TYPES,
} from './statusVisibility';

export { isVideoMediaFile, resolveStatusMediaMime };

export const AVATAR_ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
]);
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

// Raised from 25 MB to 500 MB across chat media, documents, and statuses
export const MAX_MEDIA_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks matching server.ts

// Remember if Firebase Storage bucket is missing (404) so uploads skip stalled retries
let firebaseStorageUnavailable = false;

function isBucketUnavailableError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '').toLowerCase()
      : '';
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    code === 'storage/bucket-not-found' ||
    code === 'storage/project-not-found' ||
    code === 'storage/object-not-found' ||
    msg.includes('not found') ||
    msg.includes('404') ||
    msg.includes('bucket') ||
    msg.includes('cors')
  );
}

function inferMimeFromFilename(filename: string): string {
  const ext = filename.split('.').pop()?.trim().toLowerCase() || '';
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
    case 'heic':
      return 'image/heic';
    case 'heif':
      return 'image/heif';
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'mov':
      return 'video/quicktime';
    case 'webm':
      return 'video/webm';
    case 'mkv':
      return 'video/x-matroska';
    case '3gp':
      return 'video/3gpp';
    case 'mp3':
      return 'audio/mpeg';
    case 'm4a':
      return 'audio/mp4';
    case 'ogg':
      return 'audio/ogg';
    case 'wav':
      return 'audio/wav';
    case 'pdf':
      return 'application/pdf';
    default:
      return '';
  }
}

export interface ServerMediaLimits {
  imageBytes: number;
  videoBytes: number;
  rawBytes: number;
  cloudinaryConfigured?: boolean;
  mediaStorageProvider?: 'cloudinary' | 'local_disk_fallback' | 'unconfigured';
}

let cachedServerMediaLimits: ServerMediaLimits | null | undefined;
let cachedServerMediaLimitsAt = 0;
const SERVER_LIMITS_TTL_MS = 60_000;
let serverLimitsPromise: Promise<ServerMediaLimits | null> | null = null;

export function inferMediaMime(file: { name?: string; type?: string }): string {
  const normalized = resolveStatusMediaMime(file);
  if (normalized && normalized !== 'application/octet-stream') {
    return normalized;
  }
  return inferMimeFromFilename(file.name || '') || normalized;
}

export function withInferredMime(file: File): File {
  const mime = inferMediaMime(file);
  const current = (file.type || '').split(';')[0].trim().toLowerCase();
  if (!mime || current === mime) {
    return file;
  }
  try {
    return new File([file], file.name, {
      type: mime,
      lastModified: file.lastModified,
    });
  } catch {
    return file;
  }
}

export async function getServerMediaLimits(): Promise<ServerMediaLimits | null> {
  if (
    cachedServerMediaLimits !== undefined &&
    Date.now() - cachedServerMediaLimitsAt < SERVER_LIMITS_TTL_MS
  ) {
    return cachedServerMediaLimits;
  }
  if (serverLimitsPromise) {
    return serverLimitsPromise;
  }
  serverLimitsPromise = (async () => {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        maxMediaUploadBytes?: number;
        cloudinaryConfigured?: boolean;
        mediaStorageProvider?: 'cloudinary' | 'local_disk_fallback' | 'unconfigured';
        mediaLimits?: Partial<ServerMediaLimits>;
      };
      const fallback =
        typeof data.maxMediaUploadBytes === 'number' && data.maxMediaUploadBytes > 0
          ? data.maxMediaUploadBytes
          : MAX_MEDIA_UPLOAD_BYTES;
      const limits: ServerMediaLimits = {
        imageBytes:
          typeof data.mediaLimits?.imageBytes === 'number' && data.mediaLimits.imageBytes > 0
            ? data.mediaLimits.imageBytes
            : fallback,
        videoBytes:
          typeof data.mediaLimits?.videoBytes === 'number' && data.mediaLimits.videoBytes > 0
            ? data.mediaLimits.videoBytes
            : fallback,
        rawBytes:
          typeof data.mediaLimits?.rawBytes === 'number' && data.mediaLimits.rawBytes > 0
            ? data.mediaLimits.rawBytes
            : fallback,
        cloudinaryConfigured: Boolean(data.cloudinaryConfigured),
        mediaStorageProvider: data.mediaStorageProvider,
      };
      cachedServerMediaLimits = limits;
      cachedServerMediaLimitsAt = Date.now();
      return limits;
    } catch {
      return null;
    } finally {
      serverLimitsPromise = null;
    }
  })();
  return serverLimitsPromise;
}

function resolveAvatarMime(file: File): string {
  const raw = (file.type || '').split(';')[0].trim().toLowerCase();
  if (raw === 'image/jpg') return 'image/jpeg';
  if (raw && AVATAR_ALLOWED_MIME_TYPES.has(raw)) return raw;
  const inferred = inferMimeFromFilename(file.name || '');
  if (inferred && AVATAR_ALLOWED_MIME_TYPES.has(inferred)) return inferred;
  return raw || 'unknown';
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

export type MediaUploadPurpose = 'chat' | 'avatar' | 'status';

function uploadSingleXhr(
  file: Blob,
  filename: string,
  purpose: MediaUploadPurpose,
  token: string,
  onProgress?: ProgressCallback
): { promise: Promise<UploadedMediaResult>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<UploadedMediaResult>((resolve, reject) => {
    const formData = new FormData();
    formData.append('file', file, filename);
    const endpoint =
      purpose === 'chat'
        ? '/api/media/upload?purpose=chat'
        : `/api/media/upload?purpose=${encodeURIComponent(purpose)}`;
    xhr.open('POST', endpoint, true);
    xhr.timeout = 120_000;
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable && onProgress) {
        onProgress(Math.round((evt.loaded / evt.total) * 100), evt.loaded, evt.total);
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText || '{}') as Partial<UploadedMediaResult> & {
          error?: string;
        };
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed as UploadedMediaResult);
        } else {
          const detail = parsed.error || `Upload failed (${xhr.status})`;
          const err = new MediaStorageError(`Media Storage error: ${detail}`) as MediaStorageError & {
            httpStatus?: number;
          };
          err.httpStatus = xhr.status;
          reject(err);
        }
      } catch {
        const err = new MediaStorageError(
          `Media Storage error: Upload failed (${xhr.status})`
        ) as MediaStorageError & { httpStatus?: number };
        err.httpStatus = xhr.status;
        reject(err);
      }
    };

    xhr.onerror = () => {
      reject(
        new MediaStorageError(
          typeof navigator !== 'undefined' && !navigator.onLine
            ? 'Media Storage error: You appear to be offline. Please reconnect and try again.'
            : 'Media Storage error: Network error during file upload. Please check your connection and try again.'
        )
      );
    };

    xhr.ontimeout = () => {
      reject(
        new MediaStorageError(
          'Media Storage error: File upload timed out. Try a smaller file or check your internet speed.'
        )
      );
    };

    xhr.onabort = () => {
      reject(new MediaStorageError('Media Storage error: Upload canceled.'));
    };

    xhr.send(formData);
  });

  return { promise, abort: () => xhr.abort() };
}

async function uploadSingleXhrWithRetry(
  file: Blob,
  filename: string,
  purpose: MediaUploadPurpose,
  onProgress: ProgressCallback | undefined,
  registerAbort: (abortFn: () => void) => void
): Promise<UploadedMediaResult> {
  const user = auth.currentUser;
  if (!user) {
    throw new MediaStorageError('Media Storage error: You must be signed in to upload files.');
  }
  const token = await user.getIdToken();
  const first = uploadSingleXhr(file, filename, purpose, token, onProgress);
  registerAbort(first.abort);
  try {
    return await first.promise;
  } catch (err) {
    const status = (err as { httpStatus?: number })?.httpStatus;
    if (status === 401 && auth.currentUser) {
      const freshToken = await auth.currentUser.getIdToken(true);
      const retry = uploadSingleXhr(file, filename, purpose, freshToken, onProgress);
      registerAbort(retry.abort);
      return retry.promise;
    }
    throw err;
  }
}

async function uploadChunkedExpress(
  file: Blob,
  filename: string,
  mimeType: string,
  purpose: MediaUploadPurpose,
  uid: string,
  getToken: () => Promise<string>,
  onProgress: ProgressCallback | undefined,
  registerCancel: (fn: () => void) => void
): Promise<UploadedMediaResult> {
  const totalSize = file.size;
  const totalChunks = Math.max(1, Math.ceil(totalSize / CHUNK_SIZE_BYTES));
  const sessionKey = `waqas_chunk_sess:${uid}:${purpose}:${filename}:${totalSize}`;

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
    let initRes: Response;
    try {
      initRes = await fetch('/api/media/upload/init', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          filename,
          mimeType,
          purpose,
          totalSize,
          totalChunks,
        }),
      });
    } catch {
      throw new MediaStorageError(
        typeof navigator !== 'undefined' && !navigator.onLine
          ? 'Media Storage error: You appear to be offline. Reconnect and retry the upload.'
          : 'Media Storage error: Could not reach the upload server. Please try again.'
      );
    }
    if (initRes.status === 401 && auth.currentUser) {
      token = await auth.currentUser.getIdToken(true);
      initRes = await fetch('/api/media/upload/init', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          filename,
          mimeType,
          purpose,
          totalSize,
          totalChunks,
        }),
      });
    }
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
          xhr.timeout = 120_000;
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
          xhr.ontimeout = () => {
            activeXhr = null;
            reject(new MediaStorageError(`Chunk ${idx + 1}/${totalChunks} timed out.`));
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

  token = await getToken();
  let completeRes: Response;
  try {
    completeRes = await fetch(`/api/media/upload/complete/${encodeURIComponent(uploadId)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    throw new MediaStorageError(
      'Media Storage error: Network interruption while finalizing upload. Please retry to resume.'
    );
  }
  const completeJson = (await completeRes.json().catch(() => ({}))) as
    | (UploadedMediaResult & { error?: undefined })
    | { error?: string };
  if (!completeRes.ok || !('mediaUrl' in completeJson)) {
    throw new MediaStorageError(
      `Media Storage error: ${(completeJson as { error?: string }).error || `Assembly failed (${completeRes.status})`}`
    );
  }

  try {
    sessionStorage.removeItem(sessionKey);
  } catch {
    // ignore
  }
  onProgress?.(100, totalSize, totalSize);
  return completeJson;
}

export function validateProfilePhotoFile(file: File): void {
  const baseMime = resolveAvatarMime(file);
  if (!AVATAR_ALLOWED_MIME_TYPES.has(baseMime)) {
    throw new MediaStorageError(
      `Media Storage error: Invalid profile photo type (${baseMime || 'unknown'}). Please choose a JPEG, PNG, WebP, or GIF image.`
    );
  }
  if (file.size <= 0) {
    throw new MediaStorageError('Media Storage error: Selected image file is empty.');
  }
  if (file.size > AVATAR_MAX_BYTES) {
    throw new MediaStorageError(
      'Media Storage error: Profile photo exceeds the 5 MB maximum size limit.'
    );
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

  let canceled = false;
  let activeCancel: () => void = () => {};

  const promise = (async (): Promise<UploadedMediaResult> => {
    const user = auth.currentUser;
    if (!user || user.uid !== expectedUid) {
      throw new MediaStorageError(
        'Media Storage permission denied: You can only upload profile photos for your own signed-in account.'
      );
    }
    await ensureFreshVerifiedToken(user);
    const baseMime = resolveAvatarMime(file);
    const serverInfo = await getServerMediaLimits();

    // When backend Cloudinary is configured (Railway / production), upload directly to Cloudinary
    if (serverInfo?.cloudinaryConfigured || serverInfo?.mediaStorageProvider === 'unconfigured') {
      const typedFile = file.type === baseMime ? file : file.slice(0, file.size, baseMime);
      return uploadSingleXhrWithRetry(typedFile, file.name, 'avatar', onProgress, (abortFn) => {
        activeCancel = abortFn;
      });
    }

    // Primary persistent storage fallback: Firebase Storage (`profile_photos/{uid}/...`) when bucket exists
    if (storage && !firebaseStorageUnavailable) {
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'avatar.jpg';
      const storageRef = ref(storage, `profile_photos/${expectedUid}/${Date.now()}_${safeName}`);
      try {
        return await new Promise<UploadedMediaResult>((resolve, reject) => {
          const uploadTask = uploadBytesResumable(storageRef, file, {
            contentType: baseMime,
            cacheControl: 'public, max-age=31536000',
          });
          activeCancel = () => uploadTask.cancel();
          uploadTask.on(
            'state_changed',
            (snap) => {
              if (snap.totalBytes > 0 && onProgress) {
                onProgress(
                  Math.round((snap.bytesTransferred / snap.totalBytes) * 100),
                  snap.bytesTransferred,
                  snap.totalBytes
                );
              }
            },
            (err) => reject(err),
            async () => {
              try {
                const url = await getDownloadURL(uploadTask.snapshot.ref);
                resolve({
                  mediaUrl: url,
                  mediaName: file.name.slice(0, 255),
                  mediaSize: file.size,
                  mediaMime: baseMime,
                });
              } catch (err) {
                reject(err);
              }
            }
          );
        });
      } catch (err: unknown) {
        if (canceled) throw new MediaStorageError('Upload canceled.');
        const code = (err as { code?: string })?.code || '';
        if (
          code === 'storage/unauthorized' ||
          code === 'storage/canceled' ||
          code === 'storage/quota-exceeded'
        ) {
          throw err;
        }
        if (isBucketUnavailableError(err)) {
          firebaseStorageUnavailable = true;
        }
        console.warn('Firebase Storage profile photo upload fell back to Express avatar storage:', err);
      }
    }

    const typedFile = file.type === baseMime ? file : file.slice(0, file.size, baseMime);
    return uploadSingleXhrWithRetry(typedFile, file.name, 'avatar', onProgress, (abortFn) => {
      activeCancel = abortFn;
    });
  })();

  return {
    promise,
    cancel: () => {
      canceled = true;
      activeCancel();
    },
  };
}

export function uploadStatusMedia(
  file: File,
  expectedUid: string,
  onProgress?: ProgressCallback
): UploadTaskHandle {
  const baseMime = resolveStatusMediaMime(file);
  if (!STATUS_ALLOWED_MIME_TYPES.has(baseMime)) {
    return {
      promise: Promise.reject(
        new MediaStorageError(
          `Status media must be a photo or video (MP4, MOV, WebM, 3GP, MKV, JPEG, PNG, WebP, HEIC). Received ${baseMime || 'unknown'}.`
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

  let canceled = false;
  let activeCancel: () => void = () => {};

  const promise = (async (): Promise<UploadedMediaResult> => {
    const user = auth.currentUser;
    if (!user || user.uid !== expectedUid) {
      throw new MediaStorageError('You must be signed in to upload a status.');
    }
    await ensureFreshVerifiedToken(user);
    const serverInfo = await getServerMediaLimits();

    // When backend Cloudinary is configured (or explicitly required on Railway), upload directly with purpose=status
    // so the URL matches firestore.rules (waqas-chat/status/{uid}/...) and is stored permanently in Cloudinary.
    if (serverInfo?.cloudinaryConfigured || serverInfo?.mediaStorageProvider === 'unconfigured') {
      const typedBlob = file.type === baseMime ? file : file.slice(0, file.size, baseMime);
      const handle = uploadMediaFile(typedBlob, file.name, onProgress, 'status', true);
      activeCancel = handle.cancel;
      const uploaded = await handle.promise;
      return {
        ...uploaded,
        mediaMime: baseMime,
      };
    }

    if (storage && !firebaseStorageUnavailable) {
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'status';
      const storageRef = ref(storage, `status_media/${expectedUid}/${Date.now()}_${safeName}`);
      try {
        const result = await new Promise<UploadedMediaResult>((resolve, reject) => {
          const uploadTask = uploadBytesResumable(storageRef, file, {
            contentType: baseMime,
          });
          activeCancel = () => uploadTask.cancel();
          uploadTask.on(
            'state_changed',
            (snap) => {
              if (snap.totalBytes > 0 && onProgress) {
                onProgress(
                  Math.round((snap.bytesTransferred / snap.totalBytes) * 100),
                  snap.bytesTransferred,
                  snap.totalBytes
                );
              }
            },
            (err) => reject(err),
            async () => {
              try {
                const url = await getDownloadURL(uploadTask.snapshot.ref);
                resolve({
                  mediaUrl: url,
                  mediaName: file.name.slice(0, 255),
                  mediaSize: file.size,
                  mediaMime: baseMime,
                });
              } catch (err) {
                reject(err);
              }
            }
          );
        });
        return result;
      } catch (err: unknown) {
        if (canceled) throw new MediaStorageError('Upload canceled.');
        const code = (err as { code?: string })?.code || '';
        if (code === 'storage/canceled') {
          throw err;
        }
        if (isBucketUnavailableError(err)) {
          firebaseStorageUnavailable = true;
        }
        console.warn('Firebase Storage status upload fell back to signed Express storage:', err);
      }
    }

    const typedBlob = file.type === baseMime ? file : file.slice(0, file.size, baseMime);
    const fallbackHandle = uploadMediaFile(typedBlob, file.name, onProgress, 'status', true);
    activeCancel = fallbackHandle.cancel;
    const uploaded = await fallbackHandle.promise;
    return {
      ...uploaded,
      mediaMime: baseMime,
    };
  })();

  return {
    promise,
    cancel: () => {
      canceled = true;
      activeCancel();
    },
  };
}

export function uploadMediaFile(
  file: Blob,
  filename: string,
  onProgress?: ProgressCallback,
  purpose: MediaUploadPurpose = 'chat',
  skipFirebaseStorage = false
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

  let canceled = false;
  let activeCancel: () => void = () => {};

  const promise = (async (): Promise<UploadedMediaResult> => {
    const user = auth.currentUser;
    if (!user) {
      throw new MediaStorageError('Media Storage error: You must be signed in to upload files.');
    }
    await ensureFreshVerifiedToken(user);
    const rawMime = (file.type || '').split(';')[0].trim().toLowerCase();
    const baseMime =
      rawMime === 'image/jpg'
        ? 'image/jpeg'
        : rawMime || inferMimeFromFilename(filename) || 'application/octet-stream';

    if (purpose === 'avatar') {
      const typedFile = file.type === baseMime ? file : file.slice(0, file.size, baseMime);
      return uploadSingleXhrWithRetry(typedFile, filename, 'avatar', onProgress, (abortFn) => {
        activeCancel = abortFn;
      });
    }

    const serverInfo = await getServerMediaLimits();
    const useBackendStorage =
      skipFirebaseStorage ||
      Boolean(serverInfo?.cloudinaryConfigured) ||
      serverInfo?.mediaStorageProvider === 'unconfigured';

    // Primary for large/standard chat files when backend Cloudinary is not active
    if (storage && !useBackendStorage && !firebaseStorageUnavailable) {
      const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'attachment';
      const storageRef = ref(storage, `chat_media/${user.uid}/${Date.now()}_${safeName}`);
      try {
        return await new Promise<UploadedMediaResult>((resolve, reject) => {
          const uploadTask = uploadBytesResumable(storageRef, file, {
            contentType: baseMime,
          });
          activeCancel = () => uploadTask.cancel();
          uploadTask.on(
            'state_changed',
            (snap) => {
              if (snap.totalBytes > 0 && onProgress) {
                onProgress(
                  Math.round((snap.bytesTransferred / snap.totalBytes) * 100),
                  snap.bytesTransferred,
                  snap.totalBytes
                );
              }
            },
            (err) => reject(err),
            async () => {
              try {
                const url = await getDownloadURL(uploadTask.snapshot.ref);
                resolve({
                  mediaUrl: url,
                  mediaName: filename.slice(0, 255),
                  mediaSize: file.size,
                  mediaMime: baseMime,
                });
              } catch (err) {
                reject(err);
              }
            }
          );
        });
      } catch (err: unknown) {
        if (canceled) throw new MediaStorageError('Upload canceled.');
        const code = (err as { code?: string })?.code || '';
        if (
          code === 'storage/unauthorized' ||
          code === 'storage/canceled' ||
          code === 'storage/quota-exceeded'
        ) {
          throw err;
        }
        if (isBucketUnavailableError(err)) {
          firebaseStorageUnavailable = true;
        }
        console.warn('Firebase Storage chat upload fell back to Express chunked storage:', err);
      }
    }

    // Backend upload (Cloudinary on Railway/production, or local fallback in dev preview)
    if (file.size <= CHUNK_SIZE_BYTES) {
      const typedFile = file.type === baseMime ? file : file.slice(0, file.size, baseMime);
      return uploadSingleXhrWithRetry(typedFile, filename, purpose, onProgress, (abortFn) => {
        activeCancel = abortFn;
      });
    }

    return uploadChunkedExpress(
      file,
      filename,
      baseMime,
      purpose,
      user.uid,
      async () => {
        const u = auth.currentUser;
        if (!u) throw new MediaStorageError('Authentication session expired during upload.');
        return u.getIdToken();
      },
      onProgress,
      (fn) => {
        activeCancel = fn;
      }
    );
  })();

  return {
    promise,
    cancel: () => {
      canceled = true;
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

export async function deleteUploadedMediaFile(
  mediaUrl?: string,
  purpose?: MediaUploadPurpose
): Promise<void> {
  if (!mediaUrl) return;
  if (purpose === 'status' && mediaUrl.startsWith('https://res.cloudinary.com/')) {
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) return;
      await fetch('/api/media/status-asset', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ mediaUrl }),
      });
    } catch {
      // Ignore cleanup errors; hourly Cloudinary sweeper is the backstop
    }
    return;
  }
  if (!mediaUrl.startsWith('/api/media/') || mediaUrl.startsWith('/api/media/avatars/')) {
    return;
  }
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return;
    await fetch(mediaUrl, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
  } catch {
    // Ignore cleanup errors if already removed
  }
}
