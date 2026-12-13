import { auth, ensureFreshVerifiedToken } from './firebase';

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
