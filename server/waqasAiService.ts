import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import { AiMediaRecord, sanitizeAiMimeType, WaqasAiMediaStore } from './waqasAiMediaStore';
import {
  DEFAULT_MAGIC_HOUR_IMAGE_MODEL,
  DEFAULT_MAGIC_HOUR_IMAGE_RESOLUTION,
  DEFAULT_MAGIC_HOUR_VIDEO_MODEL,
  DEFAULT_MAGIC_HOUR_VIDEO_RESOLUTION,
  estimateMagicHourImageCredits,
  estimateMagicHourVideoCredits,
  isMagicHourConfigured,
  mapAspectRatioForMagicHour,
  mapDurationToSeconds,
  MagicHourApiError,
  MagicHourService,
} from './magicHourService';
import type { AiCreditsReport, AiSelectedProvider } from '../src/types/ai';

export type AiRequestMode = 'auto' | 'chat' | 'image' | 'video';
export type AiIntent = 'chat' | 'image_generate' | 'image_edit' | 'video_generate';
export type AiVideoJobStatus = 'queued' | 'submitting' | 'processing' | 'completed' | 'failed' | 'cancelled';

type TextProvider = 'groq' | 'openrouter' | 'gemini';
type MediaProvider = 'magic-hour' | 'gemini';

/** Error whose status, code and message are already safe to show to the user. */
export class AiProviderError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'AiProviderError';
  }
}

/** The preferred provider if it is configured; `auto` takes the first configured one. */
function pickProvider<T extends string>(preference: string | undefined, available: Array<[T, boolean]>): T | 'unconfigured' {
  const wanted = (preference || 'auto').trim().toLowerCase();
  const match = available.find(([name, ok]) => ok && (wanted === 'auto' || wanted === name));
  return match ? match[0] : 'unconfigured';
}

export interface AiProviderConfig {
  textModel: string;
  imageModel: string;
  highQualityImageModel: string;
  videoModel: string;
  transcribeModel: string;
  ttsModel: string;
  dailyTextLimit: number;
  dailyImageLimit: number;
  dailyVideoLimit: number;
  geminiConfigured: boolean;
  groqConfigured: boolean;
  openRouterConfigured: boolean;
  magicHourConfigured: boolean;
  activeTextProvider: TextProvider | 'unconfigured';
  activeImageProvider: MediaProvider | 'unconfigured';
  activeVideoProvider: MediaProvider | 'unconfigured';
  groqModel: string;
  openRouterModel: string;
  ownerEmails: string[];
  ownerUids: string[];
}

export interface AiVideoJob {
  jobId: string;
  ownerUid: string;
  conversationId: string;
  messageId: string;
  idempotencyKey: string;
  prompt: string;
  referenceFilename?: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
  duration: string;
  resolution: '360p' | '480p' | '720p' | '1080p';
  status: AiVideoJobStatus;
  provider: string;
  model: string;
  providerInteractionId?: string;
  mediaFilename?: string;
  mediaUrl?: string;
  mediaMime?: string;
  mediaSize?: number;
  error?: string;
  errorCode?: string;
  createdAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
}

export interface AiUserDailyUsage {
  dateKey: string;
  textCount: number;
  imageCount: number;
  videoCount: number;
  failedCount: number;
  lastRequestAtMs: number;
}

export interface AiHistoryTurn {
  role: 'user' | 'assistant';
  type?: 'text' | 'image' | 'video' | 'document' | 'audio';
  text: string;
  mediaFilename?: string;
  mediaMime?: string;
}

interface UsageStoreFile {
  byUserDay: Record<string, AiUserDailyUsage>;
  totalRequests: number;
  totalFailed: number;
  totalImages: number;
  totalVideos: number;
  totalText: number;
}

const MAX_ACTIVE_VIDEO_JOBS_PER_USER = 2;

export function getTodayUtcKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function positiveEnvInt(name: string, fallback: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw < 1) return fallback;
  return Math.min(Math.floor(raw), max);
}

export const DEFAULT_GEMINI_TEXT_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_GEMINI_IMAGE_MODEL = 'gemini-3.1-flash-lite-image';
export const DEFAULT_GEMINI_VIDEO_MODEL = 'gemini-omni-1.2-flash';
export const DEFAULT_GEMINI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-3.8-flash-lite-tts';

const DEPRECATED_GEMINI_TEXT_MODELS = new Set([
  'gemini-pro',
  'gemini-1.5-pro',
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
  'gemini-2.0-pro',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-2.0-flash-thinking',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
]);

