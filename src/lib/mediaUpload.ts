import { getDownloadURL, ref, uploadBytesResumable } from 'firebase/storage';
import { auth, ensureFreshVerifiedToken, storage } from './firebase';

export const AVATAR_ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

// Raised from 25 MB to 500 MB across chat media, documents, and statuses
export const MAX_MEDIA_UPLOAD_BYTES = 500 * 1024 * 1024; // 500 MB
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB chunks matching server.ts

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

const STATUS_ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
]);

function uploadSingleXhr(
  file: Blob,
  filename: string,
  purpose: 'chat' | 'avatar',
  token: string,
  onProgress?: ProgressCallback
): { promise: Promise<UploadedMediaResult>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<UploadedMediaResult>((resolve, reject) => {
    const formData = new FormData();
    formData.append('file', file, filename);
    const endpoint =
      purpose === 'avatar' ? '/api/media/upload?purpose=avatar' : '/api/media/upload';
    xhr.open('POST', endpoint, true);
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

    xhr.onabort = () => {
      reject(new MediaStorageError('Media Storage error: Upload canceled.'));
    };

    xhr.send(formData);
  });

  return { promise, abort: () => xhr.abort() };
}

async function uploadChunkedExpress(
  file: Blob,
  filename: string,
  mimeType: string,
  uid: string,
  getToken: () => Promise<string>,
  onProgress: ProgressCallback | undefined,
  registerCancel: (fn: () => void) => void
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

  token = await getToken();
  const completeRes = await fetch(`/api/media/upload/complete/${encodeURIComponent(uploadId)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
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

export const STORAGE_NOT_ENABLED_MESSAGE =
  'Firebase Storage is not enabled for this project: the bucket gen-lang-client-0562055191.firebasestorage.app does not exist. ' +
  'The project owner must open Firebase Console > Storage > Get started (requires the Blaze plan), then deploy storage.rules.';

/** Convert a raw Firebase Storage failure into an explicit, actionable error (never a silent fallback). */
export function toStorageError(err: unknown): Error {
  const code = (err as { code?: string })?.code || '';
  if (
    code === 'storage/unknown' ||
    code === 'storage/retry-limit-exceeded' ||
    code === 'storage/bucket-not-found' ||
    code === 'storage/project-not-found' ||
    code === 'storage/no-default-bucket' ||
    code === 'storage/object-not-found'
  ) {
    const online = typeof navigator === 'undefined' || navigator.onLine;
    return new MediaStorageError(
      online
        ? STORAGE_NOT_ENABLED_MESSAGE
        : 'You are offline. Reconnect to the internet and try again.'
    );
  }
  return err instanceof Error ? err : new MediaStorageError(String(err));
}

/**
 * Resize + re-encode a picked/captured image to a JPEG (max 640px) so it uploads fast.
 * Works with File objects returned for Android content:// URIs (the browser/WebView resolves them).
 */
export async function compressProfileImage(file: File, maxSide = 640, quality = 0.85): Promise<File> {
  const mime = (file.type || '').split(';')[0].trim().toLowerCase();
  if (mime && !AVATAR_ALLOWED_MIME_TYPES.has(mime) && !mime.startsWith('image/')) {
    throw new MediaStorageError('Unsupported file. Please choose a JPEG, PNG, WebP or GIF image.');
  }
  let bitmap: ImageBitmap | HTMLImageElement;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
  } catch {
    throw new MediaStorageError(
      'This image format cannot be read (HEIC/HEIF is not supported). Choose a JPEG, PNG or WebP image.'
    );
  }
  const w = (bitmap as ImageBitmap).width;
  const h = (bitmap as ImageBitmap).height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new MediaStorageError('Could not process the image on this device.');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap as ImageBitmap, 0, 0, canvas.width, canvas.height);
  (bitmap as ImageBitmap).close?.();
  const blob: Blob | null = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
  if (!blob || blob.size === 0) throw new MediaStorageError('Could not compress the image.');
  return new File([blob], `avatar_${Date.now()}.jpg`, { type: 'image/jpeg' });
}

/** Only permanent https cloud URLs may be stored on a profile; never blob:/file:/content: paths. */
export function assertPermanentCloudUrl(url: string): void {
  if (!/^https:\/\/(firebasestorage\.googleapis\.com|[a-z0-9.-]+\.firebasestorage\.app|storage\.googleapis\.com)\//i.test(url)) {
    throw new MediaStorageError('Upload did not return a permanent cloud URL; profile was not changed.');
  }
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
    const baseMime = (file.type || 'image/jpeg').split(';')[0].trim().toLowerCase();

    // Primary persistent storage: Firebase Storage (`profile_photos/{uid}/...`)
    if (storage) {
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
                assertPermanentCloudUrl(url);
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
        if (code === 'storage/unauthorized' || code === 'storage/canceled' || code === 'storage/quota-exceeded') {
          throw err;
        }
        throw toStorageError(err);
      }
    }
    throw new MediaStorageError(STORAGE_NOT_ENABLED_MESSAGE);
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

  let canceled = false;
  let activeCancel: () => void = () => {};

  const promise = (async (): Promise<UploadedMediaResult> => {
    const user = auth.currentUser;
    if (!user || user.uid !== expectedUid) {
      throw new MediaStorageError('You must be signed in to upload a status.');
    }
    await ensureFreshVerifiedToken(user);

    if (storage) {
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
                assertPermanentCloudUrl(url);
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
        if (
          code === 'storage/unauthorized' ||
          code === 'storage/canceled' ||
          code === 'storage/quota-exceeded'
        ) {
          throw err;
        }
        throw toStorageError(err);
      }
    }
    throw new MediaStorageError(STORAGE_NOT_ENABLED_MESSAGE);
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
  purpose: 'chat' | 'avatar' = 'chat'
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
    const baseMime =
      (file.type || '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';

    if (purpose === 'avatar') {
      const token = await user.getIdToken();
      const xhrTask = uploadSingleXhr(file, filename, 'avatar', token, onProgress);
      activeCancel = xhrTask.abort;
      return xhrTask.promise;
    }

    // Primary for large/standard chat files: resumable Firebase Storage (`chat_media/{uid}/...`, 500 MB)
    if (storage) {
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
        console.warn('Firebase Storage chat upload fell back to Express chunked storage:', err);
      }
    }

    // Fallback: resumable 4 MB chunked Express upload (supports up to 500 MB & resume on retry)
    if (file.size <= CHUNK_SIZE_BYTES) {
      const token = await user.getIdToken();
      const xhrTask = uploadSingleXhr(file, filename, 'chat', token, onProgress);
      activeCancel = xhrTask.abort;
      return xhrTask.promise;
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

export async function deleteUploadedMediaFile(mediaUrl?: string): Promise<void> {
  if (!mediaUrl || !mediaUrl.startsWith('/api/media/') || mediaUrl.startsWith('/api/media/avatars/')) {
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
