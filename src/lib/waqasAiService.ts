import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import {
  auth,
  db,
  ensureFreshVerifiedToken,
  handleFirestoreError,
  OperationType,
} from './firebase';
import {
  AiAttachmentDraft,
  AiConversation,
  AiMessage,
  AiPublicConfig,
  AiRequestMode,
  AiSelectedProvider,
  AiUsageReport,
  AiVideoJobDTO,
  AiVideoJobStatus,
} from '../types/ai';

export function buildAiConversationId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 14)
      : Math.random().toString(36).slice(2, 16);
  return `ai_${Date.now()}_${rand}`;
}

export function buildAiMessageId(prefix: 'u' | 'a' = 'a'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `msg_${prefix}_${Date.now()}_${rand}`;
}

export function deriveConversationTitle(text: string, fallback = 'New WAQAS AI Chat'): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > 52 ? `${clean.slice(0, 49).trim()}...` : clean;
}

// Single in-flight token refresh lock prevents duplicate concurrent refresh calls
let inFlightTokenPromise: Promise<string> | null = null;

function isLikelyJwt(token: string): boolean {
  const parts = token.split('.');
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

async function getValidFirebaseIdToken(forceRefresh = false): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Your session has expired or you are signed out. Please sign in again to use WAQAS AI.');
  }

  if (!forceRefresh && inFlightTokenPromise) {
    return inFlightTokenPromise;
  }

  const run = (async () => {
    await ensureFreshVerifiedToken(user);
    const token = (await user.getIdToken(forceRefresh)).trim();
    if (!token || token === 'undefined' || token === 'null' || !isLikelyJwt(token)) {
      throw new Error('Could not obtain a valid Firebase authentication token. Please sign in again.');
    }
    return token;
  })();

  if (!forceRefresh) {
    inFlightTokenPromise = run;
    try {
      return await run;
    } finally {
      inFlightTokenPromise = null;
    }
  }
  return await run;
}

async function getAuthHeaders(
  extra?: Record<string, string>,
  forceRefresh = false
): Promise<Record<string, string>> {
  const token = await getValidFirebaseIdToken(forceRefresh);
  return {
    Authorization: `Bearer ${token}`,
    ...(extra || {}),
  };
}

function formatNetworkError(err: unknown, context = 'request'): string {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return 'You appear to be offline. Check your internet connection and try again.';
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  const name = err instanceof Error ? err.name : '';
  if (name === 'AbortError' || name === 'TimeoutError' || msg.toLowerCase().includes('timed out')) {
    return `Server ${context} timed out. Please check your connection and try again.`;
  }
  if (/failed to fetch|networkerror|load failed/i.test(msg)) {
    return `Could not reach the WAQAS CHAT server during ${context}. Please verify your internet connection and try again.`;
  }
  return msg || `Network error during ${context}.`;
}