/** Strips optional `models/` prefix and upgrades retired text models to the verified live default. */
export function resolveGeminiTextModel(rawModel?: string): string {
  const cleaned = (rawModel || '').trim().replace(/^models\//i, '');
  if (!cleaned) return DEFAULT_GEMINI_TEXT_MODEL;
  if (DEPRECATED_GEMINI_TEXT_MODELS.has(cleaned.toLowerCase())) {
    return DEFAULT_GEMINI_TEXT_MODEL;
  }
  return cleaned;
}

export function loadAiProviderConfig(): AiProviderConfig {
  const ownerEmails = (process.env.WAQAS_AI_OWNER_EMAILS || process.env.WHATSAPP_OWNER_EMAIL || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const ownerUids = (process.env.WAQAS_AI_OWNER_UIDS || process.env.WHATSAPP_OWNER_UID || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const geminiConfigured = Boolean((process.env.GEMINI_API_KEY || '').trim());
  const groqConfigured = Boolean((process.env.GROQ_API_KEY || '').trim());
  const openRouterConfigured = Boolean((process.env.OPENROUTER_API_KEY || '').trim());
  const magicHourConfigured = isMagicHourConfigured();
  const media: Array<[MediaProvider, boolean]> = [
    ['magic-hour', magicHourConfigured],
    ['gemini', geminiConfigured],
  ];

  const stripModelsPrefix = (v: string | undefined, fallback: string) => {
    const cleaned = (v || '').trim().replace(/^models\//i, '');
    return cleaned || fallback;
  };
  const rawImageModel = stripModelsPrefix(process.env.AI_IMAGE_MODEL, DEFAULT_GEMINI_IMAGE_MODEL);
  const rawHqImageModel = stripModelsPrefix(process.env.AI_HQ_IMAGE_MODEL, DEFAULT_GEMINI_IMAGE_MODEL);
  const rawVideoModel = stripModelsPrefix(process.env.AI_VIDEO_MODEL, DEFAULT_GEMINI_VIDEO_MODEL);
  const rawTranscribeModel = stripModelsPrefix(process.env.AI_TRANSCRIBE_MODEL, DEFAULT_GEMINI_TRANSCRIBE_MODEL);
  const rawTtsModel = stripModelsPrefix(process.env.AI_TTS_MODEL, DEFAULT_GEMINI_TTS_MODEL);

  return {
    groqConfigured,
    openRouterConfigured,
    magicHourConfigured,
    activeTextProvider: pickProvider<TextProvider>(process.env.AI_PROVIDER, [
      ['groq', groqConfigured],
      ['openrouter', openRouterConfigured],
      ['gemini', geminiConfigured],
    ]),
    activeImageProvider: pickProvider(process.env.AI_MEDIA_PROVIDER, media),
    activeVideoProvider: pickProvider(process.env.AI_MEDIA_PROVIDER, media),
    groqModel: (process.env.GROQ_TEXT_MODEL || 'openai/gpt-oss-120b').trim(),
    openRouterModel: (process.env.OPENROUTER_TEXT_MODEL || 'meta-llama/llama-3.3-70b-instruct:free').trim(),
    textModel: resolveGeminiTextModel(process.env.AI_TEXT_MODEL),
    imageModel: rawImageModel === 'gemini-2.5-flash-image' ? DEFAULT_GEMINI_IMAGE_MODEL : rawImageModel,
    highQualityImageModel:
      rawHqImageModel === 'gemini-2.5-flash-image' ? DEFAULT_GEMINI_IMAGE_MODEL : rawHqImageModel,
    videoModel: rawVideoModel === 'veo-3.1-fast-generate-preview' ? DEFAULT_GEMINI_VIDEO_MODEL : rawVideoModel,
    transcribeModel:
      DEPRECATED_GEMINI_TEXT_MODELS.has(rawTranscribeModel.toLowerCase())
        ? DEFAULT_GEMINI_TRANSCRIBE_MODEL
        : rawTranscribeModel,
    ttsModel:
      rawTtsModel === 'gemini-2.5-flash-preview-tts' ? DEFAULT_GEMINI_TTS_MODEL : rawTtsModel,
    dailyTextLimit: positiveEnvInt('AI_DAILY_TEXT_LIMIT', 150, 5000),
    dailyImageLimit: positiveEnvInt('AI_DAILY_IMAGE_LIMIT', 25, 500),
    dailyVideoLimit: positiveEnvInt('AI_DAILY_VIDEO_LIMIT', 6, 100),
    geminiConfigured,
    ownerEmails,
    ownerUids,
  };
}

export interface FriendlyAiError {
  status: number;
  code: string;
  message: string;
}

export function mapUpstreamAiError(err: unknown, context: 'text' | 'image' | 'video' | 'audio'): FriendlyAiError {
  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null && 'message' in err && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : String(err || 'Unknown AI provider error');
  const lower = rawMsg.toLowerCase();
  const rawStatus = Number(
    (err as { status?: number; statusCode?: number })?.status ??
      (err as { statusCode?: number })?.statusCode ??
      0
  );

  if (err instanceof AiProviderError || err instanceof MagicHourApiError) {
    return { status: err.status, code: err.code, message: err.message };
  }

  if (lower.includes('aborted') || lower.includes('cancelled') || lower.includes('canceled')) {
    return {
      status: 499,
      code: 'cancelled',
      message: 'Generation was cancelled.',
    };
  }
  if (rawStatus === 401 || lower.includes('api_key_invalid') || lower.includes('invalid api key') || lower.includes('api key not valid')) {
    return {
      status: 503,
      code: 'api_key_invalid',
      message: 'The configured server AI API key is invalid or missing. Check GEMINI_API_KEY in Settings > Secrets or Railway Variables.',
    };
  }
  if (rawStatus === 403 || lower.includes('permission_denied') || lower.includes('billing')) {
    const billingRequired = lower.includes('free tier') || lower.includes('billing');
    return {
      status: 403,
      code: 'billing_or_permission',
      message:
        context === 'video'
          ? 'Video generation (Veo) has no free tier and requires a billing-enabled Gemini API key with access enabled. Check Settings > Secrets or your Google AI billing plan.'
          : context === 'image'
            ? 'Image generation requires a billing-enabled Gemini API key with image model access. Check Settings > Secrets or your Google AI billing plan.'
            : billingRequired
              ? 'Firebase sign-in succeeded, but the server Gemini API project does not have the free tier available. Add GROQ_API_KEY in Settings > Secrets (or Railway Variables) for free text chat without paid Google billing.'
              : 'Access to the AI provider was denied. Please verify your server GEMINI_API_KEY permissions and billing status.',
    };
  }
  if (rawStatus === 429 || lower.includes('resource_exhausted') || lower.includes('quota') || lower.includes('rate limit')) {
    return {
      status: 429,
      code: 'quota_exceeded',
      message:
        context === 'video'
          ? 'The AI video provider quota or rate limit was reached. Paid billing credits are required for higher video generation quotas. Please try again shortly.'
          : 'AI provider rate limit or quota reached. Please wait a moment or check your billing credits.',
    };
  }
  if (rawStatus === 404 || lower.includes('not_found') || lower.includes('not found')) {
    return {
      status: 404,
      code: 'model_unavailable',
      message: `The configured ${context} AI model is not currently available on this API tier or region (${rawMsg.slice(0, 180)}).`,
    };
  }
  if (lower.includes('safety') || lower.includes('blocked') || lower.includes('prohibited_content') || lower.includes('content policy')) {
    return {
      status: 400,
      code: 'safety_blocked',
      message: 'This request was blocked by the AI provider safety policy. Please rephrase your prompt and try again.',
    };
  }
  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('etimedout') || rawStatus === 504) {
    return {
      status: 504,
      code: 'timeout',
      message:
        context === 'video'
          ? 'The video generation provider timed out before completing. Please retry or choose a shorter duration.'
          : 'The AI provider timed out. Please try again.',
    };
  }
  return {
    status: rawStatus >= 400 && rawStatus < 600 ? rawStatus : 502,
    code: 'provider_error',
    message: rawMsg.slice(0, 320),
  };
}

/** Fast deterministic keyword heuristic paired with optional Gemini structured router. */
export function heuristicIntentFallback(params: {
  text: string;
  explicitMode: AiRequestMode;
  hasUploadedImage: boolean;
  hasPreviousImage: boolean;
}): AiIntent {
  if (params.explicitMode === 'chat') return 'chat';
  if (params.explicitMode === 'video') return 'video_generate';
  if (params.explicitMode === 'image') {
    if (params.hasUploadedImage || params.hasPreviousImage) {
      const editSignals =
        /\b(edit|change|bright|brighter|dark|darker|remove|add|replace|color|colour|background|dress|clothes|retouch|enhance|sharpen|blur|crop|zoom|style|fix|roshan|saaf|badlo|hatao|lagao|banao is|make it|turn it|is photo ko|is tasveer ko|اس تصویر|روشن|بدلو|تبدیل|صاف)\b/i;
      if (params.hasUploadedImage && editSignals.test(params.text)) return 'image_edit';
      if (params.hasPreviousImage && /^(make it|make this|change|edit|bright|dark|add|remove|replace|turn it|zoom|more|less|is ko|isko|اسے|اور)\b/i.test(params.text.trim())) {
        return 'image_edit';
      }
    }
    return 'image_generate';
  }

  const lower = (params.text || '').toLowerCase().trim();
  const isQuestionAboutImage =
    params.hasUploadedImage &&
    /\b(what is|what's|describe|explain|read|transcribe|translate|analyze|analyse|identify|who is|count|kya hai|batao|parho|سمجھاؤ|کیا ہے|بتاؤ|پڑھو)\b/i.test(lower);
  if (isQuestionAboutImage && !/\b(video|animate|edit|change|remove|add|brighter|darker)\b/i.test(lower)) {
    return 'chat';
  }

  const videoRe =
    /\b(generate|create|make|render|produce|animate|turn into|convert to)\b.{0,40}\b(video|clip|movie|animation|reel|short|cinematic|motion)\b|\b(video|clip|animation|reel)\b.{0,25}\b(banao|banaye|bana do|tayyar|create|generate|make)\b|(?:ویڈیو|کلپ|اینیمیشن)\s*(?:بناؤ|بنائیں|بنا دو|تیار کریں)/i;
  if (videoRe.test(lower)) {
    return 'video_generate';
  }

  const editImageRe =
    /\b(make it|make this|edit|retouch|brighten|darken|enhance|sharpen|relight|change the background|remove the|replace the|add a|turn this photo|in this photo|is photo ko|is tasveer ko|is image ko)\b|اس تصویر کو|اس فوٹو کو|روشن کرو|تبدیل کرو|پس منظر/i;
  if ((params.hasUploadedImage || params.hasPreviousImage) && editImageRe.test(lower)) {
    return 'image_edit';
  }

  const imageRe =
    /\b(generate|create|draw|paint|design|render|make|illustrate|produce|sketch)\b.{0,40}\b(image|picture|photo|photograph|portrait|logo|poster|illustration|artwork|wallpaper|icon|painting|scene|banner|thumbnail|art)\b|\b(tasveer|photo|picture|image|portrait|logo|poster)\b.{0,25}\b(banao|banaye|bana do|bna do|dikhaye)\b|(?:تصویر|فوٹو|پوسٹر|لوگو|خاکہ)\s*(?:بناؤ|بنائیں|بنا دو|تیار کریں)/i;
  if (imageRe.test(lower)) {
    return 'image_generate';
  }

  return 'chat';
}

const SYSTEM_INSTRUCTION = `You are WAQAS AI, the intelligent personal AI assistant built directly inside WAQAS CHAT ("Connect Without Limits").

Core behavior:
- Communicate naturally, clearly, accurately, and thoughtfully like a top-tier assistant.
- Understand and respond fluently in Urdu (اردو script when the user writes in Urdu or asks for Urdu), Roman Urdu (when the user writes in Roman Urdu), and English.
- Help across general knowledge, education, mathematics, science, business, emails, letters, documents, prompt writing, programming, debugging, translation, and multimodal analysis.
- Adapt answer length to the user's request (concise when asked to be brief, structured and detailed when needed).
- Use clean Markdown formatting (headings, bullet lists, numbered steps, fenced code blocks with language tags).
- When uncertain or when information may be outdated or unverifiable, state uncertainty honestly instead of inventing facts.
- Never claim you executed code, accessed private user files you weren't given, or generated media unless the backend tool actually did.
- If the user asks about a photo they uploaded, analyze its actual contents carefully and honestly.
- For identity-sensitive image editing requests, remind users briefly only when helpful that face/identity preservation depends on the provider model.`;

export function normalizeVideoAspectRatio(raw?: string): '16:9' | '9:16' | '1:1' {
  if (raw === '9:16') return '9:16';
  if (raw === '1:1') return '1:1';
  return '16:9';
}

export function normalizeImageAspectRatio(
  raw?: string
): '1:1' | '2:3' | '3:2' | '3:4' | '4:3' | '4:5' | '5:4' | '9:16' | '16:9' | '21:9' {
  const allowed = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']);
  if (raw && allowed.has(raw)) {
    return raw as '1:1' | '2:3' | '3:2' | '3:4' | '4:3' | '4:5' | '5:4' | '9:16' | '16:9' | '21:9';
  }
  return '1:1';
}

export function normalizeVideoDuration(raw?: string): string {
  const match = String(raw || '6s').match(/^(\d{1,2})s?$/i);
  if (!match) return '6s';
  const sec = Math.max(3, Math.min(15, Number(match[1])));
  return `${sec}s`;
}

export function normalizeVideoResolution(raw?: string): '360p' | '720p' | '1080p' {
  if (raw === '360p' || raw === '1080p') return raw;
  return '720p';
}

export function buildStyledImagePrompt(prompt: string, style?: string, isEdit = false): string {
  const clean = prompt.trim();
  const styleHint = (style || '').trim();
  const identityHint = isEdit
    ? ' Preserve the subject facial identity, skin tone, expression, age, hair, clothing details not requested to change, and natural body proportions as closely as possible.'
    : '';
  if (!styleHint || styleHint === 'auto') {
    return `${clean}${identityHint}`;
  }
  const styleMap: Record<string, string> = {
    photorealistic: 'photorealistic, ultra-detailed natural photography, sharp lens focus, realistic lighting',
    cinematic: 'cinematic film still, dramatic atmospheric lighting, anamorphic depth of field, color graded',
    portrait: 'professional studio portrait photography, flattering soft lighting, natural skin texture, shallow depth of field',
    product: 'commercial product photography, clean studio backdrop, crisp specular lighting, editorial composition',
    landscape: 'breathtaking wide-angle nature landscape photography, rich natural dynamic range, golden hour light',
    design: 'clean modern professional graphic design, crisp geometry, balanced typography-free visual hierarchy',
    anime: 'high-craft stylized anime illustration, expressive lighting, clean linework, rich color palette',
    '3d': 'high-end 3D render, realistic physically-based materials, soft global illumination',
  };
  const suffix = styleMap[styleHint] || styleHint;
  return `${clean}. Style: ${suffix}.${identityHint}`;
}

export class WaqasAiService {
  private readonly ai: GoogleGenAI | null;
  private readonly mediaBetaAi: GoogleGenAI | null;
  private readonly audioAi: GoogleGenAI | null;
  private readonly mediaStore: WaqasAiMediaStore;
  private readonly magicHour = new MagicHourService();
  private readonly jobsFile: string;
  private readonly usageFile: string;
  private readonly jobs = new Map<string, AiVideoJob>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly idempotencyIndex = new Map<string, string>();
  private usageState: UsageStoreFile = {
    byUserDay: {},
    totalRequests: 0,
    totalFailed: 0,
    totalImages: 0,
    totalVideos: 0,
    totalText: 0,
  };

  constructor(rootDir: string, mediaStore: WaqasAiMediaStore) {
    this.mediaStore = mediaStore;
    const uploadsDir = path.resolve(rootDir, 'uploads');
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
    this.jobsFile = path.resolve(uploadsDir, '.waqas-ai-jobs.json');
    this.usageFile = path.resolve(uploadsDir, '.waqas-ai-usage.json');

    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (apiKey) {
      this.ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      this.mediaBetaAi = new GoogleGenAI({
        apiKey,
        apiVersion: 'v1beta',
        httpOptions: { timeout: 300_000, headers: { 'User-Agent': 'aistudio-build' } },
      });
      this.audioAi = new GoogleGenAI({
        apiKey,
        apiVersion: 'v1beta',
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
    } else {
      this.ai = null;
      this.mediaBetaAi = null;
      this.audioAi = null;
    }

    this.loadJobs();
    this.loadUsage();
  }

  public getConfig(): AiProviderConfig {
    return loadAiProviderConfig();
  }

  public isOwner(uid: string, email?: string): boolean {
    const cfg = this.getConfig();
    if (cfg.ownerUids.includes(uid)) return true;
    if (email && cfg.ownerEmails.includes(email.trim().toLowerCase())) return true;
    return false;
  }

  private loadJobs(): void {
    try {
      if (!fs.existsSync(this.jobsFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.jobsFile, 'utf-8')) as AiVideoJob[];
      if (!Array.isArray(raw)) return;
      for (const job of raw) {
        if (!job?.jobId || !job?.ownerUid) continue;
        // Jobs interrupted by server restart cannot magically complete; mark them failed honestly.
        if (job.status === 'queued' || job.status === 'submitting' || job.status === 'processing') {
          job.status = 'failed';
          job.error = 'Server restarted while this video job was in progress. Please retry.';
          job.errorCode = 'server_restarted';
          job.updatedAtMs = Date.now();
        }
        this.jobs.set(job.jobId, job);
      }
    } catch {
      // ignore corrupt file
    }
  }

  private saveJobs(): void {
    try {
      const recent = Array.from(this.jobs.values())
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, 300);
      const tmp = `${this.jobsFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(recent), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, this.jobsFile);
    } catch (err) {
      console.warn('[WAQAS AI] Failed to save jobs:', err instanceof Error ? err.message : err);
    }
  }

  private loadUsage(): void {
    try {
      if (!fs.existsSync(this.usageFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.usageFile, 'utf-8')) as Partial<UsageStoreFile>;
      if (raw && typeof raw === 'object') {
        this.usageState = {
          byUserDay: raw.byUserDay && typeof raw.byUserDay === 'object' ? raw.byUserDay : {},
          totalRequests: Number(raw.totalRequests || 0),
          totalFailed: Number(raw.totalFailed || 0),
          totalImages: Number(raw.totalImages || 0),
          totalVideos: Number(raw.totalVideos || 0),
          totalText: Number(raw.totalText || 0),
        };
      }
    } catch {
      // ignore corrupt file
    }
  }

  private saveUsage(): void {
    try {
      const tmp = `${this.usageFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.usageState), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmp, this.usageFile);
    } catch (err) {
      console.warn('[WAQAS AI] Failed to save usage:', err instanceof Error ? err.message : err);
    }
  }

  private getOrCreateDailyUsage(uid: string): AiUserDailyUsage {
    const dateKey = getTodayUtcKey();
    const key = `${uid}:${dateKey}`;
    if (!this.usageState.byUserDay[key]) {
      this.usageState.byUserDay[key] = {
        dateKey,
        textCount: 0,
        imageCount: 0,
        videoCount: 0,
        failedCount: 0,
        lastRequestAtMs: 0,
      };
    }
    return this.usageState.byUserDay[key];
  }

  public checkQuota(uid: string, kind: 'text' | 'image' | 'video'): { allowed: boolean; reason?: string; usage: AiUserDailyUsage } {
    const cfg = this.getConfig();
    const usage = this.getOrCreateDailyUsage(uid);
    if (kind === 'text' && usage.textCount >= cfg.dailyTextLimit) {
      return {
        allowed: false,
        reason: `Daily text AI limit reached (${cfg.dailyTextLimit}/day). It resets at 00:00 UTC.`,
        usage,
      };
    }
    if (kind === 'image' && usage.imageCount >= cfg.dailyImageLimit) {
      return {
        allowed: false,
        reason: `Daily AI image limit reached (${cfg.dailyImageLimit}/day). It resets at 00:00 UTC.`,
        usage,
      };
    }
    if (kind === 'video' && usage.videoCount >= cfg.dailyVideoLimit) {
      return {
        allowed: false,
        reason: `Daily AI video limit reached (${cfg.dailyVideoLimit}/day). It resets at 00:00 UTC.`,
        usage,
      };
    }
    return { allowed: true, usage };
  }

  public recordUsage(uid: string, kind: 'text' | 'image' | 'video', succeeded: boolean): void {
    const usage = this.getOrCreateDailyUsage(uid);
    usage.lastRequestAtMs = Date.now();
    this.usageState.totalRequests += 1;
    if (succeeded) {
      if (kind === 'text') {
        usage.textCount += 1;
        this.usageState.totalText += 1;
      } else if (kind === 'image') {
        usage.imageCount += 1;
        this.usageState.totalImages += 1;
      } else if (kind === 'video') {
        usage.videoCount += 1;
        this.usageState.totalVideos += 1;
      }
    } else {
      usage.failedCount += 1;
      this.usageState.totalFailed += 1;
    }
    this.saveUsage();
  }

  public getUsageReport(uid: string, includeAdminSummary: boolean) {
    const cfg = this.getConfig();
    const today = this.getOrCreateDailyUsage(uid);
    const activeJobs = Array.from(this.jobs.values()).filter(
      (j) => j.ownerUid === uid && (j.status === 'queued' || j.status === 'submitting' || j.status === 'processing')
    ).length;

    return {
      dateKey: today.dateKey,
      limits: {
        text: cfg.dailyTextLimit,
        image: cfg.dailyImageLimit,
        video: cfg.dailyVideoLimit,
      },
      used: {
        text: today.textCount,
        image: today.imageCount,
        video: today.videoCount,
        failed: today.failedCount,
      },
      remaining: {
        text: Math.max(0, cfg.dailyTextLimit - today.textCount),
        image: Math.max(0, cfg.dailyImageLimit - today.imageCount),
        video: Math.max(0, cfg.dailyVideoLimit - today.videoCount),
      },
      activeVideoJobs: activeJobs,
      models: {
        text: cfg.textModel,
        image: cfg.imageModel,
        highQualityImage: cfg.highQualityImageModel,
        video: cfg.videoModel,
        transcribe: cfg.transcribeModel,
        tts: cfg.ttsModel,
      },
      ...(includeAdminSummary
        ? {
            ownerSummary: {
              totalRequests: this.usageState.totalRequests,
              totalText: this.usageState.totalText,
              totalImages: this.usageState.totalImages,
              totalVideos: this.usageState.totalVideos,
              totalFailed: this.usageState.totalFailed,
              totalTrackedJobs: this.jobs.size,
            },
          }
        : {}),
    };
  }

  public ensureConfigured(): void {
    if (!this.ai) {
      const err = new Error('GEMINI_API_KEY is not configured on the server.');
      (err as { status?: number }).status = 503;
      throw err;
    }
  }

  public ensureAnyTextProviderConfigured(): void {
    if (this.getConfig().activeTextProvider === 'unconfigured') {
      throw new AiProviderError(
        503,
        'api_key_invalid',
        'No AI provider is configured on the server. Add GROQ_API_KEY, OPENROUTER_API_KEY or GEMINI_API_KEY.'
      );
    }
  }

  /** Remaining Magic Hour balance plus per-generation estimates. Never throws. */
  public async getMagicHourCredits(): Promise<AiCreditsReport> {
    const report: AiCreditsReport = {
      configured: isMagicHourConfigured(),
      estimatedImageCredits: estimateMagicHourImageCredits(process.env.MAGIC_HOUR_IMAGE_RESOLUTION),
      estimatedVideo4sCredits: estimateMagicHourVideoCredits('4s', process.env.MAGIC_HOUR_VIDEO_RESOLUTION),
      estimatedVideo5sCredits: estimateMagicHourVideoCredits('5s', process.env.MAGIC_HOUR_VIDEO_RESOLUTION),
    };
    if (!report.configured) return report;
    try {
      const account = await this.magicHour.getAccountInfo(AbortSignal.timeout(10_000));
      return { ...report, credits: account.credits, plan: account.rawPlan };
    } catch (err) {
      return { ...report, error: mapUpstreamAiError(err, 'image').message };
    }
  }

  /** Classifies intent using structured JSON from Gemini, falling back safely to deterministic rules. */
  public async classifyIntent(params: {
    text: string;
    explicitMode: AiRequestMode;
    hasUploadedImage: boolean;
    hasPreviousImage: boolean;
  }): Promise<AiIntent> {
    if (params.explicitMode === 'chat') return 'chat';
    if (params.explicitMode === 'video') return 'video_generate';
    if (params.explicitMode === 'image') {
      return heuristicIntentFallback(params);
    }

    const clean = (params.text || '').trim();
    if (!clean) return 'chat';

    // Quick path for very obvious requests or pure short greetings
    const fast = heuristicIntentFallback(params);
    if (fast !== 'chat') return fast;
    if (clean.length < 18 && !params.hasUploadedImage && !params.hasPreviousImage) return 'chat';
    // Never call Gemini for intent routing when Groq/OpenRouter is the active text provider.
    const cfg = this.getConfig();
    if (!this.ai || cfg.activeTextProvider !== 'gemini') return fast;

    try {
      const interaction = await this.ai.interactions.create({
        model: cfg.textModel,
        input: [
          `User message: ${JSON.stringify(clean)}`,
          `Has uploaded image attached right now: ${params.hasUploadedImage}`,
          `Has a previously generated or uploaded image in this chat: ${params.hasPreviousImage}`,
          'Classify the user intent strictly as one of: chat, image_generate, image_edit, video_generate.',
          '- Use "chat" for questions, coding, math, translation, writing, image analysis/description, document Q&A, or general conversation.',
          '- Use "image_generate" ONLY when the user asks to create/draw/generate a NEW picture/image/photo/poster/logo.',
          '- Use "image_edit" when the user asks to modify/edit/brighten/relight/change background/add or remove elements from an attached or previous image.',
          '- Use "video_generate" ONLY when the user asks to create/generate a video/clip/animation or animate a photo into a video.',
        ].join('\n'),
        generation_config: { thinking_level: 'minimal' },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              intent: {
                type: 'string',
                enum: ['chat', 'image_generate', 'image_edit', 'video_generate'],
              },
            },
            required: ['intent'],
          },
        },
        store: false,
      });
      const parsed = JSON.parse((interaction.output_text || '{}').trim()) as { intent?: string };
      if (
        parsed.intent === 'chat' ||
        parsed.intent === 'image_generate' ||
        parsed.intent === 'image_edit' ||
        parsed.intent === 'video_generate'
      ) {
        return parsed.intent;
      }
    } catch {
      // Fall back to deterministic heuristic
    }
    return fast;
  }

  /** Builds multi-turn stateless input array for Gemini Interactions API with owned media blocks. */
  private buildChatInput(params: {
    ownerUid: string;
    history: AiHistoryTurn[];
    prompt: string;
    attachments: Array<{ filename: string; mimeType: string; name: string }>;
  }): Array<Record<string, unknown>> {
    const steps: Array<Record<string, unknown>> = [];
    const recent = params.history.slice(-20);

    for (const turn of recent) {
      const text = (turn.text || '').trim();
      const content: Array<Record<string, unknown>> = [];

      // Attach previous generated/uploaded image metadata/bytes only for the latest turn context if compact
      if (turn.mediaFilename && turn.type === 'image') {
        const loaded = this.mediaStore.readOwnedBuffer(turn.mediaFilename, params.ownerUid);
        if (loaded && loaded.buffer.length <= 4 * 1024 * 1024) {
          content.push({
            type: 'image',
            mime_type: loaded.record.mimeType,
            data: loaded.buffer.toString('base64'),
          });
        }
      }
      if (text) {
        content.push({ type: 'text', text: text.slice(0, 4000) });
      } else if (turn.type === 'image') {
        content.push({ type: 'text', text: '[Image shared in conversation]' });
      } else if (turn.type === 'video') {
        content.push({ type: 'text', text: '[Video generated in conversation]' });
      }

      if (content.length === 0) continue;
      steps.push({
        type: turn.role === 'user' ? 'user_input' : 'model_output',
        content,
      });
    }

    const currentContent: Array<Record<string, unknown>> = [];
    for (const att of params.attachments) {
      const loaded = this.mediaStore.readOwnedBuffer(att.filename, params.ownerUid);
      if (!loaded) continue;
      const mime = sanitizeAiMimeType(loaded.record.mimeType || att.mimeType);
      if (mime.startsWith('image/')) {
        currentContent.push({
          type: 'image',
          mime_type: mime,
          data: loaded.buffer.toString('base64'),
        });
      } else if (mime === 'application/pdf') {
        currentContent.push({
          type: 'document',
          mime_type: 'application/pdf',
          data: loaded.buffer.toString('base64'),
        });
      } else if (mime.startsWith('audio/')) {
        currentContent.push({
          type: 'audio',
          mime_type: mime,
          data: loaded.buffer.toString('base64'),
        });
      } else if (mime.startsWith('video/') && loaded.buffer.length <= 15 * 1024 * 1024) {
        currentContent.push({
          type: 'video',
          mime_type: mime,
          data: loaded.buffer.toString('base64'),
        });
      } else if (mime.startsWith('text/') || mime === 'application/json') {
        const docText = loaded.buffer.toString('utf-8').slice(0, 60_000);
        currentContent.push({
          type: 'text',
          text: `Attached document "${att.name}":\n\`\`\`\n${docText}\n\`\`\``,
        });
      }
    }

    if (params.prompt.trim()) {
      currentContent.push({ type: 'text', text: params.prompt.trim() });
    } else if (currentContent.length > 0) {
      currentContent.push({ type: 'text', text: 'Please analyze the attached file(s) clearly.' });
    }

    steps.push({
      type: 'user_input',
      content: currentContent,
    });
    return steps;
  }

  public async streamChat(params: {
    ownerUid: string;
    history: AiHistoryTurn[];
    prompt: string;
    attachments: Array<{ filename: string; mimeType: string; name: string }>;
    onDelta: (chunk: string) => void;
    signal?: AbortSignal;
    selectedProvider?: AiSelectedProvider;
  }): Promise<{ fullText: string; model: string }> {
    if (params.selectedProvider === 'magic-hour') {
      throw new AiProviderError(400, 'provider_mismatch', 'MAGIC HOUR AI only generates images and video, not text.');
    }
    const cfg = this.getConfig();
    let provider = params.selectedProvider ?? cfg.activeTextProvider;
    // Groq and OpenRouter get text only; images, PDFs, audio and video go to Gemini.
    const needsGemini = params.attachments.some((a) => !/^(text\/|application\/json)/.test(a.mimeType || ''));
    if (needsGemini && provider !== 'gemini') {
      if (params.selectedProvider || !cfg.geminiConfigured) {
        throw new AiProviderError(400, 'unsupported_attachment', 'This attachment needs GEMINI_API_KEY; the free text providers read text only.');
      }
      provider = 'gemini';
    }
    if (provider === 'groq' || provider === 'openrouter') {
      return this.streamOpenAiCompatible(provider, params);
    }
    this.ensureConfigured();
    const model = cfg.textModel;
    const input = this.buildChatInput({
      ownerUid: params.ownerUid,
      history: params.history,
      prompt: params.prompt,
      attachments: params.attachments,
    });

    let fullText = '';
    try {
      const stream = await this.ai!.interactions.create({
        model,
        input: input as never,
        system_instruction: SYSTEM_INSTRUCTION,
        stream: true,
        store: false,
      });

      for await (const event of stream) {
        if (params.signal?.aborted) {
          break;
        }
        if (event.event_type === 'step.delta' && event.delta.type === 'text' && event.delta.text) {
          fullText += event.delta.text;
          params.onDelta(event.delta.text);
        }
      }
      return { fullText, model };
    } catch (err) {
      // If Gemini fails before emitting output on a text-only auto-routed turn, fall back to Groq when configured.
      if (
        !fullText &&
        !params.signal?.aborted &&
        !params.selectedProvider &&
        !needsGemini &&
        cfg.groqConfigured
      ) {
        console.warn(
          '[WAQAS AI] Gemini text call failed; falling back to Groq:',
          err instanceof Error ? err.message.slice(0, 160) : String(err)
        );
        return this.streamOpenAiCompatible('groq', params);
      }
      throw err;
    }
  }

  private async streamOpenAiCompatible(
    provider: 'groq' | 'openrouter',
    params: {
      ownerUid: string;
      history: AiHistoryTurn[];
      prompt: string;
      attachments: Array<{ filename: string; mimeType: string; name: string }>;
      onDelta: (chunk: string) => void;
      signal?: AbortSignal;
    }
  ): Promise<{ fullText: string; model: string }> {
    const cfg = this.getConfig();
    const isGroq = provider === 'groq';
    const label = isGroq ? 'Groq' : 'OpenRouter';
    const keyName = isGroq ? 'GROQ_API_KEY' : 'OPENROUTER_API_KEY';
    const apiKey = (process.env[keyName] || '').trim();
    if (!apiKey) {
      throw new AiProviderError(503, 'api_key_invalid', `${keyName} is not configured on the server.`);
    }
    const model = isGroq ? cfg.groqModel : cfg.openRouterModel;

    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: SYSTEM_INSTRUCTION },
    ];
    for (const turn of params.history.slice(-20)) {
      const text = (turn.text || '').trim().slice(0, 4000);
      if (text) messages.push({ role: turn.role, content: text });
    }
    const parts: string[] = [];
    for (const att of params.attachments) {
      const loaded = this.mediaStore.readOwnedBuffer(att.filename, params.ownerUid);
      if (!loaded) continue;
      parts.push(`Attached document "${att.name}":\n\`\`\`\n${loaded.buffer.toString('utf-8').slice(0, 20_000)}\n\`\`\``);
    }
    parts.push(params.prompt.trim() || 'Please analyze the attached file(s) clearly.');
    messages.push({ role: 'user', content: parts.join('\n\n') });

    const res = await fetch(
      isGroq ? 'https://api.groq.com/openai/v1/chat/completions' : 'https://openrouter.ai/api/v1/chat/completions',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, stream: true }),
        signal: params.signal,
      }
    );
    if (!res.ok || !res.body) {
      let detail = '';
      try {
        const errJson = (await res.json()) as { error?: { message?: string } | string; message?: string };
        const raw =
          typeof errJson?.error === 'string'
            ? errJson.error
            : errJson?.error?.message || errJson?.message || '';
        detail = raw.trim().slice(0, 220);
      } catch {
        // ignore non-JSON body
      }
      if (res.status === 401 || res.status === 403) {
        throw new AiProviderError(
          503,
          'api_key_invalid',
          `${label} rejected the server key. Check ${keyName}.${detail ? ` (${detail})` : ''}`
        );
      }
      if (res.status === 404) {
        throw new AiProviderError(
          404,
          'model_unavailable',
          `${label} model "${model}" is not available.${detail ? ` (${detail})` : ''}`
        );
      }
      if (res.status === 429) {
        throw new AiProviderError(
          429,
          'quota_exceeded',
          `${label} free-tier rate limit reached. Please try again shortly.${detail ? ` (${detail})` : ''}`
        );
      }
      throw new AiProviderError(
        502,
        'provider_error',
        `${label} request failed (HTTP ${res.status}).${detail ? ` ${detail}` : ''}`
      );
    }

    let fullText = '';
    let buffered = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true });
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        const data = line.startsWith('data:') ? line.slice(5).trim() : '';
        if (!data || data === '[DONE]') continue;
        let delta: unknown;
        try {
          delta = JSON.parse(data).choices?.[0]?.delta?.content;
        } catch {
          continue;
        }
        if (typeof delta === 'string' && delta) {
          fullText += delta;
          params.onDelta(delta);
        }
      }
    }
    if (!fullText && !params.signal?.aborted) {
      throw new AiProviderError(502, 'provider_error', `${label} returned an empty reply.`);
    }
    return { fullText, model: `${provider}-free:${model}` };
  }

  public async generateOrEditImage(params: {
    ownerUid: string;
    conversationId: string;
    prompt: string;
    referenceFilename?: string;
    aspectRatio?: string;
    style?: string;
    highQuality?: boolean;
    imageSize?: '1K' | '2K' | '4K';
    selectedProvider?: AiSelectedProvider;
  }): Promise<{ record: AiMediaRecord; caption: string; model: string; aspectRatio: string; provider: string }> {
    if (params.selectedProvider === 'groq') {
      throw new AiProviderError(400, 'provider_mismatch', 'GROQ AI only supports text chat, not images.');
    }
    const cfg = this.getConfig();
    let provider = params.selectedProvider ?? cfg.activeImageProvider;
    // Magic Hour here is text-to-image only; edits of an existing photo need Gemini.
    if (provider === 'magic-hour' && params.referenceFilename) {
      if (params.selectedProvider || !cfg.geminiConfigured) {
        throw new AiProviderError(400, 'unsupported_attachment', 'Photo editing needs GEMINI_API_KEY; Magic Hour only creates new images here.');
      }
      provider = 'gemini';
    }
    if (provider === 'magic-hour') {
      return this.generateMagicHourImage(params);
    }
    this.ensureConfigured();
    const useHq = Boolean(params.highQuality || params.imageSize === '2K' || params.imageSize === '4K');
    const model = useHq ? cfg.highQualityImageModel : cfg.imageModel;
    const aspectRatio = normalizeImageAspectRatio(params.aspectRatio);

    let refLoaded: { record: AiMediaRecord; buffer: Buffer } | null = null;
    if (params.referenceFilename) {
      refLoaded = this.mediaStore.readOwnedBuffer(params.referenceFilename, params.ownerUid);
      if (!refLoaded) {
        const err = new Error('Reference image was not found or you do not have access to it.');
        (err as { status?: number }).status = 404;
        throw err;
      }
    }

    const finalPrompt = buildStyledImagePrompt(params.prompt, params.style, Boolean(refLoaded));
    const input = refLoaded
      ? [
          {
            type: 'image',
            mime_type: refLoaded.record.mimeType,
            data: refLoaded.buffer.toString('base64'),
          },
          {
            type: 'text',
            text: finalPrompt,
          },
        ]
      : finalPrompt;

    const responseFormat: Record<string, unknown> = {
      type: 'image',
      aspect_ratio: aspectRatio,
    };
    if (useHq) {
      responseFormat.image_size = params.imageSize || '1K';
    }

    const interaction = await this.ai!.interactions.create({
      model,
      input: input as never,
      response_format: responseFormat as never,
      store: false,
    });

    const img = interaction.output_image;
    if (!img?.data) {
      // Check steps for any image block just in case
      let fallbackImg: { data?: string; mime_type?: string } | null = null;
      for (const step of interaction.steps ?? []) {
        if (step.type === 'model_output') {
          for (const block of step.content ?? []) {
            if (block.type === 'image' && block.data) {
              fallbackImg = block;
            }
          }
        }
      }
      if (!fallbackImg?.data) {
        const textHint = interaction.output_text?.trim();
        throw new Error(
          textHint
            ? `Provider did not return an image: ${textHint.slice(0, 200)}`
            : `No image output returned by ${model} (status: ${interaction.status ?? 'unknown'}).`
        );
      }
      const mimeType = sanitizeAiMimeType(fallbackImg.mime_type || 'image/png');
      const record = this.mediaStore.saveBuffer({
        ownerUid: params.ownerUid,
        conversationId: params.conversationId,
        buffer: Buffer.from(fallbackImg.data, 'base64'),
        mimeType,
        originalName: `waqas_ai_image.${mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
        source: 'generated_image',
        kind: 'image',
      });
      return {
        record,
        caption: interaction.output_text?.trim() || '',
        model,
        aspectRatio,
        provider: 'google-gemini',
      };
    }

    const mimeType = sanitizeAiMimeType(img.mime_type || 'image/png');
    const record = this.mediaStore.saveBuffer({
      ownerUid: params.ownerUid,
      conversationId: params.conversationId,
      buffer: Buffer.from(img.data, 'base64'),
      mimeType,
      originalName: `waqas_ai_image.${mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
      source: 'generated_image',
      kind: 'image',
    });

    return {
      record,
      caption: interaction.output_text?.trim() || '',
      model,
      aspectRatio,
      provider: 'google-gemini',
    };
  }

  private async generateMagicHourImage(params: {
    ownerUid: string;
    conversationId: string;
    prompt: string;
    aspectRatio?: string;
    style?: string;
  }) {
    const model = (process.env.MAGIC_HOUR_IMAGE_MODEL || DEFAULT_MAGIC_HOUR_IMAGE_MODEL).trim();
    const aspectRatio = mapAspectRatioForMagicHour(params.aspectRatio);
    const project = await this.magicHour.createImageProject({
      prompt: buildStyledImagePrompt(params.prompt, params.style),
      aspectRatio,
      resolution: process.env.MAGIC_HOUR_IMAGE_RESOLUTION || DEFAULT_MAGIC_HOUR_IMAGE_RESOLUTION,
      model,
    });
    const done = await this.magicHour.waitForImageProject(project.id);
    const url = done.downloads[0]?.url;
    if (!url) throw new AiProviderError(502, 'provider_error', 'Magic Hour returned no image.');
    const out = await this.magicHour.downloadOutputBuffer(url, 20 * 1024 * 1024);
    const mimeType = sanitizeAiMimeType(out.mimeType.startsWith('image/') ? out.mimeType : 'image/png');
    const record = this.mediaStore.saveBuffer({
      ownerUid: params.ownerUid,
      conversationId: params.conversationId,
      buffer: out.buffer,
      mimeType,
      originalName: `waqas_ai_image.${mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png'}`,
      source: 'generated_image',
      kind: 'image',
    });
    return { record, caption: '', model, aspectRatio, provider: 'magic-hour' };
  }

  public submitVideoJob(params: {
    ownerUid: string;
    conversationId: string;
    messageId: string;
    prompt: string;
    referenceFilename?: string;
    aspectRatio?: string;
    duration?: string;
    resolution?: string;
    idempotencyKey?: string;
    selectedProvider?: AiSelectedProvider;
  }): { job: AiVideoJob; duplicate: boolean } {
    if (params.selectedProvider === 'groq') {
      throw new AiProviderError(400, 'provider_mismatch', 'GROQ AI only supports text chat, not video.');
    }
    const cfg = this.getConfig();
    const useMagicHour = (params.selectedProvider ?? cfg.activeVideoProvider) === 'magic-hour';
    if (!useMagicHour) {
      this.ensureConfigured();
    } else if (!cfg.magicHourConfigured) {
      throw new AiProviderError(503, 'api_key_invalid', 'MAGIC_HOUR_API_KEY is not configured on the server.');
    }

    const idemKey =
      (params.idempotencyKey || '').trim().slice(0, 128) ||
      crypto
        .createHash('sha256')
        .update(`${params.ownerUid}|${params.conversationId}|${params.prompt.trim()}|${params.referenceFilename || ''}|${params.aspectRatio || '16:9'}`)
        .digest('hex')
        .slice(0, 32);

    const existingJobId = this.idempotencyIndex.get(`${params.ownerUid}:${idemKey}`);
    if (existingJobId) {
      const existing = this.jobs.get(existingJobId);
      if (
        existing &&
        (existing.status === 'queued' || existing.status === 'submitting' || existing.status === 'processing')
      ) {
        return { job: existing, duplicate: true };
      }
    }

    const activeForUser = Array.from(this.jobs.values()).filter(
      (j) =>
        j.ownerUid === params.ownerUid &&
        (j.status === 'queued' || j.status === 'submitting' || j.status === 'processing')
    ).length;
    if (activeForUser >= MAX_ACTIVE_VIDEO_JOBS_PER_USER) {
      const err = new Error(
        `You already have ${activeForUser} active video generation jobs running. Please wait for one to finish or cancel it first.`
      );
      (err as { status?: number }).status = 429;
      throw err;
    }

    if (params.referenceFilename) {
      const owned = this.mediaStore.getOwnedRecord(params.referenceFilename, params.ownerUid);
      if (!owned) {
        const err = new Error('Reference image for video animation was not found or access denied.');
        (err as { status?: number }).status = 404;
        throw err;
      }
    }

    const jobId = `vid_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const job: AiVideoJob = {
      jobId,
      ownerUid: params.ownerUid,
      conversationId: params.conversationId,
      messageId: params.messageId,
      idempotencyKey: idemKey,
      prompt: params.prompt.trim(),
      referenceFilename: params.referenceFilename,
      aspectRatio: normalizeVideoAspectRatio(params.aspectRatio),
      duration: useMagicHour ? `${mapDurationToSeconds(params.duration)}s` : normalizeVideoDuration(params.duration),
      // Magic Hour stays on the server's resolution (480p by default) so a request cannot spend more credits.
      resolution: useMagicHour
        ? ((process.env.MAGIC_HOUR_VIDEO_RESOLUTION || DEFAULT_MAGIC_HOUR_VIDEO_RESOLUTION).trim() as AiVideoJob['resolution'])
        : normalizeVideoResolution(params.resolution),
      status: 'queued',
      provider: useMagicHour ? 'magic-hour' : 'google-gemini-omni',
      model: useMagicHour ? (process.env.MAGIC_HOUR_VIDEO_MODEL || DEFAULT_MAGIC_HOUR_VIDEO_MODEL).trim() : cfg.videoModel,
      createdAtMs: now,
      updatedAtMs: now,
    };

    this.jobs.set(jobId, job);
    this.idempotencyIndex.set(`${params.ownerUid}:${idemKey}`, jobId);
    this.saveJobs();

    // Start async execution off the request thread
    setImmediate(() => {
      void this.runVideoJob(jobId);
    });

    return { job, duplicate: false };
  }

  private async runVideoJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return;

    const controller = new AbortController();
    this.controllers.set(jobId, controller);

    try {
      job.status = 'submitting';
      job.updatedAtMs = Date.now();
      this.saveJobs();

      if (job.provider !== 'magic-hour' && !this.mediaBetaAi) {
        throw new Error('GEMINI_API_KEY is not configured on the server.');
      }

      let refLoaded: { record: AiMediaRecord; buffer: Buffer } | null = null;
      if (job.referenceFilename) {
        refLoaded = this.mediaStore.readOwnedBuffer(job.referenceFilename, job.ownerUid);
        if (!refLoaded) {
          throw new Error('Reference image was deleted before video generation started.');
        }
      }

      if (controller.signal.aborted) {
        job.status = 'cancelled';
        job.updatedAtMs = Date.now();
        this.saveJobs();
        return;
      }

      job.status = 'processing';
      job.updatedAtMs = Date.now();
      this.saveJobs();

      const output =
        job.provider === 'magic-hour'
          ? await this.runMagicHourVideo(job, refLoaded, controller.signal)
          : await this.runGeminiVideo(job, refLoaded, controller.signal);
      if (!output) {
        job.status = 'cancelled';
        job.updatedAtMs = Date.now();
        this.saveJobs();
        return;
      }

      if (controller.signal.aborted) {
        job.status = 'cancelled';
        job.updatedAtMs = Date.now();
        this.saveJobs();
        return;
      }

      const saved = this.mediaStore.saveBuffer({
        ownerUid: job.ownerUid,
        conversationId: job.conversationId,
        buffer: output.buffer,
        mimeType: output.mimeType,
        originalName: `waqas_ai_video_${job.aspectRatio.replace(':', 'x')}.mp4`,
        source: 'generated_video',
        kind: 'video',
      });

      job.status = 'completed';
      job.mediaFilename = saved.filename;
      job.mediaUrl = `/api/ai/media/${saved.filename}`;
      job.mediaMime = saved.mimeType;
      job.mediaSize = saved.sizeBytes;
      job.completedAtMs = Date.now();
      job.updatedAtMs = Date.now();
      this.recordUsage(job.ownerUid, 'video', true);
      this.saveJobs();
    } catch (err) {
      if (controller.signal.aborted || job.status === 'cancelled') {
        job.status = 'cancelled';
        job.error = 'Video generation cancelled by user.';
        job.errorCode = 'cancelled';
      } else {
        const mapped = mapUpstreamAiError(err, 'video');
        job.status = 'failed';
        job.error = mapped.message;
        job.errorCode = mapped.code;
        this.recordUsage(job.ownerUid, 'video', false);
      }
      job.updatedAtMs = Date.now();
      this.saveJobs();
    } finally {
      this.controllers.delete(jobId);
      this.idempotencyIndex.delete(`${job.ownerUid}:${job.idempotencyKey}`);
    }
  }

  private async runGeminiVideo(
    job: AiVideoJob,
    refLoaded: { record: AiMediaRecord; buffer: Buffer } | null,
    signal: AbortSignal
  ): Promise<{ buffer: Buffer; mimeType: string } | null> {
    const input = refLoaded
      ? [
          {
            type: 'image',
            mime_type: refLoaded.record.mimeType,
            data: refLoaded.buffer.toString('base64'),
          },
          {
            type: 'text',
            text: job.prompt || 'Animate this photograph with natural cinematic motion and realistic lighting.',
          },
        ]
      : job.prompt;

    const interaction = await this.mediaBetaAi!.interactions.create(
      {
        model: job.model,
        input: input as never,
        background: false,
        store: false,
        stream: false,
        response_format: {
          type: 'video',
          aspect_ratio: job.aspectRatio,
          duration: job.duration,
          resolution: job.resolution,
        } as never,
      },
      { timeout: 300_000, signal }
    );

    if (interaction.id) {
      job.providerInteractionId = interaction.id;
    }

    if (signal.aborted || (job.status as AiVideoJobStatus) === 'cancelled') {
      return null;
    }

    const videoPart = interaction.output_video;
    let videoBuffer: Buffer;
    if (videoPart?.data) {
      videoBuffer = Buffer.from(videoPart.data, 'base64');
    } else if (videoPart?.uri) {
      const parsedUri = new URL(videoPart.uri);
      if (
        parsedUri.protocol !== 'https:' ||
        parsedUri.hostname !== 'generativelanguage.googleapis.com'
      ) {
        throw new Error(`Unexpected video output host: ${parsedUri.origin}`);
      }
      const upstream = await fetch(parsedUri, {
        headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY ?? '' },
        signal,
      });
      if (!upstream.ok) {
        throw new Error(`Video download from provider failed: HTTP ${upstream.status}`);
      }
      videoBuffer = Buffer.from(await upstream.arrayBuffer());
    } else {
      throw new Error(
        `No video output returned by ${job.model} (status: ${interaction.status ?? 'unknown'})`
      );
    }

    return { buffer: videoBuffer, mimeType: videoPart?.mime_type || 'video/mp4' };
  }

  private async runMagicHourVideo(
    job: AiVideoJob,
    refLoaded: { record: AiMediaRecord; buffer: Buffer } | null,
    signal: AbortSignal
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const options = { prompt: job.prompt, duration: job.duration, resolution: job.resolution, model: job.model, signal };
    const project = refLoaded
      ? await this.magicHour.createImageToVideoProject({
          ...options,
          imageFilePath: await this.magicHour.uploadReferenceImage({
            buffer: refLoaded.buffer,
            mimeType: refLoaded.record.mimeType,
            signal,
          }),
        })
      : await this.magicHour.createTextToVideoProject({ ...options, aspectRatio: job.aspectRatio });
    job.providerInteractionId = project.id;
    this.saveJobs();
    const done = await this.magicHour.waitForVideoProject(project.id, { signal });
    const url = done.downloads[0]?.url;
    if (!url) throw new AiProviderError(502, 'provider_error', 'Magic Hour returned no video.');
    const out = await this.magicHour.downloadOutputBuffer(url, 100 * 1024 * 1024, signal);
    return { buffer: out.buffer, mimeType: out.mimeType.startsWith('video/') ? out.mimeType : 'video/mp4' };
  }

  public getOwnedVideoJob(jobId: string, ownerUid: string): AiVideoJob | null {
    const job = this.jobs.get(jobId);
    if (!job || job.ownerUid !== ownerUid) return null;
    return job;
  }

  public listOwnedVideoJobs(ownerUid: string, limit = 30): AiVideoJob[] {
    return Array.from(this.jobs.values())
      .filter((j) => j.ownerUid === ownerUid)
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .slice(0, limit);
  }

  public cancelOwnedVideoJob(jobId: string, ownerUid: string): AiVideoJob | null {
    const job = this.getOwnedVideoJob(jobId, ownerUid);
    if (!job) return null;
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return job;
    }
    job.status = 'cancelled';
    job.error = 'Video generation cancelled by user.';
    job.errorCode = 'cancelled';
    job.updatedAtMs = Date.now();
    const ctrl = this.controllers.get(jobId);
    if (ctrl) {
      ctrl.abort();
      this.controllers.delete(jobId);
    }
    this.idempotencyIndex.delete(`${job.ownerUid}:${job.idempotencyKey}`);
    if (job.provider === 'magic-hour' && job.providerInteractionId) {
      void this.magicHour.deleteVideoProject(job.providerInteractionId);
    }
    this.saveJobs();
    return job;
  }

  public async transcribeAudio(params: {
    buffer: Buffer;
    mimeType: string;
  }): Promise<{ text: string; model: string }> {
    this.ensureConfigured();
    const model = this.getConfig().transcribeModel;
    const interaction = await this.audioAi!.interactions.create({
      model,
      input: [
        {
          type: 'audio',
          data: params.buffer.toString('base64'),
          mime_type: sanitizeAiMimeType(params.mimeType || 'audio/webm'),
        },
        {
          type: 'text',
          text: 'Transcribe this audio accurately in its original language (Urdu, Roman Urdu, English, or mixed). Output only the spoken words.',
        },
      ],
      store: false,
    });
    return { text: (interaction.output_text || '').trim(), model };
  }

  public async synthesizeSpeech(params: {
    text: string;
    language?: 'en' | 'ur';
    voice?: string;
  }): Promise<{ wavBuffer: Buffer; model: string }> {
    this.ensureConfigured();
    const model = this.getConfig().ttsModel;
    const cleanText = params.text.replace(/```[\s\S]*?```/g, 'code block').trim().slice(0, 2000);
    if (!cleanText) {
      throw new Error('No text provided for speech synthesis.');
    }
    const interaction = await this.audioAi!.interactions.create({
      model,
      input: [
        {
          type: 'text',
          text: cleanText,
          annotations: [
            {
              type: 'speech_metadata',
              style: 'Warm, clear, natural assistant voice',
            },
          ],
        },
      ],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [
          {
            language: params.language === 'ur' ? 'ur-PK' : 'en-US',
            voice: params.voice || 'Kore',
          },
        ],
      },
      store: false,
    });
    const audio = interaction.output_audio;
    if (!audio?.data) {
      throw new Error(`No audio returned by ${model}.`);
    }
    return { wavBuffer: Buffer.from(audio.data, 'base64'), model };
  }
}
