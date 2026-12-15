import { getDownloadURL, ref, uploadBytesResumable } from 'firebase/storage';
import { auth, ensureFreshVerifiedToken, storage } from './firebase';

export const AVATAR_ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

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
  onProgress?: (percent: number) => void
): UploadTaskHandle {
  try {
    validateProfilePhotoFile(file);
  } catch (err) {
    return {
      promise: Promise.reject(err),
      cancel: () => {},
    };
  }

  const user = auth.currentUser;
  if (!user || user.uid !== expectedUid) {
    return {
      promise: Promise.reject(
        new MediaStorageError(
          'Media Storage permission denied: You can only upload profile photos for your own signed-in account.'
        )
      ),
      cancel: () => {},
    };
  }

  return uploadMediaFile(file, file.name, onProgress, 'avatar');
}

const STATUS_ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
]);
const STATUS_MAX_BYTES = 25 * 1024 * 1024; // 25 MB

export function uploadStatusMedia(
  file: File,
  expectedUid: string,
  onProgress?: (percent: number) => void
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
  if (file.size <= 0 || file.size > STATUS_MAX_BYTES) {
    return {
      promise: Promise.reject(
        new MediaStorageError('Status media file must be between 1 byte and 25 MB.')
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
                onProgress(Math.round((snap.bytesTransferred / snap.totalBytes) * 100));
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
        // Only fall back to signed Express media storage when Firebase Storage bucket/CORS is unavailable
        if (
          code === 'storage/unauthorized' ||
          code === 'storage/canceled' ||
          code === 'storage/quota-exceeded'
        ) {
          throw err;
        }
        console.warn('Firebase Storage status upload fell back to signed Express storage:', err);
      }
    }

    const fallbackHandle = uploadMediaFile(file, file.name, onProgress, 'chat');
    activeCancel = fallbackHandle.cancel;
    return fallbackHandle.promise;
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
  onProgress?: (percent: number) => void,
  purpose: 'chat' | 'avatar' = 'chat'
): UploadTaskHandle {
  const xhr = new XMLHttpRequest();

  const promise = new Promise<UploadedMediaResult>((resolve, reject) => {
    const start = async () => {
      try {
        const user = auth.currentUser;
        if (!user) {
          reject(new MediaStorageError('Media Storage error: You must be signed in to upload files.'));
          return;
        }
        await ensureFreshVerifiedToken(user);
        const token = await user.getIdToken();
        const formData = new FormData();
        formData.append('file', file, filename);

        const endpoint =
          purpose === 'avatar' ? '/api/media/upload?purpose=avatar' : '/api/media/upload';
        xhr.open('POST', endpoint, true);
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);

        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable && onProgress) {
            onProgress(Math.round((evt.loaded / evt.total) * 100));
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
      } catch (err) {
        if (err instanceof MediaStorageError) {
          reject(err);
        } else {
          reject(
            new MediaStorageError(
              err instanceof Error
                ? `Media Storage error: ${err.message}`
                : 'Media Storage error: Failed to start upload.'
            )
          );
        }
      }
    };

    start();
  });

  return {
    promise,
    cancel: () => xhr.abort(),
  };
}

export async function downloadMediaWithProgress(
  mediaUrl: string,
  filename: string,
  onProgress?: (percent: number) => void
): Promise<void> {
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

