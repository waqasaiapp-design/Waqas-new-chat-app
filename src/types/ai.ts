export type AiRequestMode = 'auto' | 'chat' | 'image' | 'video';
export type AiSelectedProvider = 'groq' | 'magic-hour';
export type AiMessageRole = 'user' | 'assistant';
export type AiMessageType = 'text' | 'image' | 'video' | 'document' | 'audio';
export type AiVideoJobStatus =
  | 'queued'
  | 'submitting'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface AiConversation {
  convId: string;
  uid: string;
  title: string;
  lastMessagePreview: string;
  lastMessageAt: unknown;
  lastMessageAtMs: number;
  messageCount: number;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface AiMessage {
  id: string;
  role: AiMessageRole;
  type: AiMessageType;
  text: string;
  mediaFilename?: string;
  mediaUrl?: string;
  mediaMime?: string;
  mediaName?: string;
  mediaSize?: number;
  aspectRatio?: string;
  resolution?: string;
  duration?: string;
  style?: string;
  jobId?: string;
  jobStatus?: AiVideoJobStatus;
  provider?: string;
  model?: string;
  error?: string;
  createdAt: unknown;
  createdAtMs: number;
  updatedAt: unknown;
}

export interface AiVideoJobDTO {
  jobId: string;
  ownerUid: string;
  conversationId: string;
  messageId: string;
  prompt: string;
  referenceFilename?: string;
  aspectRatio: '16:9' | '9:16' | '1:1';
  duration: string;
  resolution: '360p' | '480p' | '720p' | '1080p';
  status: AiVideoJobStatus;
  provider: string;
  model: string;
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

export interface AiUsageReport {
  dateKey: string;
  limits: {
    text: number;
    image: number;
    video: number;
  };
  used: {
    text: number;
    image: number;
    video: number;
    failed: number;
  };
  remaining: {
    text: number;
    image: number;
    video: number;
  };
  activeVideoJobs: number;
  models: {
    text: string;
    image: string;
    highQualityImage: string;
    video: string;
    transcribe: string;
    tts: string;
  };
  ownerSummary?: {
    totalRequests: number;
    totalText: number;
    totalImages: number;
    totalVideos: number;
    totalFailed: number;
    totalTrackedJobs: number;
  };
}

export interface AiPublicConfig {
  geminiConfigured: boolean;
  groqConfigured?: boolean;
  openRouterConfigured?: boolean;
  magicHourConfigured?: boolean;
  activeTextProvider?: string;
  activeImageProvider?: string;
  activeVideoProvider?: string;
  models: {
    text: string;
    image: string;
    highQualityImage: string;
    video: string;
    transcribe: string;
    tts: string;
  };
  limits: {
    text: number;
    image: number;
    video: number;
  };
  imageAspectRatios: string[];
  videoAspectRatios: string[];
  videoDurations: string[];
  videoResolutions: string[];
}

export interface AiCreditsReport {
  configured: boolean;
  credits?: number;
  plan?: string;
  estimatedImageCredits: number;
  estimatedVideo4sCredits: number;
  estimatedVideo5sCredits: number;
  canGenerateImage?: boolean;
  canGenerateVideo4s?: boolean;
  error?: string;
}

export interface AiAttachmentDraft {
  filename: string;
  mediaUrl: string;
  mediaMime: string;
  mediaName: string;
  mediaSize: number;
  kind: 'image' | 'video' | 'audio' | 'document';
  previewUrl?: string;
}

export const WAQAS_AI_CONTACT_AVATAR = '/src/assets/images/waqas_ai_avatar_1797881784850.jpg';
export const WAQAS_AI_NAME = 'WAQAS AI';
export const WAQAS_AI_SUBTITLE_EN = 'Your Personal AI Assistant';
export const WAQAS_AI_SUBTITLE_UR = 'آپ کا ذاتی AI اسسٹنٹ';