async function fetchWithOptionalTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number | null,
  context: string
): Promise<Response> {
  if (!timeoutMs || init.signal) {
    try {
      return await fetch(input, init);
    } catch (err) {
      throw new Error(formatNetworkError(err, context));
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err) {
    throw new Error(formatNetworkError(err, context));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Executes an authenticated request to the WAQAS AI backend.
 * Retries exactly once with a force-refreshed Firebase ID token if the backend returns HTTP 401.
 */
async function authorizedFetch(
  input: string,
  init: RequestInit = {},
  extraHeaders?: Record<string, string>,
  timeoutMs: number | null = 30_000
): Promise<Response> {
  const isUpload = typeof FormData !== 'undefined' && init.body instanceof FormData;
  const effectiveTimeout = input.includes('/chat/stream') ? null : isUpload ? 90_000 : timeoutMs;
  const context = isUpload ? 'file upload' : 'request';
  const baseHeaders = await getAuthHeaders(extraHeaders, false);
  const res = await fetchWithOptionalTimeout(
    input,
    {
      ...init,
      headers: {
        ...baseHeaders,
        ...(init.headers as Record<string, string> | undefined),
      },
      cache: 'no-store',
    },
    effectiveTimeout,
    context
  );

  if (res.status === 401 && auth.currentUser) {
    try {
      const freshHeaders = await getAuthHeaders(extraHeaders, true);
      return await fetchWithOptionalTimeout(
        input,
        {
          ...init,
          headers: {
            ...freshHeaders,
            ...(init.headers as Record<string, string> | undefined),
          },
          cache: 'no-store',
        },
        effectiveTimeout,
        context
      );
    } catch {
      return res;
    }
  }

  return res;
}

// =========================================================================
// Firestore Private Owner-Only Persistence (Cross-Device Synced)
// =========================================================================

export function subscribeAiConversations(
  uid: string,
  onData: (conversations: AiConversation[]) => void,
  onError?: (err: unknown) => void
): () => void {
  const path = `users/${uid}/aiConversations`;
  const q = query(collection(db, path), orderBy('lastMessageAtMs', 'desc'), limit(60));
  return onSnapshot(
    q,
    (snap) => {
      const items: AiConversation[] = snap.docs.map((d) => d.data() as AiConversation);
      onData(items);
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, path);
    }
  );
}

export function subscribeAiMessages(
  uid: string,
  convId: string,
  onData: (messages: AiMessage[]) => void,
  onError?: (err: unknown) => void
): () => void {
  const path = `users/${uid}/aiConversations/${convId}/messages`;
  const q = query(collection(db, path), orderBy('createdAtMs', 'asc'), limit(200));
  return onSnapshot(
    q,
    (snap) => {
      const items: AiMessage[] = snap.docs.map((d) => d.data() as AiMessage);
      onData(items);
    },
    (err) => {
      if (onError) onError(err);
      else handleFirestoreError(err, OperationType.LIST, path);
    }
  );
}

export async function createAiConversation(
  uid: string,
  title = 'New WAQAS AI Chat'
): Promise<AiConversation> {
  const convId = buildAiConversationId();
  const nowMs = Date.now();
  const path = `users/${uid}/aiConversations/${convId}`;
  const docData = {
    convId,
    uid,
    title: title.slice(0, 120),
    lastMessagePreview: '',
    lastMessageAt: serverTimestamp(),
    lastMessageAtMs: nowMs,
    messageCount: 0,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  try {
    await setDoc(doc(db, 'users', uid, 'aiConversations', convId), docData);
    return { ...docData, lastMessageAt: nowMs, createdAt: nowMs, updatedAt: nowMs };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
    throw err;
  }
}

export async function renameAiConversation(uid: string, convId: string, title: string): Promise<void> {
  const clean = title.trim().slice(0, 120);
  if (!clean) return;
  const path = `users/${uid}/aiConversations/${convId}`;
  try {
    await updateDoc(doc(db, 'users', uid, 'aiConversations', convId), {
      title: clean,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
    throw err;
  }
}

export async function touchAiConversationSummary(
  uid: string,
  convId: string,
  preview: string,
  messageCount: number,
  optionalTitle?: string
): Promise<void> {
  const path = `users/${uid}/aiConversations/${convId}`;
  const patch: Record<string, unknown> = {
    lastMessagePreview: preview.replace(/\s+/g, ' ').trim().slice(0, 280),
    lastMessageAt: serverTimestamp(),
    lastMessageAtMs: Date.now(),
    messageCount: Math.max(0, messageCount),
    updatedAt: serverTimestamp(),
  };
  if (optionalTitle) {
    patch.title = optionalTitle.slice(0, 120);
  }
  try {
    await updateDoc(doc(db, 'users', uid, 'aiConversations', convId), patch);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function saveAiMessage(
  uid: string,
  convId: string,
  msg: Omit<AiMessage, 'createdAt' | 'updatedAt'>
): Promise<void> {
  const path = `users/${uid}/aiConversations/${convId}/messages/${msg.id}`;
  const payload: Record<string, unknown> = {
    id: msg.id,
    role: msg.role,
    type: msg.type,
    text: (msg.text || '').slice(0, 32000),
    createdAt: serverTimestamp(),
    createdAtMs: msg.createdAtMs || Date.now(),
    updatedAt: serverTimestamp(),
  };
  if (msg.mediaFilename) payload.mediaFilename = msg.mediaFilename.slice(0, 160);
  if (msg.mediaUrl) payload.mediaUrl = msg.mediaUrl.slice(0, 1000);
  if (msg.mediaMime) payload.mediaMime = msg.mediaMime.slice(0, 120);
  if (msg.mediaName) payload.mediaName = msg.mediaName.slice(0, 255);
  if (typeof msg.mediaSize === 'number' && msg.mediaSize >= 0) payload.mediaSize = msg.mediaSize;
  if (msg.aspectRatio) payload.aspectRatio = msg.aspectRatio.slice(0, 16);
  if (msg.resolution) payload.resolution = msg.resolution.slice(0, 16);
  if (msg.duration) payload.duration = msg.duration.slice(0, 16);
  if (msg.style) payload.style = msg.style.slice(0, 40);
  if (msg.jobId) payload.jobId = msg.jobId.slice(0, 128);
  if (msg.jobStatus) payload.jobStatus = msg.jobStatus;
  if (msg.provider) payload.provider = msg.provider.slice(0, 80);
  if (msg.model) payload.model = msg.model.slice(0, 80);
  if (msg.error) payload.error = msg.error.slice(0, 1000);

  try {
    await setDoc(doc(db, 'users', uid, 'aiConversations', convId, 'messages', msg.id), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
    throw err;
  }
}

export async function updateAiMessage(
  uid: string,
  convId: string,
  messageId: string,
  patch: Partial<{
    text: string;
    mediaFilename: string;
    mediaUrl: string;
    mediaMime: string;
    mediaName: string;
    mediaSize: number;
    jobStatus: AiVideoJobStatus;
    model: string;
    error: string;
  }>
): Promise<void> {
  const path = `users/${uid}/aiConversations/${convId}/messages/${messageId}`;
  const clean: Record<string, unknown> = { updatedAt: serverTimestamp() };
  if (patch.text !== undefined) clean.text = patch.text.slice(0, 32000);
  if (patch.mediaFilename !== undefined) clean.mediaFilename = patch.mediaFilename.slice(0, 160);
  if (patch.mediaUrl !== undefined) clean.mediaUrl = patch.mediaUrl.slice(0, 1000);
  if (patch.mediaMime !== undefined) clean.mediaMime = patch.mediaMime.slice(0, 120);
  if (patch.mediaName !== undefined) clean.mediaName = patch.mediaName.slice(0, 255);
  if (typeof patch.mediaSize === 'number') clean.mediaSize = patch.mediaSize;
  if (patch.jobStatus !== undefined) clean.jobStatus = patch.jobStatus;
  if (patch.model !== undefined) clean.model = patch.model.slice(0, 80);
  if (patch.error !== undefined) clean.error = patch.error.slice(0, 1000);

  try {
    await updateDoc(doc(db, 'users', uid, 'aiConversations', convId, 'messages', messageId), clean);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function deleteAiConversation(uid: string, convId: string): Promise<void> {
  const path = `users/${uid}/aiConversations/${convId}`;
  try {
    const msgsSnap = await getDocs(
      query(collection(db, 'users', uid, 'aiConversations', convId, 'messages'), limit(200))
    );
    const mediaToDelete: string[] = [];
    const batch = writeBatch(db);
    for (const d of msgsSnap.docs) {
      const data = d.data() as AiMessage;
      if (data.mediaFilename) mediaToDelete.push(data.mediaFilename);
      batch.delete(d.ref);
    }
    batch.delete(doc(db, 'users', uid, 'aiConversations', convId));
    await batch.commit();

    // Best-effort cleanup of owner-bound private AI media on server
    for (const fn of mediaToDelete) {
      void deleteAiMediaFile(fn).catch(() => undefined);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
    throw err;
  }
}

export async function deleteAiMessageOnly(uid: string, convId: string, msg: AiMessage): Promise<void> {
  const path = `users/${uid}/aiConversations/${convId}/messages/${msg.id}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'aiConversations', convId, 'messages', msg.id));
    if (msg.mediaFilename) {
      void deleteAiMediaFile(msg.mediaFilename).catch(() => undefined);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
    throw err;
  }
}

// =========================================================================
// Authenticated Backend AI API Client
// =========================================================================

export async function fetchAiConfig(): Promise<AiPublicConfig> {
  const res = await authorizedFetch('/api/ai/config');
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new Error(err.error || err.message || 'Unable to load WAQAS AI configuration.');
  }
  return (await res.json()) as AiPublicConfig;
}

export async function fetchAiUsage(): Promise<AiUsageReport> {
  const res = await authorizedFetch('/api/ai/usage');
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new Error(err.error || err.message || 'Unable to load WAQAS AI usage.');
  }
  return (await res.json()) as AiUsageReport;
}

export async function fetchAiCredits(): Promise<import('../types/ai').AiCreditsReport> {
  const res = await authorizedFetch('/api/ai/credits');
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new Error(err.error || err.message || 'Unable to check AI credits.');
  }
  return (await res.json()) as import('../types/ai').AiCreditsReport;
}

export async function uploadAiAttachment(
  file: File,
  conversationId: string
): Promise<AiAttachmentDraft> {
  const form = new FormData();
  form.append('file', file);
  form.append('conversationId', conversationId);
  const res = await authorizedFetch('/api/ai/upload', {
    method: 'POST',
    body: form,
  });
  const rawText = await res.text().catch(() => '');
  let data: {
    ok?: boolean;
    filename?: string;
    kind?: 'image' | 'video' | 'audio' | 'document';
    mimeType?: string;
    originalName?: string;
    sizeBytes?: number;
    mediaUrl?: string;
    previewUrl?: string;
    error?: string;
  } = {};
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { error: `Upload failed (HTTP ${res.status}).` };
    }
  }
  if (!res.ok || !data.filename || !data.mediaUrl) {
    throw new Error(
      data.error ||
        (res.status === 413
          ? 'File exceeds the 20 MB WAQAS AI attachment limit.'
          : `Failed to upload file (HTTP ${res.status}).`)
    );
  }
  return {
    filename: data.filename,
    kind: data.kind || 'document',
    mediaUrl: data.mediaUrl,
    mediaMime: data.mimeType || file.type,
    mediaName: data.originalName || file.name,
    mediaSize: data.sizeBytes || file.size,
    previewUrl: data.previewUrl,
  };
}

export async function mintAiMediaToken(
  filename: string
): Promise<{ url: string; downloadUrl: string; expiresAtMs: number }> {
  const res = await authorizedFetch(
    '/api/ai/media/token',
    {
      method: 'POST',
      body: JSON.stringify({ filename }),
    },
    { 'Content-Type': 'application/json' }
  );
  const data = (await res.json().catch(() => ({}))) as {
    url?: string;
    downloadUrl?: string;
    expiresAtMs?: number;
    error?: string;
  };
  if (!res.ok || !data.url || !data.downloadUrl) {
    throw new Error(data.error || 'Could not authorize AI media access.');
  }
  return {
    url: data.url,
    downloadUrl: data.downloadUrl,
    expiresAtMs: data.expiresAtMs || Date.now() + 300_000,
  };
}

export async function deleteAiMediaFile(filename: string): Promise<void> {
  await authorizedFetch(`/api/ai/media/${encodeURIComponent(filename)}`, {
    method: 'DELETE',
  });
}

export interface StreamAiCallbacks {
  onStatus?: (payload: { phase: string; intent?: string; message: string }) => void;
  onDelta?: (delta: string) => void;
  onImage?: (payload: {
    filename: string;
    mediaUrl: string;
    previewUrl: string;
    mimeType: string;
    sizeBytes: number;
    aspectRatio: string;
    style?: string;
    caption?: string;
    model: string;
    provider: string;
    editedFrom?: string | null;
  }) => void;
  onVideoJob?: (payload: { job: AiVideoJobDTO; duplicate: boolean }) => void;
  onDone?: (payload: { intent?: string; model?: string; fullText?: string; aborted?: boolean; jobId?: string }) => void;
  onError?: (payload: { code: string; message: string }) => void;
}

export async function streamAiChat(
  params: {
    conversationId: string;
    messageId: string;
    prompt: string;
    mode: AiRequestMode;
    history: Array<{
      role: 'user' | 'assistant';
      type?: 'text' | 'image' | 'video' | 'document' | 'audio';
      text: string;
      mediaFilename?: string;
      mediaMime?: string;
    }>;
    attachments: Array<{ filename: string; mimeType: string; name: string }>;
    previousImageFilename?: string;
    aspectRatio?: string;
    style?: string;
    highQuality?: boolean;
    imageSize?: '1K' | '2K' | '4K';
    videoDuration?: string;
    videoResolution?: string;
    idempotencyKey?: string;
    selectedProvider?: AiSelectedProvider;
  },
  callbacks: StreamAiCallbacks,
  signal?: AbortSignal
): Promise<void> {
  const res = await authorizedFetch(
    '/api/ai/chat/stream',
    {
      method: 'POST',
      body: JSON.stringify(params),
      signal,
    },
    { 'Content-Type': 'application/json' }
  );

  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as {
      error?: string;
      message?: string;
      code?: string;
    };
    callbacks.onError?.({
      code: errJson.code || `http_${res.status}`,
      message: errJson.error || errJson.message || `Request failed (HTTP ${res.status}).`,
    });
    return;
  }

  if (!res.body) {
    callbacks.onError?.({ code: 'no_stream', message: 'Server did not return a response stream.' });
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const processBlock = (block: string) => {
    const lines = block.split('\n');
    let eventName = 'message';
    let dataRaw = '';
    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataRaw += line.slice(5).trim();
      }
    }
    if (!dataRaw) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataRaw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (eventName === 'status') {
      callbacks.onStatus?.(parsed as { phase: string; intent?: string; message: string });
    } else if (eventName === 'delta') {
      if (typeof parsed.text === 'string') callbacks.onDelta?.(parsed.text);
    } else if (eventName === 'image') {
      callbacks.onImage?.(
        parsed as {
          filename: string;
          mediaUrl: string;
          previewUrl: string;
          mimeType: string;
          sizeBytes: number;
          aspectRatio: string;
          style?: string;
          caption?: string;
          model: string;
          provider: string;
          editedFrom?: string | null;
        }
      );
    } else if (eventName === 'video_job') {
      callbacks.onVideoJob?.(parsed as { job: AiVideoJobDTO; duplicate: boolean });
    } else if (eventName === 'done') {
      callbacks.onDone?.(
        parsed as { intent?: string; model?: string; fullText?: string; aborted?: boolean; jobId?: string }
      );
    } else if (eventName === 'error') {
      callbacks.onError?.({
        code: String(parsed.code || 'provider_error'),
        message: String(parsed.message || 'AI provider returned an error.'),
      });
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let splitIdx = buffer.indexOf('\n\n');
    while (splitIdx !== -1) {
      const chunk = buffer.slice(0, splitIdx).trim();
      buffer = buffer.slice(splitIdx + 2);
      if (chunk) processBlock(chunk);
      splitIdx = buffer.indexOf('\n\n');
    }
  }
  if (buffer.trim()) {
    processBlock(buffer.trim());
  }
}

export async function generateAiImageApi(params: {
  conversationId: string;
  prompt: string;
  referenceFilename?: string;
  aspectRatio?: string;
  style?: string;
  highQuality?: boolean;
  imageSize?: '1K' | '2K' | '4K';
  selectedProvider?: AiSelectedProvider;
}): Promise<{
  filename: string;
  mediaUrl: string;
  previewUrl: string;
  mimeType: string;
  sizeBytes: number;
  aspectRatio: string;
  caption?: string;
  model: string;
  provider: string;
}> {
  const res = await authorizedFetch(
    '/api/ai/image',
    {
      method: 'POST',
      body: JSON.stringify(params),
    },
    { 'Content-Type': 'application/json' }
  );
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.error || `Image generation failed (HTTP ${res.status}).`));
  }
  return data as {
    filename: string;
    mediaUrl: string;
    previewUrl: string;
    mimeType: string;
    sizeBytes: number;
    aspectRatio: string;
    caption?: string;
    model: string;
    provider: string;
  };
}

export async function submitAiVideoJobApi(params: {
  conversationId: string;
  messageId: string;
  prompt: string;
  referenceFilename?: string;
  aspectRatio?: string;
  duration?: string;
  resolution?: string;
  idempotencyKey?: string;
  selectedProvider?: AiSelectedProvider;
}): Promise<{ job: AiVideoJobDTO; duplicate: boolean }> {
  const res = await authorizedFetch(
    '/api/ai/video',
    {
      method: 'POST',
      body: JSON.stringify(params),
    },
    { 'Content-Type': 'application/json' }
  );
  const data = (await res.json().catch(() => ({}))) as {
    job?: AiVideoJobDTO;
    duplicate?: boolean;
    error?: string;
  };
  if (!res.ok || !data.job) {
    throw new Error(data.error || `Video generation failed (HTTP ${res.status}).`);
  }
  return { job: data.job, duplicate: Boolean(data.duplicate) };
}

export async function pollAiVideoJobApi(
  jobId: string
): Promise<{ job: AiVideoJobDTO; previewUrl?: string }> {
  const res = await authorizedFetch(`/api/ai/video/jobs/${encodeURIComponent(jobId)}`);
  const data = (await res.json().catch(() => ({}))) as {
    job?: AiVideoJobDTO;
    previewUrl?: string;
    error?: string;
  };
  if (!res.ok || !data.job) {
    throw new Error(data.error || 'Could not fetch video job status.');
  }
  return { job: data.job, previewUrl: data.previewUrl };
}

export async function listAiVideoJobsApi(): Promise<AiVideoJobDTO[]> {
  const res = await authorizedFetch('/api/ai/video/jobs');
  if (!res.ok) return [];
  const data = (await res.json().catch(() => ({}))) as { jobs?: AiVideoJobDTO[] };
  return Array.isArray(data.jobs) ? data.jobs : [];
}

export async function cancelAiVideoJobApi(jobId: string): Promise<AiVideoJobDTO> {
  const res = await authorizedFetch(`/api/ai/video/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  });
  const data = (await res.json().catch(() => ({}))) as { job?: AiVideoJobDTO; error?: string };
  if (!res.ok || !data.job) {
    throw new Error(data.error || 'Could not cancel video job.');
  }
  return data.job;
}

export async function transcribeAiAudioApi(blob: Blob, filename = 'voice.webm'): Promise<string> {
  const form = new FormData();
  form.append('audio', blob, filename);
  const res = await authorizedFetch('/api/ai/transcribe', {
    method: 'POST',
    body: form,
  });
  const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Speech transcription failed.');
  }
  return (data.text || '').trim();
}

export async function synthesizeAiSpeechApi(text: string, language: 'en' | 'ur'): Promise<Blob> {
  const res = await authorizedFetch(
    '/api/ai/tts',
    {
      method: 'POST',
      body: JSON.stringify({ text, language }),
    },
    { 'Content-Type': 'application/json' }
  );
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || 'Text-to-speech failed.');
  }
  return await res.blob();
}
