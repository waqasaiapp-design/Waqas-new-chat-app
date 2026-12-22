import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  BadgeCheck,
  BarChart3,
  Check,
  Copy,
  Download,
  Edit3,
  FileText,
  Film,
  Forward,
  History,
  Image as ImageIcon,
  Loader2,
  Mic,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  Wand2,
  X,
} from 'lucide-react';
import {
  buildAiMessageId,
  cancelAiVideoJobApi,
  createAiConversation,
  deleteAiConversation,
  deleteAiMessageOnly,
  deriveConversationTitle,
  fetchAiConfig,
  fetchAiCredits,
  fetchAiUsage,
  generateAiImageApi,
  mintAiMediaToken,
  pollAiVideoJobApi,
  renameAiConversation,
  saveAiMessage,
  streamAiChat,
  submitAiVideoJobApi,
  subscribeAiMessages,
  synthesizeAiSpeechApi,
  touchAiConversationSummary,
  transcribeAiAudioApi,
  updateAiMessage,
  uploadAiAttachment,
} from '../lib/waqasAiService';
import { sendChatMessage } from '../lib/chatService';
import { uploadMediaFile } from '../lib/mediaUpload';
import {
  AiAttachmentDraft,
  AiConversation,
  AiCreditsReport,
  AiMessage,
  AiPublicConfig,
  AiRequestMode,
  AiUsageReport,
  WAQAS_AI_CONTACT_AVATAR,
  WAQAS_AI_NAME,
  WAQAS_AI_SUBTITLE_EN,
  WAQAS_AI_SUBTITLE_UR,
} from '../types/ai';
import { InboxEntry, Language, UserProfile } from '../types/chat';
import { hasUrduScript, SafeAiMarkdown } from './SafeAiMarkdown';

interface WaqasAiThreadProps {
  myProfile: UserProfile;
  conversations: AiConversation[];
  allInboxEntries: InboxEntry[];
  language: Language;
  onBack: () => void;
  onClearUnread?: () => void;
  onOpenExistingChat?: (convId: string) => void;
}

const IMAGE_STYLES = [
  { id: 'auto', labelEn: 'Auto', labelUr: 'آٹو' },
  { id: 'photorealistic', labelEn: 'Realistic', labelUr: 'حقیقی' },
  { id: 'cinematic', labelEn: 'Cinematic', labelUr: 'سنیماٹک' },
  { id: 'portrait', labelEn: 'Portrait', labelUr: 'پورٹرائٹ' },
  { id: 'product', labelEn: 'Product', labelUr: 'پروڈکٹ' },
  { id: 'landscape', labelEn: 'Nature', labelUr: 'قدرتی' },
  { id: 'design', labelEn: 'Design', labelUr: 'ڈیزائن' },
  { id: '3d', labelEn: '3D', labelUr: '3D' },
];

function formatMsgTime(ms?: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatElapsed(startedMs: number, nowMs: number): string {
  const sec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const WaqasAiThread: React.FC<WaqasAiThreadProps> = ({
  myProfile,
  conversations,
  allInboxEntries,
  language,
  onBack,
  onClearUnread,
  onOpenExistingChat,
}) => {
  const isUr = language === 'ur';

  const [activeConvId, setActiveConvId] = useState<string | null>(
    () => conversations[0]?.convId || null
  );
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [loadingMsgs, setLoadingMsgs] = useState(false);

  // Composer & mode state
  const [input, setInput] = useState('');
  const [mode, setMode] = useState<AiRequestMode>('auto');
  const [imageAspect, setImageAspect] = useState('1:1');
  const [imageStyle, setImageStyle] = useState('auto');
  const [imageHq, setImageHq] = useState(false);
  const [videoAspect, setVideoAspect] = useState<'16:9' | '9:16' | '1:1'>('16:9');
  const [videoDuration, setVideoDuration] = useState('6s');
  const [videoResolution, setVideoResolution] = useState<'360p' | '720p' | '1080p'>('720p');
  const [attachments, setAttachments] = useState<AiAttachmentDraft[]>([]);
  const [uploading, setUploading] = useState(false);
  const [showAttachMenu, setShowAttachMenu] = useState(false);

  // Streaming & status state
  const [activePhase, setActivePhase] = useState<string | null>(null);
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [streamingText, setStreamingText] = useState('');
  const [bannerError, setBannerError] = useState('');
  const streamAbortRef = useRef<AbortController | null>(null);

  // Protected media signed URLs cache
  const [mediaUrlCache, setMediaUrlCache] = useState<
    Record<string, { url: string; downloadUrl: string; expiresAtMs: number }>
  >({});

  // History drawer, rename, search, usage
  const [showHistory, setShowHistory] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [editingConvId, setEditingConvId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [showUsage, setShowUsage] = useState(false);
  const [aiConfig, setAiConfig] = useState<AiPublicConfig | null>(null);
  const [usage, setUsage] = useState<AiUsageReport | null>(null);
  const [creditsInfo, setCreditsInfo] = useState<AiCreditsReport | null>(null);

  // Voice STT & TTS
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null);

  // Lightbox & Share modal
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [lightboxFilename, setLightboxFilename] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [shareMsg, setShareMsg] = useState<AiMessage | null>(null);
  const [sharingConvId, setSharingConvId] = useState<string | null>(null);
  const [shareNotice, setShareNotice] = useState('');

  // Live clock for active video job elapsed timer
  const [nowTick, setNowTick] = useState(() => Date.now());

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileAcceptRef = useRef<string>('image/*,application/pdf,.txt,.md,.csv,.json,audio/*');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    onClearUnread?.();
  }, [onClearUnread]);

  // Select latest conversation when conversations load and none selected
  useEffect(() => {
    if (!activeConvId && conversations.length > 0) {
      setActiveConvId(conversations[0].convId);
    } else if (activeConvId && conversations.length > 0 && !conversations.some((c) => c.convId === activeConvId)) {
      setActiveConvId(conversations[0].convId);
    }
  }, [conversations, activeConvId]);

  // Fetch config and usage once
  const refreshUsage = useCallback(async () => {
    try {
      const report = await fetchAiUsage();
      setUsage(report);
    } catch {
      // Ignore transient failure
    }
  }, []);

  useEffect(() => {
    fetchAiConfig()
      .then((cfg) => setAiConfig(cfg))
      .catch(() => undefined);
    void refreshUsage();
  }, [refreshUsage]);

  // Subscribe messages for active conversation
  useEffect(() => {
    if (!activeConvId) {
      setMessages([]);
      setLoadingMsgs(false);
      return;
    }
    setLoadingMsgs(true);
    const unsub = subscribeAiMessages(
      myProfile.uid,
      activeConvId,
      (list) => {
        setMessages(list);
        setLoadingMsgs(false);
      },
      () => {
        setLoadingMsgs(false);
      }
    );
    return () => unsub();
  }, [myProfile.uid, activeConvId]);

  // Scroll to bottom on new messages / stream delta
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streamingText, activePhase]);

  // Ensure protected HMAC URLs are minted for all image/video messages
  const ensureMediaUrl = useCallback(
    async (filename: string, forceRefresh = false) => {
      const existing = mediaUrlCache[filename];
      if (!forceRefresh && existing && existing.expiresAtMs > Date.now() + 20_000) {
        return existing;
      }
      try {
        const minted = await mintAiMediaToken(filename);
        setMediaUrlCache((prev) => ({ ...prev, [filename]: minted }));
        return minted;
      } catch {
        return null;
      }
    },
    [mediaUrlCache]
  );

  useEffect(() => {
    for (const msg of messages) {
      if (msg.mediaFilename && (msg.type === 'image' || msg.type === 'video')) {
        const cached = mediaUrlCache[msg.mediaFilename];
        if (!cached || cached.expiresAtMs <= Date.now() + 20_000) {
          void ensureMediaUrl(msg.mediaFilename);
        }
      }
    }
  }, [messages, mediaUrlCache, ensureMediaUrl]);

  // Poll active video generation jobs honestly
  const activeVideoJobs = useMemo(
    () =>
      messages.filter(
        (m) =>
          m.type === 'video' &&
          m.jobId &&
          (m.jobStatus === 'queued' || m.jobStatus === 'submitting' || m.jobStatus === 'processing')
      ),
    [messages]
  );

  useEffect(() => {
    if (activeVideoJobs.length === 0) return;
    const timer = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [activeVideoJobs.length]);

  useEffect(() => {
    if (activeVideoJobs.length === 0 || !activeConvId) return;
    let cancelled = false;

    const pollAll = async () => {
      for (const msg of activeVideoJobs) {
        if (!msg.jobId || cancelled) continue;
        try {
          const { job, previewUrl } = await pollAiVideoJobApi(msg.jobId);
          if (cancelled) return;
          if (job.status === 'completed' && job.mediaFilename) {
            if (previewUrl) {
              setMediaUrlCache((prev) => ({
                ...prev,
                [job.mediaFilename!]: {
                  url: previewUrl,
                  downloadUrl: `${previewUrl}&download=1`,
                  expiresAtMs: Date.now() + 4 * 60 * 1000,
                },
              }));
            }
            await updateAiMessage(myProfile.uid, activeConvId, msg.id, {
              jobStatus: 'completed',
              mediaFilename: job.mediaFilename,
              mediaUrl: job.mediaUrl,
              mediaMime: job.mediaMime || 'video/mp4',
              mediaSize: job.mediaSize,
              model: job.model,
              text: job.prompt,
              error: '',
            });
            await touchAiConversationSummary(
              myProfile.uid,
              activeConvId,
              isUr ? '🎬 AI ویڈیو تیار ہے' : '🎬 AI video ready',
              messages.length
            );
            void refreshUsage();
          } else if (job.status === 'failed' || job.status === 'cancelled') {
            await updateAiMessage(myProfile.uid, activeConvId, msg.id, {
              jobStatus: job.status,
              error: job.error || (job.status === 'cancelled' ? 'Cancelled.' : 'Video generation failed.'),
            });
            void refreshUsage();
          } else if (job.status !== msg.jobStatus) {
            await updateAiMessage(myProfile.uid, activeConvId, msg.id, {
              jobStatus: job.status,
            });
          }
        } catch {
          // Keep polling on transient network glitch
        }
      }
    };

    void pollAll();
    const interval = setInterval(() => void pollAll(), 4000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [activeVideoJobs, activeConvId, myProfile.uid, messages.length, isUr, refreshUsage]);

  // Last generated or uploaded image in conversation for natural follow-up editing ("Make it brighter")
  const lastImageFilename = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.type === 'image' && m.mediaFilename) return m.mediaFilename;
    }
    return undefined;
  }, [messages]);

  const activeConv = useMemo(
    () => conversations.find((c) => c.convId === activeConvId) || null,
    [conversations, activeConvId]
  );

  const filteredConversations = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        (c.lastMessagePreview || '').toLowerCase().includes(q)
    );
  }, [conversations, historySearch]);

  const ensureConversation = useCallback(
    async (firstPrompt: string): Promise<AiConversation> => {
      if (activeConv) return activeConv;
      const created = await createAiConversation(myProfile.uid, deriveConversationTitle(firstPrompt));
      setActiveConvId(created.convId);
      return created;
    },
    [activeConv, myProfile.uid]
  );

  const handleNewChat = async () => {
    stopGenerating();
    setBannerError('');
    setAttachments([]);
    setMode('auto');
    try {
      const conv = await createAiConversation(myProfile.uid, isUr ? 'نئی WAQAS AI چیٹ' : 'New WAQAS AI Chat');
      setActiveConvId(conv.convId);
      setShowHistory(false);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not start a new AI conversation.');
    }
  };

  const stopGenerating = () => {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort();
      streamAbortRef.current = null;
    }
    setActivePhase(null);
  };

  const handlePickFiles = (accept: string) => {
    setShowAttachMenu(false);
    fileAcceptRef.current = accept;
    if (fileInputRef.current) {
      fileInputRef.current.accept = accept;
      fileInputRef.current.click();
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).slice(0, 4);
    e.target.value = '';
    if (files.length === 0) return;

    setUploading(true);
    setBannerError('');
    try {
      const conv = await ensureConversation(files[0].name);
      const uploaded: AiAttachmentDraft[] = [];
      for (const file of files) {
        const res = await uploadAiAttachment(file, conv.convId);
        if (res.previewUrl) {
          setMediaUrlCache((prev) => ({
            ...prev,
            [res.filename]: {
              url: res.previewUrl!,
              downloadUrl: `${res.previewUrl!}&download=1`,
              expiresAtMs: Date.now() + 4 * 60 * 1000,
            },
          }));
        }
        uploaded.push(res);
      }
      setAttachments((prev) => [...prev, ...uploaded].slice(0, 4));
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'File upload failed.');
    } finally {
      setUploading(false);
    }
  };

  const handleToggleVoiceInput = async () => {
    if (recording && mediaRecorderRef.current) {
      mediaRecorderRef.current.stop();
      setRecording(false);
      return;
    }
    setBannerError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      audioChunksRef.current = [];
      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(audioChunksRef.current, { type: rec.mimeType || 'audio/webm' });
        if (blob.size < 200) return;
        setTranscribing(true);
        try {
          const text = await transcribeAiAudioApi(blob, 'voice.webm');
          if (text) {
            setInput((prev) => (prev ? `${prev} ${text}` : text));
            textareaRef.current?.focus();
          }
        } catch (err) {
          setBannerError(err instanceof Error ? err.message : 'Voice transcription failed.');
        } finally {
          setTranscribing(false);
        }
      };
      mediaRecorderRef.current = rec;
      rec.start();
      setRecording(true);
    } catch {
      setBannerError(
        isUr ? 'مائیکروفون تک رسائی کی اجازت درکار ہے۔' : 'Microphone permission is required for voice input.'
      );
    }
  };

  const handleSend = async (overridePrompt?: string, overrideMode?: AiRequestMode) => {
    const promptText = (overridePrompt ?? input).trim();
    const effectiveMode = overrideMode ?? mode;
    if ((!promptText && attachments.length === 0) || activePhase) return;

    setBannerError('');
    if (overridePrompt === undefined) setInput('');
    const currentAttachments = overridePrompt === undefined ? [...attachments] : [];
    if (overridePrompt === undefined) setAttachments([]);

    let conv: AiConversation;
    try {
      conv = await ensureConversation(promptText || currentAttachments[0]?.mediaName || 'New AI Chat');
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to create conversation.');
      return;
    }

    const isFirstMessage = messages.length === 0;
    const derivedTitle = isFirstMessage
      ? deriveConversationTitle(promptText || currentAttachments[0]?.mediaName || 'New WAQAS AI Chat')
      : undefined;

    // Persist user message (with first attachment metadata if present)
    const primaryAtt = currentAttachments[0];
    const userMsgId = buildAiMessageId('u');
    const userNow = Date.now();
    await saveAiMessage(myProfile.uid, conv.convId, {
      id: userMsgId,
      role: 'user',
      type: primaryAtt?.kind || 'text',
      text: promptText,
      mediaFilename: primaryAtt?.filename,
      mediaUrl: primaryAtt?.mediaUrl,
      mediaMime: primaryAtt?.mediaMime,
      mediaName: primaryAtt?.mediaName,
      mediaSize: primaryAtt?.mediaSize,
      createdAtMs: userNow,
    });

    await touchAiConversationSummary(
      myProfile.uid,
      conv.convId,
      promptText || (primaryAtt ? `[${primaryAtt.kind}] ${primaryAtt.mediaName}` : ''),
      messages.length + 1,
      derivedTitle
    );

    const historyPayload = messages.slice(-18).map((m) => ({
      role: m.role,
      type: m.type,
      text: m.text,
      mediaFilename: m.mediaFilename,
      mediaMime: m.mediaMime,
    }));

    const assistantMsgId = buildAiMessageId('a');
    setStreamingMsgId(assistantMsgId);
    setStreamingText('');
    setActivePhase(isUr ? 'سوچ رہا ہوں...' : 'Thinking...');

    const abortController = new AbortController();
    streamAbortRef.current = abortController;

    let accumulated = '';
    let gotMediaResult = false;
    let finalModel = '';

    try {
      await streamAiChat(
        {
          conversationId: conv.convId,
          messageId: assistantMsgId,
          prompt: promptText,
          mode: effectiveMode,
          history: historyPayload,
          attachments: currentAttachments.map((a) => ({
            filename: a.filename,
            mimeType: a.mediaMime,
            name: a.mediaName,
          })),
          previousImageFilename: lastImageFilename,
          aspectRatio: effectiveMode === 'video' ? videoAspect : imageAspect,
          style: imageStyle,
          highQuality: imageHq,
          imageSize: imageHq ? '2K' : '1K',
          videoDuration,
          videoResolution,
        },
        {
          onStatus: (s) => {
            setActivePhase(
              s.phase === 'generating_image'
                ? isUr
                  ? 'تصویر بنائی جا رہی ہے...'
                  : s.message
                : s.phase === 'generating_video'
                  ? isUr
                    ? 'ویڈیو جنریشن جمع ہو رہی ہے...'
                    : s.message
                  : isUr
                    ? 'سوچ رہا ہوں...'
                    : s.message
            );
          },
          onDelta: (delta) => {
            accumulated += delta;
            setStreamingText(accumulated);
          },
          onImage: async (img) => {
            gotMediaResult = true;
            setMediaUrlCache((prev) => ({
              ...prev,
              [img.filename]: {
                url: img.previewUrl,
                downloadUrl: `${img.previewUrl}&download=1`,
                expiresAtMs: Date.now() + 4 * 60 * 1000,
              },
            }));
            await saveAiMessage(myProfile.uid, conv.convId, {
              id: assistantMsgId,
              role: 'assistant',
              type: 'image',
              text: img.caption || promptText,
              mediaFilename: img.filename,
              mediaUrl: img.mediaUrl,
              mediaMime: img.mimeType,
              mediaSize: img.sizeBytes,
              aspectRatio: img.aspectRatio,
              style: img.style,
              provider: img.provider,
              model: img.model,
              createdAtMs: Date.now(),
            });
            await touchAiConversationSummary(
              myProfile.uid,
              conv.convId,
              isUr ? '🖼️ AI تصویر تیار ہے' : '🖼️ AI image generated',
              messages.length + 2
            );
          },
          onVideoJob: async ({ job }) => {
            gotMediaResult = true;
            await saveAiMessage(myProfile.uid, conv.convId, {
              id: assistantMsgId,
              role: 'assistant',
              type: 'video',
              text: job.prompt,
              jobId: job.jobId,
              jobStatus: job.status,
              aspectRatio: job.aspectRatio,
              resolution: job.resolution,
              duration: job.duration,
              provider: job.provider,
              model: job.model,
              createdAtMs: Date.now(),
            });
            await touchAiConversationSummary(
              myProfile.uid,
              conv.convId,
              isUr ? '🎬 AI ویڈیو تیار ہو رہی ہے...' : '🎬 Generating AI video...',
              messages.length + 2
            );
          },
          onDone: (info) => {
            finalModel = info.model || '';
          },
          onError: async (err) => {
            gotMediaResult = true;
            setBannerError('');
            await saveAiMessage(myProfile.uid, conv.convId, {
              id: assistantMsgId,
              role: 'assistant',
              type: 'text',
              text: '',
              error: err.message,
              createdAtMs: Date.now(),
            });
          },
        },
        abortController.signal
      );

      if (!gotMediaResult && accumulated.trim()) {
        const provider = finalModel.startsWith('groq-free:')
          ? 'groq-free'
          : finalModel.startsWith('openrouter-free:')
            ? 'openrouter-free'
            : 'google-gemini';
        await saveAiMessage(myProfile.uid, conv.convId, {
          id: assistantMsgId,
          role: 'assistant',
          type: 'text',
          text: accumulated,
          model: finalModel,
          provider,
          createdAtMs: Date.now(),
        });
        await touchAiConversationSummary(
          myProfile.uid,
          conv.convId,
          accumulated.slice(0, 120),
          messages.length + 2
        );
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        setBannerError(err instanceof Error ? err.message : 'Request failed.');
      } else if (accumulated.trim()) {
        const provider = finalModel.startsWith('groq-free:')
          ? 'groq-free'
          : finalModel.startsWith('openrouter-free:')
            ? 'openrouter-free'
            : 'google-gemini';
        await saveAiMessage(myProfile.uid, conv.convId, {
          id: assistantMsgId,
          role: 'assistant',
          type: 'text',
          text: accumulated,
          model: finalModel,
          provider,
          createdAtMs: Date.now(),
        });
      }
    } finally {
      streamAbortRef.current = null;
      setStreamingMsgId(null);
      setStreamingText('');
      setActivePhase(null);
      void refreshUsage();
    }
  };

  const handleRegenerate = async (assistantMsg: AiMessage) => {
    if (!activeConv || activePhase) return;
    const idx = messages.findIndex((m) => m.id === assistantMsg.id);
    const prevUser = idx > 0 ? [...messages.slice(0, idx)].reverse().find((m) => m.role === 'user') : null;
    const promptToUse = prevUser?.text || assistantMsg.text;
    if (!promptToUse) return;

    if (assistantMsg.type === 'image') {
      setActivePhase(isUr ? 'نئی تصویر بنائی جا رہی ہے...' : 'Regenerating image...');
      setBannerError('');
      try {
        const res = await generateAiImageApi({
          conversationId: activeConv.convId,
          prompt: promptToUse,
          aspectRatio: assistantMsg.aspectRatio || imageAspect,
          style: assistantMsg.style || imageStyle,
          highQuality: imageHq,
        });
        setMediaUrlCache((prev) => ({
          ...prev,
          [res.filename]: {
            url: res.previewUrl,
            downloadUrl: `${res.previewUrl}&download=1`,
            expiresAtMs: Date.now() + 4 * 60 * 1000,
          },
        }));
        await saveAiMessage(myProfile.uid, activeConv.convId, {
          id: buildAiMessageId('a'),
          role: 'assistant',
          type: 'image',
          text: res.caption || promptToUse,
          mediaFilename: res.filename,
          mediaUrl: res.mediaUrl,
          mediaMime: res.mimeType,
          mediaSize: res.sizeBytes,
          aspectRatio: res.aspectRatio,
          provider: res.provider,
          model: res.model,
          createdAtMs: Date.now(),
        });
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : 'Image regeneration failed.');
      } finally {
        setActivePhase(null);
        void refreshUsage();
      }
      return;
    }

    if (assistantMsg.type === 'video') {
      setBannerError('');
      try {
        const newId = buildAiMessageId('a');
        const { job } = await submitAiVideoJobApi({
          conversationId: activeConv.convId,
          messageId: newId,
          prompt: promptToUse,
          aspectRatio: assistantMsg.aspectRatio || videoAspect,
          duration: assistantMsg.duration || videoDuration,
          resolution: assistantMsg.resolution || videoResolution,
        });
        await saveAiMessage(myProfile.uid, activeConv.convId, {
          id: newId,
          role: 'assistant',
          type: 'video',
          text: job.prompt,
          jobId: job.jobId,
          jobStatus: job.status,
          aspectRatio: job.aspectRatio,
          resolution: job.resolution,
          duration: job.duration,
          provider: job.provider,
          model: job.model,
          createdAtMs: Date.now(),
        });
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : 'Video retry failed.');
      }
      return;
    }

    await handleSend(promptToUse, 'chat');
  };

  const handleAnimateImage = async (msg: AiMessage) => {
    if (!activeConv || !msg.mediaFilename) return;
    const prompt = isUr
      ? 'اس تصویر کو قدرتی سنیماٹک حرکت اور حقیقی روشنی کے ساتھ متحرک ویڈیو بنائیں۔'
      : 'Animate this photograph with natural realistic movement, gentle camera motion, and cinematic lighting.';
    setBannerError('');
    try {
      const newId = buildAiMessageId('a');
      const { job } = await submitAiVideoJobApi({
        conversationId: activeConv.convId,
        messageId: newId,
        prompt,
        referenceFilename: msg.mediaFilename,
        aspectRatio: videoAspect,
        duration: videoDuration,
        resolution: videoResolution,
      });
      await saveAiMessage(myProfile.uid, activeConv.convId, {
        id: newId,
        role: 'assistant',
        type: 'video',
        text: job.prompt,
        jobId: job.jobId,
        jobStatus: job.status,
        aspectRatio: job.aspectRatio,
        resolution: job.resolution,
        duration: job.duration,
        provider: job.provider,
        model: job.model,
        createdAtMs: Date.now(),
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not start image-to-video generation.');
    }
  };

  const handlePreloadEditImage = async (msg: AiMessage) => {
    if (!msg.mediaFilename) return;
    const tokenInfo = await ensureMediaUrl(msg.mediaFilename);
    setMode('image');
    setAttachments([
      {
        filename: msg.mediaFilename,
        kind: 'image',
        mediaUrl: msg.mediaUrl || `/api/ai/media/${msg.mediaFilename}`,
        mediaMime: msg.mediaMime || 'image/png',
        mediaName: msg.mediaName || 'reference.png',
        mediaSize: msg.mediaSize || 0,
        previewUrl: tokenInfo?.url,
      },
    ]);
    textareaRef.current?.focus();
  };

  const handleCancelVideoJob = async (msg: AiMessage) => {
    if (!msg.jobId || !activeConv) return;
    try {
      await cancelAiVideoJobApi(msg.jobId);
      await updateAiMessage(myProfile.uid, activeConv.convId, msg.id, {
        jobStatus: 'cancelled',
        error: isUr ? 'ویڈیو جنریشن منسوخ کر دی گئی۔' : 'Video generation cancelled.',
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Failed to cancel video job.');
    }
  };

  const handleDownloadMedia = async (filename: string, fallbackName: string) => {
    try {
      const minted = await mintAiMediaToken(filename);
      const a = document.createElement('a');
      a.href = minted.downloadUrl;
      a.download = fallbackName;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Download failed.');
    }
  };

  const handleCopyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1600);
    } catch {
      // Ignore
    }
  };

  const handleSpeak = async (msg: AiMessage) => {
    if (speakingMsgId === msg.id) {
      ttsAudioRef.current?.pause();
      ttsAudioRef.current = null;
      setSpeakingMsgId(null);
      return;
    }
    if (!msg.text.trim()) return;
    ttsAudioRef.current?.pause();
    setSpeakingMsgId(msg.id);
    try {
      const blob = await synthesizeAiSpeechApi(msg.text, hasUrduScript(msg.text) ? 'ur' : 'en');
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      ttsAudioRef.current = audio;
      audio.onended = () => {
        URL.revokeObjectURL(url);
        setSpeakingMsgId(null);
      };
      audio.onerror = () => {
        URL.revokeObjectURL(url);
        setSpeakingMsgId(null);
      };
      await audio.play();
    } catch (err) {
      setSpeakingMsgId(null);
      setBannerError(err instanceof Error ? err.message : 'Text-to-speech unavailable.');
    }
  };

  const handleShareToChat = async (targetEntry: InboxEntry) => {
    if (!shareMsg) return;
    setSharingConvId(targetEntry.convId);
    setShareNotice('');
    try {
      const memberUids =
        targetEntry.type === 'direct' && targetEntry.peerUid
          ? [myProfile.uid, targetEntry.peerUid]
          : [myProfile.uid];

      if (shareMsg.type === 'text') {
        await sendChatMessage({
          convId: targetEntry.convId,
          convType: targetEntry.type,
          convTitle: targetEntry.title,
          convPhoto: targetEntry.photoUrl,
          senderProfile: myProfile,
          memberUids,
          type: 'text',
          text: shareMsg.text,
          isEncrypted: false,
          forwarded: true,
        });
      } else if (shareMsg.mediaFilename && (shareMsg.type === 'image' || shareMsg.type === 'video')) {
        const minted = await mintAiMediaToken(shareMsg.mediaFilename);
        const resp = await fetch(minted.url);
        if (!resp.ok) throw new Error('Could not read AI media for sharing.');
        const blob = await resp.blob();
        const ext = shareMsg.type === 'video' ? 'mp4' : shareMsg.mediaMime === 'image/jpeg' ? 'jpg' : 'png';
        const file = new File([blob], `waqas_ai_${Date.now()}.${ext}`, {
          type: shareMsg.mediaMime || (shareMsg.type === 'video' ? 'video/mp4' : 'image/png'),
        });
        const uploaded = await uploadMediaFile(file, file.name, undefined, 'chat').promise;
        await sendChatMessage({
          convId: targetEntry.convId,
          convType: targetEntry.type,
          convTitle: targetEntry.title,
          convPhoto: targetEntry.photoUrl,
          senderProfile: myProfile,
          memberUids,
          type: shareMsg.type,
          text: shareMsg.text || '',
          isEncrypted: false,
          mediaUrl: uploaded.mediaUrl,
          mediaName: uploaded.mediaName,
          mediaSize: uploaded.mediaSize,
          mediaMime: uploaded.mediaMime,
          forwarded: true,
        });
      }
      setShareMsg(null);
      onOpenExistingChat?.(targetEntry.convId);
    } catch (err) {
      setShareNotice(err instanceof Error ? err.message : 'Could not share message to this chat.');
    } finally {
      setSharingConvId(null);
    }
  };

  const handleRenameSubmit = async (convId: string) => {
    const clean = renameDraft.trim();
    setEditingConvId(null);
    if (!clean) return;
    try {
      await renameAiConversation(myProfile.uid, convId, clean);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Rename failed.');
    }
  };

  const handleDeleteConv = async (convId: string) => {
    try {
      await deleteAiConversation(myProfile.uid, convId);
      if (activeConvId === convId) {
        const next = conversations.find((c) => c.convId !== convId);
        setActiveConvId(next?.convId || null);
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not delete conversation.');
    }
  };

  const inputIsRtl = hasUrduScript(input) || (isUr && !input);

  return (
    <section className="flex-1 flex flex-col min-w-0 min-h-0 bg-[#EFEAE2] dark:bg-[#0B141A] relative">
      {/* Hidden File Input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        accept={fileAcceptRef.current}
        onChange={(e) => void handleFileChange(e)}
      />

      {/* Chat Header — Matching WAQAS CHAT native design */}
      <header className="px-3 py-2.5 bg-white dark:bg-[#202C33] border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 shrink-0 z-10">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="md:hidden p-1.5 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200"
            title={isUr ? 'واپس' : 'Back'}
          >
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="relative w-10 h-10 rounded-full overflow-hidden shrink-0 ring-2 ring-emerald-500/30">
            <img
              src={WAQAS_AI_CONTACT_AVATAR}
              alt={WAQAS_AI_NAME}
              className="w-full h-full object-cover"
            />
            <span className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#202C33]" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                {WAQAS_AI_NAME}
              </h2>
              <BadgeCheck className="w-4 h-4 text-emerald-600 shrink-0" />
            </div>
            <p className="text-[11px] text-emerald-700 dark:text-emerald-400 truncate">
              {activePhase
                ? activePhase
                : transcribing
                  ? isUr
                    ? 'آواز کو ٹیکسٹ میں بدلا جا رہا ہے...'
                    : 'Transcribing voice...'
                  : activeVideoJobs.length > 0
                    ? isUr
                      ? `${activeVideoJobs.length} ویڈیو تیار ہو رہی ہے...`
                      : `Generating ${activeVideoJobs.length} video job...`
                    : isUr
                      ? WAQAS_AI_SUBTITLE_UR
                      : WAQAS_AI_SUBTITLE_EN}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void handleNewChat()}
            className="p-2 rounded-full hover:bg-emerald-50 dark:hover:bg-slate-800 text-emerald-700 dark:text-emerald-400"
            title={isUr ? 'نئی چیٹ' : 'New AI Chat'}
          >
            <Plus className="w-5 h-5" />
          </button>
          <button
            type="button"
            onClick={() => {
              const next = !showUsage;
              setShowUsage(next);
              setShowHistory(false);
              void refreshUsage();
              if (next) {
                fetchAiCredits()
                  .then((info) => setCreditsInfo(info))
                  .catch(() => undefined);
              }
            }}
            className="p-2 rounded-full hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            title={isUr ? 'استعمال اور حد' : 'Usage & Limits'}
          >
            <BarChart3 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => {
              setShowHistory((v) => !v);
              setShowUsage(false);
            }}
            className="p-2 rounded-full hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            title={isUr ? 'پرانی چیٹس' : 'Conversation History'}
          >
            <History className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Usage Popover */}
      {showUsage && (
        <div className="bg-white dark:bg-[#182229] border-b border-slate-200 dark:border-slate-800 px-4 py-3 text-xs z-20">
          <div className="flex items-center justify-between mb-2">
            <span className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-emerald-600" />
              {isUr ? 'آج کا AI استعمال اور حد' : 'Daily AI Usage & Provider Limits'}
            </span>
            <button type="button" onClick={() => setShowUsage(false)} className="text-slate-400 hover:text-slate-600">
              <X className="w-4 h-4" />
            </button>
          </div>
          {usage ? (
            <div className="grid grid-cols-3 gap-2">
              <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200/70 dark:border-emerald-900">
                <p className="text-[10px] text-slate-500">{isUr ? 'ٹیکسٹ' : 'Text'}</p>
                <p className="font-bold text-slate-900 dark:text-white tabular-nums">
                  {usage.used.text} / {usage.limits.text}
                </p>
              </div>
              <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200/70 dark:border-emerald-900">
                <p className="text-[10px] text-slate-500">{isUr ? 'تصاویر' : 'Images'}</p>
                <p className="font-bold text-slate-900 dark:text-white tabular-nums">
                  {usage.used.image} / {usage.limits.image}
                </p>
              </div>
              <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200/70 dark:border-emerald-900">
                <p className="text-[10px] text-slate-500">{isUr ? 'ویڈیوز' : 'Videos'}</p>
                <p className="font-bold text-slate-900 dark:text-white tabular-nums">
                  {usage.used.video} / {usage.limits.video}
                </p>
              </div>
            </div>
          ) : (
            <p className="text-slate-500">{isUr ? 'لوڈ ہو رہا ہے...' : 'Loading usage...'}</p>
          )}
          <div className="mt-2.5 pt-2 border-t border-slate-200 dark:border-slate-700 space-y-1 text-[10px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-600 dark:text-slate-300">
                {isUr ? 'ٹیکسٹ چیٹ (Groq)' : 'Text Chat (Groq)'}
              </span>
              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                {isUr ? 'مفت (Free Tier)' : 'Free Tier'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-600 dark:text-slate-300">
                {isUr ? 'تصویر (z-image-turbo 640px)' : 'Image (z-image-turbo 640px)'}
              </span>
              <span className="font-medium text-amber-700 dark:text-amber-400">
                {isUr
                  ? `~${creditsInfo?.estimatedImageCredits ?? 5} کریڈٹس فی تصویر`
                  : `~${creditsInfo?.estimatedImageCredits ?? 5} credits / image`}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-600 dark:text-slate-300">
                {isUr ? 'ویڈیو (ltx-2.5 480p)' : 'Video (ltx-2.5 480p)'}
              </span>
              <span className="font-medium text-amber-700 dark:text-amber-400">
                {isUr
                  ? `~${creditsInfo?.estimatedVideo4sCredits ?? 96} (4s) / ~${creditsInfo?.estimatedVideo5sCredits ?? 120} (5s) کریڈٹس`
                  : `~${creditsInfo?.estimatedVideo4sCredits ?? 96} (4s) / ~${creditsInfo?.estimatedVideo5sCredits ?? 120} (5s) credits`}
              </span>
            </div>
            {creditsInfo?.configured && typeof creditsInfo.credits === 'number' && (
              <div className="flex items-center justify-between gap-2 pt-1 text-slate-700 dark:text-slate-200">
                <span className="font-semibold">
                  {isUr ? 'Magic Hour موجودہ بیلنس:' : 'Magic Hour Balance:'}
                </span>
                <span className="font-bold tabular-nums">
                  {creditsInfo.credits} {isUr ? 'کریڈٹس' : 'credits'}
                  {creditsInfo.plan ? ` · ${creditsInfo.plan}` : ''}
                </span>
              </div>
            )}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-slate-500">
            {aiConfig && (
              <span>
                {isUr ? 'ماڈلز:' : 'Models:'} {aiConfig.models.text} · {aiConfig.models.image} · {aiConfig.models.video}
              </span>
            )}
            <span>
              {aiConfig?.magicHourConfigured
                ? isUr
                  ? 'آٹومیٹک بلنگ یا کریڈٹ خریداری کبھی فعال نہیں کی جاتی۔'
                  : 'Automatic billing and credit purchases are never enabled.'
                : isUr
                  ? 'تصویر اور ویڈیو جنریشن کے لیے MAGIC_HOUR_API_KEY درکار ہے۔'
                  : 'Image and video generation require MAGIC_HOUR_API_KEY on the server.'}
            </span>
          </div>
          {usage?.ownerSummary && (
            <div className="mt-2 pt-2 border-t border-slate-200 dark:border-slate-700 text-[10px] text-emerald-700 dark:text-emerald-400">
              Owner Summary — Total: {usage.ownerSummary.totalRequests} · Text: {usage.ownerSummary.totalText} · Images:{' '}
              {usage.ownerSummary.totalImages} · Videos: {usage.ownerSummary.totalVideos} · Failed: {usage.ownerSummary.totalFailed}
            </div>
          )}
        </div>
      )}

      {/* History Drawer Overlay inside Chat Pane */}
      {showHistory && (
        <div className="absolute inset-x-0 top-[61px] bottom-0 z-30 bg-black/25 flex justify-end">
          <div className="w-full max-w-xs h-full bg-white dark:bg-[#111B21] border-s border-slate-200 dark:border-slate-800 flex flex-col shadow-xl">
            <div className="p-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
              <span className="font-bold text-sm text-slate-900 dark:text-white">
                {isUr ? 'AI چیٹ ہسٹری' : 'AI Conversations'}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => void handleNewChat()}
                  className="px-2 py-1 rounded-lg bg-emerald-600 text-white text-[11px] font-semibold flex items-center gap-1"
                >
                  <Plus className="w-3 h-3" />
                  <span>{isUr ? 'نئی' : 'New'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowHistory(false)}
                  className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <div className="p-2.5 border-b border-slate-100 dark:border-slate-800">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute start-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={historySearch}
                  onChange={(e) => setHistorySearch(e.target.value)}
                  placeholder={isUr ? 'پرانی چیٹس تلاش کریں...' : 'Search conversations...'}
                  className="w-full ps-8 pe-3 py-1.5 rounded-lg bg-slate-100 dark:bg-slate-800 text-xs outline-none"
                />
              </div>
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {filteredConversations.length === 0 ? (
                <p className="p-5 text-center text-xs text-slate-500">
                  {isUr ? 'کوئی محفوظ AI گفتگو نہیں ملی۔' : 'No saved AI conversations yet.'}
                </p>
              ) : (
                filteredConversations.map((c) => (
                  <div
                    key={c.convId}
                    className={`p-3 flex items-center gap-2 ${
                      c.convId === activeConvId ? 'bg-emerald-50 dark:bg-emerald-950/40' : 'hover:bg-slate-50 dark:hover:bg-slate-900'
                    }`}
                  >
                    {editingConvId === c.convId ? (
                      <form
                        className="flex-1 flex items-center gap-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleRenameSubmit(c.convId);
                        }}
                      >
                        <input
                          autoFocus
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          className="flex-1 px-2 py-1 text-xs rounded border border-emerald-500 bg-white dark:bg-slate-900 outline-none"
                        />
                        <button type="submit" className="p-1 text-emerald-600">
                          <Check className="w-3.5 h-3.5" />
                        </button>
                      </form>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveConvId(c.convId);
                          setShowHistory(false);
                        }}
                        className="flex-1 text-start min-w-0"
                      >
                        <p className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                          {c.title}
                        </p>
                        <p className="text-[11px] text-slate-500 truncate mt-0.5">
                          {c.lastMessagePreview || (isUr ? 'خالی گفتگو' : 'Empty conversation')}
                        </p>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setEditingConvId(c.convId);
                        setRenameDraft(c.title);
                      }}
                      className="p-1 text-slate-400 hover:text-emerald-600"
                      title={isUr ? 'نام بدلیں' : 'Rename'}
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteConv(c.convId)}
                      className="p-1 text-slate-400 hover:text-rose-600"
                      title={isUr ? 'حذف کریں' : 'Delete'}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Error Notice Banner */}
      {bannerError && (
        <div className="px-3 py-2 bg-rose-50 dark:bg-rose-950/40 border-b border-rose-200 dark:border-rose-900 flex items-start justify-between gap-2 text-xs text-rose-700 dark:text-rose-300 z-10">
          <div className="flex items-start gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="break-words">{bannerError}</span>
          </div>
          <button type="button" onClick={() => setBannerError('')} className="shrink-0">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Messages Region */}
      <div className="flex-1 overflow-y-auto px-3 sm:px-5 py-4 space-y-3">
        {loadingMsgs ? (
          <div className="flex justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
          </div>
        ) : messages.length === 0 && !streamingMsgId ? (
          <div className="max-w-md mx-auto py-8 text-center space-y-4">
            <img
              src={WAQAS_AI_CONTACT_AVATAR}
              alt={WAQAS_AI_NAME}
              className="w-16 h-16 rounded-full mx-auto object-cover ring-4 ring-emerald-500/20 shadow-sm"
            />
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center justify-center gap-1.5">
                {WAQAS_AI_NAME}
                <BadgeCheck className="w-4 h-4 text-emerald-600" />
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400 mt-1">
                {isUr
                  ? 'ایک ہی چیٹ میں اردو/انگریزی سوالات، ریئل AI تصاویر، اور سنیماٹک ویڈیوز بنائیں۔'
                  : 'Ask questions in Urdu or English, analyze photos & documents, generate real AI images and cinematic videos — all inside this chat.'}
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-start">
              {[
                {
                  label: isUr ? 'AI کیا ہے؟ آسان اردو میں سمجھائیں' : 'Explain AI in simple words',
                  prompt: isUr ? 'مصنوعی ذہانت کیا ہے؟ آسان اردو میں سمجھائیں۔' : 'What is artificial intelligence? Explain clearly in simple words.',
                  m: 'chat' as AiRequestMode,
                },
                {
                  label: isUr ? 'پاکستانی پہاڑی گاؤں کی تصویر' : 'Realistic mountain landscape',
                  prompt: isUr
                    ? 'خوبصورت پاکستانی پہاڑی گاؤں کی حقیقی تصویر بنائیں۔'
                    : 'Generate a realistic picture of a beautiful mountain landscape in northern Pakistan at golden hour.',
                  m: 'image' as AiRequestMode,
                },
                {
                  label: isUr ? 'پروفیشنل ای میل لکھوائیں' : 'Write a professional email',
                  prompt: isUr
                    ? 'کلائنٹ کو پروجیکٹ کی پیش رفت بتانے کے لیے پروفیشنل ای میل لکھیں۔'
                    : 'Write a short, polite business email updating a client on project progress.',
                  m: 'chat' as AiRequestMode,
                },
                {
                  label: isUr ? 'پارک میں چلنے کی سنیماٹک ویڈیو' : 'Cinematic park video',
                  prompt: isUr
                    ? 'خوبصورت پارک میں چلتے ہوئے انسان کی حقیقت پسندانہ سنیماٹک ویڈیو بنائیں۔'
                    : 'Create a realistic cinematic video of a person walking peacefully in a sunlit green park.',
                  m: 'video' as AiRequestMode,
                },
              ].map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  onClick={() => void handleSend(starter.prompt, starter.m)}
                  className="p-3 rounded-xl bg-white dark:bg-[#202C33] border border-emerald-200/70 dark:border-slate-700 hover:border-emerald-500 text-xs font-medium text-slate-800 dark:text-slate-100 transition-colors"
                >
                  {starter.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            const isUser = msg.role === 'user';
            const mediaInfo = msg.mediaFilename ? mediaUrlCache[msg.mediaFilename] : undefined;
            const isVideoActive =
              msg.type === 'video' &&
              (msg.jobStatus === 'queued' || msg.jobStatus === 'submitting' || msg.jobStatus === 'processing');

            return (
              <div key={msg.id} className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`max-w-[88%] sm:max-w-[78%] rounded-2xl px-3.5 py-2.5 shadow-sm ${
                    isUser
                      ? 'bg-[#D9FDD3] dark:bg-[#005C4B] text-slate-900 dark:text-white rounded-te-sm'
                      : 'bg-white dark:bg-[#202C33] text-slate-900 dark:text-slate-100 rounded-ts-sm'
                  }`}
                >
                  {/* User uploaded attachment preview */}
                  {isUser && msg.mediaFilename && (
                    <div className="mb-2">
                      {msg.type === 'image' && mediaInfo?.url ? (
                        <img
                          src={mediaInfo.url}
                          alt={msg.mediaName || 'Uploaded image'}
                          className="max-h-56 rounded-xl object-cover cursor-pointer"
                          onClick={() => {
                            setLightboxUrl(mediaInfo.url);
                            setLightboxFilename(msg.mediaFilename || null);
                          }}
                        />
                      ) : (
                        <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-black/5 dark:bg-white/10 text-xs">
                          <FileText className="w-4 h-4 text-emerald-700 dark:text-emerald-300 shrink-0" />
                          <span className="truncate">{msg.mediaName || msg.mediaFilename}</span>
                          {msg.mediaSize ? (
                            <span className="text-[10px] opacity-70 shrink-0">{formatBytes(msg.mediaSize)}</span>
                          ) : null}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Assistant generated image */}
                  {!isUser && msg.type === 'image' && (
                    <div className="space-y-2">
                      {mediaInfo?.url ? (
                        <img
                          src={mediaInfo.url}
                          alt={msg.text || 'Generated AI image'}
                          className="w-full max-w-sm rounded-xl object-cover cursor-pointer border border-slate-200/60 dark:border-slate-700"
                          onClick={() => {
                            setLightboxUrl(mediaInfo.url);
                            setLightboxFilename(msg.mediaFilename || null);
                          }}
                        />
                      ) : (
                        <div className="w-60 h-44 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
                          <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
                        </div>
                      )}
                      {msg.text && (
                        <p dir={hasUrduScript(msg.text) ? 'rtl' : 'ltr'} className="text-xs text-slate-600 dark:text-slate-300">
                          {msg.text}
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {msg.mediaFilename && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleDownloadMedia(msg.mediaFilename!, `waqas_ai_${msg.id}.png`)}
                              className="px-2 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 text-[11px] font-medium inline-flex items-center gap-1"
                            >
                              <Download className="w-3 h-3" />
                              {isUr ? 'ڈاؤن لوڈ' : 'Download'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handlePreloadEditImage(msg)}
                              className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-medium inline-flex items-center gap-1"
                            >
                              <Wand2 className="w-3 h-3" />
                              {isUr ? 'ایڈٹ' : 'Edit'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleAnimateImage(msg)}
                              className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-medium inline-flex items-center gap-1"
                            >
                              <Film className="w-3 h-3" />
                              {isUr ? 'ویڈیو بنائیں' : 'Animate'}
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleRegenerate(msg)}
                          className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-medium inline-flex items-center gap-1"
                        >
                          <RefreshCw className="w-3 h-3" />
                          {isUr ? 'دوبارہ' : 'Regenerate'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setShareMsg(msg)}
                          className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-medium inline-flex items-center gap-1"
                        >
                          <Forward className="w-3 h-3" />
                          {isUr ? 'شیئر' : 'Share'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Assistant generated video / real provider job card */}
                  {!isUser && msg.type === 'video' && (
                    <div className="space-y-2 min-w-[240px]">
                      {isVideoActive ? (
                        <div className="p-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              {msg.jobStatus === 'queued'
                                ? isUr
                                  ? 'قطار میں (Queued)'
                                  : 'Queued'
                                : msg.jobStatus === 'submitting'
                                  ? isUr
                                    ? 'پرووائیڈر کو بھیجا جا رہا ہے...'
                                    : 'Submitting to provider...'
                                  : isUr
                                    ? 'حقیقی ویڈیو بن رہی ہے...'
                                    : 'Processing on video provider...'}
                            </span>
                            <span className="text-[11px] font-mono text-slate-500 tabular-nums">
                              {formatElapsed(msg.createdAtMs || nowTick, nowTick)}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-600 dark:text-slate-300 line-clamp-2">{msg.text}</p>
                          <div className="flex items-center justify-between text-[10px] text-slate-500">
                            <span>
                              {msg.aspectRatio || '16:9'} · {msg.duration || '6s'} · {msg.resolution || '720p'} · {msg.model || 'veo-3.1-fast-generate-preview'}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleCancelVideoJob(msg)}
                              className="px-2 py-0.5 rounded bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 font-semibold"
                            >
                              {isUr ? 'منسوخ' : 'Cancel'}
                            </button>
                          </div>
                        </div>
                      ) : msg.jobStatus === 'failed' || msg.jobStatus === 'cancelled' ? (
                        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 space-y-2">
                          <div className="flex items-start gap-2 text-xs text-rose-700 dark:text-rose-300">
                            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                            <span>{msg.error || (msg.jobStatus === 'cancelled' ? 'Cancelled.' : 'Video generation failed.')}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleRegenerate(msg)}
                            className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-[11px] font-semibold inline-flex items-center gap-1"
                          >
                            <RefreshCw className="w-3 h-3" />
                            {isUr ? 'دوبارہ کوشش کریں' : 'Retry Video'}
                          </button>
                        </div>
                      ) : mediaInfo?.url ? (
                        <div className="space-y-2">
                          <video
                            src={mediaInfo.url}
                            controls
                            playsInline
                            preload="metadata"
                            className="w-full max-w-sm rounded-xl bg-black"
                          />
                          <p dir={hasUrduScript(msg.text) ? 'rtl' : 'ltr'} className="text-xs text-slate-600 dark:text-slate-300">
                            {msg.text}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {msg.mediaFilename && (
                              <button
                                type="button"
                                onClick={() => void handleDownloadMedia(msg.mediaFilename!, `waqas_ai_${msg.id}.mp4`)}
                                className="px-2 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 text-[11px] font-medium inline-flex items-center gap-1"
                              >
                                <Download className="w-3 h-3" />
                                {isUr ? 'MP4 ڈاؤن لوڈ' : 'Download MP4'}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setShareMsg(msg)}
                              className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-medium inline-flex items-center gap-1"
                            >
                              <Forward className="w-3 h-3" />
                              {isUr ? 'شیئر' : 'Share'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRegenerate(msg)}
                              className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-medium inline-flex items-center gap-1"
                            >
                              <RefreshCw className="w-3 h-3" />
                              {isUr ? 'دوبارہ' : 'Regenerate'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="w-60 h-36 rounded-xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
                          <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Text or error bubble */}
                  {(isUser || msg.type === 'text') && (
                    <>
                      {msg.error && !msg.text ? (
                        <div className="space-y-1.5 text-xs text-rose-700 dark:text-rose-300">
                          <div className="flex items-start gap-2">
                            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                            <div className="space-y-1">
                              <span>{msg.error}</span>
                              {msg.error.toLowerCase().includes('invalid or expired authentication token') && (
                                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                                  {isUr
                                    ? 'پرانا سیشن ایرر (آتھینٹیکیشن بگ ٹھیک کر دیا گیا ہے) — اسے ہٹانے کے لیے نیچے "ہٹائیں" دبائیں۔'
                                    : 'Old error from before the auth fix. Tap Dismiss to remove it.'}
                                </p>
                              )}
                            </div>
                          </div>
                          {activeConv && (
                            <button
                              type="button"
                              onClick={() => void deleteAiMessageOnly(myProfile.uid, activeConv.convId, msg)}
                              className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 underline hover:text-rose-600"
                            >
                              {isUr ? 'یہ پرانا ایرر ہٹائیں' : 'Dismiss'}
                            </button>
                          )}
                        </div>
                      ) : isUser ? (
                        msg.text ? (
                          <p
                            dir={hasUrduScript(msg.text) ? 'rtl' : 'ltr'}
                            className="text-[13.5px] leading-relaxed whitespace-pre-wrap break-words"
                          >
                            {msg.text}
                          </p>
                        ) : null
                      ) : (
                        <SafeAiMarkdown text={msg.text} />
                      )}

                      {!isUser && !msg.error && (
                        <div className="flex flex-wrap items-center gap-1.5 mt-2 pt-1.5 border-t border-slate-100 dark:border-slate-800">
                          <button
                            type="button"
                            onClick={() => void handleCopyText(msg.id, msg.text)}
                            className="px-2 py-0.5 rounded text-[11px] text-slate-500 hover:text-emerald-700 inline-flex items-center gap-1"
                          >
                            {copiedId === msg.id ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                            {copiedId === msg.id ? (isUr ? 'کاپی ہو گیا' : 'Copied') : isUr ? 'کاپی' : 'Copy'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSpeak(msg)}
                            className="px-2 py-0.5 rounded text-[11px] text-slate-500 hover:text-emerald-700 inline-flex items-center gap-1"
                          >
                            {speakingMsgId === msg.id ? (
                              <VolumeX className="w-3 h-3 text-emerald-600" />
                            ) : (
                              <Volume2 className="w-3 h-3" />
                            )}
                            {speakingMsgId === msg.id ? (isUr ? 'بند' : 'Stop') : isUr ? 'سنیں' : 'Listen'}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleRegenerate(msg)}
                            className="px-2 py-0.5 rounded text-[11px] text-slate-500 hover:text-emerald-700 inline-flex items-center gap-1"
                          >
                            <RefreshCw className="w-3 h-3" />
                            {isUr ? 'دوبارہ' : 'Regenerate'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setShareMsg(msg)}
                            className="px-2 py-0.5 rounded text-[11px] text-slate-500 hover:text-emerald-700 inline-flex items-center gap-1"
                          >
                            <Forward className="w-3 h-3" />
                            {isUr ? 'شیئر' : 'Share'}
                          </button>
                        </div>
                      )}
                    </>
                  )}

                  {/* Footer timestamp + optional delete */}
                  <div className="flex items-center justify-end gap-2 mt-1">
                    {msg.model && !isUser && (
                      <span className="text-[9px] text-slate-400 truncate max-w-[140px]">{msg.model}</span>
                    )}
                    <span className="text-[10px] text-slate-400 tabular-nums">
                      {formatMsgTime(msg.createdAtMs)}
                    </span>
                    {activeConv && !isVideoActive && (
                      <button
                        type="button"
                        onClick={() => void deleteAiMessageOnly(myProfile.uid, activeConv.convId, msg)}
                        className="text-slate-300 hover:text-rose-500"
                        title={isUr ? 'پیغام حذف کریں' : 'Delete message'}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}

        {/* Active streaming bubble */}
        {streamingMsgId && (
          <div className="flex justify-start">
            <div className="max-w-[88%] sm:max-w-[78%] rounded-2xl rounded-ts-sm px-3.5 py-2.5 bg-white dark:bg-[#202C33] text-slate-900 dark:text-slate-100 shadow-sm">
              {streamingText ? (
                <SafeAiMarkdown text={streamingText} streaming />
              ) : (
                <div className="flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-400 py-0.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>{activePhase || (isUr ? 'سوچ رہا ہوں...' : 'Thinking...')}</span>
                </div>
              )}
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Mode Options Strip (Only shown when Image or Video shortcut is active) */}
      {(mode === 'image' || mode === 'video') && (
        <div className="px-3 py-2 bg-emerald-50/90 dark:bg-[#182229] border-t border-emerald-200/70 dark:border-slate-800 flex flex-wrap items-center gap-2 text-[11px]">
          <span className="font-semibold text-emerald-800 dark:text-emerald-300 inline-flex items-center gap-1">
            {mode === 'image' ? <ImageIcon className="w-3.5 h-3.5" /> : <Film className="w-3.5 h-3.5" />}
            {mode === 'image'
              ? isUr
                ? 'تصویر موڈ'
                : 'Image Mode'
              : isUr
                ? 'ویڈیو موڈ'
                : 'Video Mode'}
          </span>

          {mode === 'image' ? (
            <>
              <select
                value={imageAspect}
                onChange={(e) => setImageAspect(e.target.value)}
                className="px-2 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px]"
              >
                {['1:1', '3:4', '4:3', '9:16', '16:9'].map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
              <select
                value={imageStyle}
                onChange={(e) => setImageStyle(e.target.value)}
                className="px-2 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px]"
              >
                {IMAGE_STYLES.map((s) => (
                  <option key={s.id} value={s.id}>
                    {isUr ? s.labelUr : s.labelEn}
                  </option>
                ))}
              </select>
              <label className="inline-flex items-center gap-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={imageHq}
                  onChange={(e) => setImageHq(e.target.checked)}
                  className="accent-emerald-600"
                />
                <span>{isUr ? 'HD (2K)' : 'HD (2K)'}</span>
              </label>
            </>
          ) : (
            <>
              <select
                value={videoAspect}
                onChange={(e) => setVideoAspect(e.target.value as '16:9' | '9:16' | '1:1')}
                className="px-2 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px]"
              >
                <option value="16:9">16:9</option>
                <option value="9:16">9:16</option>
                <option value="1:1">1:1</option>
              </select>
              <select
                value={videoDuration}
                onChange={(e) => setVideoDuration(e.target.value)}
                className="px-2 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px]"
              >
                {['4s', '6s', '8s', '10s'].map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
              <select
                value={videoResolution}
                onChange={(e) => setVideoResolution(e.target.value as '360p' | '720p' | '1080p')}
                className="px-2 py-1 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px]"
              >
                <option value="360p">360p</option>
                <option value="720p">720p</option>
                <option value="1080p">1080p</option>
              </select>
            </>
          )}

          <button
            type="button"
            onClick={() => setMode('auto')}
            className="ms-auto text-slate-500 hover:text-slate-800 dark:hover:text-white inline-flex items-center gap-0.5"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Pending Attachments Draft Row */}
      {(attachments.length > 0 || uploading) && (
        <div className="px-3 py-2 bg-white dark:bg-[#202C33] border-t border-slate-200 dark:border-slate-800 flex items-center gap-2 overflow-x-auto">
          {attachments.map((att) => (
            <div
              key={att.filename}
              className="relative flex items-center gap-2 px-2 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 shrink-0 text-xs"
            >
              {att.kind === 'image' && att.previewUrl ? (
                <img src={att.previewUrl} alt={att.mediaName} className="w-9 h-9 rounded-lg object-cover" />
              ) : (
                <FileText className="w-5 h-5 text-emerald-600" />
              )}
              <span className="max-w-[120px] truncate">{att.mediaName}</span>
              <button
                type="button"
                onClick={() => setAttachments((prev) => prev.filter((x) => x.filename !== att.filename))}
                className="p-0.5 rounded-full bg-slate-200 dark:bg-slate-700 hover:bg-rose-500 hover:text-white"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
          {uploading && (
            <div className="flex items-center gap-1.5 text-xs text-emerald-700 px-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>{isUr ? 'اپ لوڈ ہو رہا ہے...' : 'Uploading...'}</span>
            </div>
          )}
        </div>
      )}

      {/* Composer Bar — Matches WAQAS CHAT native layout */}
      <footer className="px-2.5 sm:px-3 py-2 bg-[#F0F2F5] dark:bg-[#202C33] border-t border-slate-200 dark:border-slate-800 flex items-end gap-2 relative shrink-0">
        {/* Attachment & Shortcuts Popup */}
        {showAttachMenu && (
          <div className="absolute bottom-14 start-3 z-30 w-52 rounded-2xl bg-white dark:bg-[#233138] shadow-xl border border-slate-200 dark:border-slate-700 p-1.5 space-y-0.5 text-xs">
            <button
              type="button"
              onClick={() => handlePickFiles('image/jpeg,image/png,image/webp,image/gif')}
              className="w-full px-3 py-2 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 flex items-center gap-2.5 text-start"
            >
              <ImageIcon className="w-4 h-4 text-emerald-600" />
              <span>{isUr ? 'تصویر اپ لوڈ کریں' : 'Upload Image'}</span>
            </button>
            <button
              type="button"
              onClick={() => handlePickFiles('application/pdf,.txt,.md,.csv,.json,audio/*')}
              className="w-full px-3 py-2 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 flex items-center gap-2.5 text-start"
            >
              <FileText className="w-4 h-4 text-emerald-600" />
              <span>{isUr ? 'دستاویز / آڈیو' : 'Upload Document / Audio'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('image');
                setShowAttachMenu(false);
                textareaRef.current?.focus();
              }}
              className="w-full px-3 py-2 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 flex items-center gap-2.5 text-start"
            >
              <Wand2 className="w-4 h-4 text-emerald-600" />
              <span>{isUr ? 'AI تصویر بنائیں' : 'Generate Image'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('video');
                setShowAttachMenu(false);
                textareaRef.current?.focus();
              }}
              className="w-full px-3 py-2 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 flex items-center gap-2.5 text-start"
            >
              <Film className="w-4 h-4 text-emerald-600" />
              <span>{isUr ? 'AI ویڈیو بنائیں' : 'Generate Video'}</span>
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={() => setShowAttachMenu((v) => !v)}
          className="w-10 h-10 rounded-full hover:bg-slate-200 dark:hover:bg-slate-700 flex items-center justify-center text-slate-600 dark:text-slate-300 shrink-0"
          title={isUr ? 'فائل اور AI آپشنز' : 'Attachments & AI Tools'}
        >
          <Paperclip className="w-5 h-5" />
        </button>

        <div className="flex-1 bg-white dark:bg-[#2A3942] rounded-2xl px-3.5 py-2 flex items-end gap-2 shadow-sm">
          <textarea
            ref={textareaRef}
            rows={1}
            dir={inputIsRtl ? 'rtl' : 'ltr'}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              e.target.style.height = 'auto';
              e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={
              mode === 'image'
                ? isUr
                  ? 'کیسی تصویر بنانی ہے لکھیں...'
                  : 'Describe the image to generate or edit...'
                : mode === 'video'
                  ? isUr
                    ? 'کیسی ویڈیو بنانی ہے لکھیں...'
                    : 'Describe the video scene to generate...'
                  : isUr
                    ? 'WAQAS AI سے پوچھیں، تصویر یا ویڈیو بنوائیں...'
                    : 'Ask WAQAS AI, or create an image / video...'
            }
            className="w-full resize-none bg-transparent text-[13.5px] leading-snug text-slate-900 dark:text-white placeholder:text-slate-400 outline-none max-h-[120px]"
          />
          <button
            type="button"
            onClick={() => void handleToggleVoiceInput()}
            disabled={transcribing}
            className={`p-1 rounded-full shrink-0 transition-colors ${
              recording
                ? 'bg-rose-600 text-white animate-pulse'
                : 'text-slate-500 hover:text-emerald-600'
            }`}
            title={isUr ? 'آواز سے لکھیں' : 'Voice input'}
          >
            {transcribing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Mic className="w-4 h-4" />}
          </button>
        </div>

        {activePhase ? (
          <button
            type="button"
            onClick={stopGenerating}
            className="w-10 h-10 rounded-full bg-rose-600 hover:bg-rose-700 text-white flex items-center justify-center shrink-0 shadow-sm"
            title={isUr ? 'روکیں' : 'Stop generating'}
          >
            <Square className="w-4 h-4 fill-current" />
          </button>
        ) : (
          <button
            type="button"
            disabled={uploading || (!input.trim() && attachments.length === 0)}
            onClick={() => void handleSend()}
            className="w-10 h-10 rounded-full bg-[#00A884] hover:bg-[#008F72] disabled:opacity-45 text-white flex items-center justify-center shrink-0 shadow-sm transition-opacity"
            title={isUr ? 'بھیجیں' : 'Send'}
          >
            <Send className="w-4 h-4" />
          </button>
        )}
      </footer>

      {/* Image Lightbox */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 z-50 bg-black/90 flex flex-col items-center justify-center p-4"
          onClick={() => setLightboxUrl(null)}
        >
          <div className="flex items-center gap-3 self-end mb-3">
            {lightboxFilename && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void handleDownloadMedia(lightboxFilename, `waqas_ai_${Date.now()}.png`);
                }}
                className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <Download className="w-4 h-4" />
                {isUr ? 'اصل تصویر ڈاؤن لوڈ' : 'Download Original'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setLightboxUrl(null)}
              className="p-2 rounded-full bg-white/10 text-white"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <img
            src={lightboxUrl}
            alt="Preview"
            className="max-w-full max-h-[85vh] rounded-xl object-contain"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}

      {/* Share AI output into existing WAQAS CHAT conversation */}
      {shareMsg && (
        <div
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
          onClick={() => setShareMsg(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                {isUr ? 'WAQAS CHAT میں شیئر کریں' : 'Share via WAQAS CHAT'}
              </h3>
              <button type="button" onClick={() => setShareMsg(null)} className="text-slate-400">
                <X className="w-4 h-4" />
              </button>
            </div>
            {shareNotice && (
              <p className="px-4 py-2 text-xs text-rose-600 bg-rose-50 dark:bg-rose-950/30">{shareNotice}</p>
            )}
            <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {allInboxEntries.length === 0 ? (
                <p className="p-6 text-center text-xs text-slate-500">
                  {isUr ? 'شیئر کرنے کے لیے کوئی چیٹ موجود نہیں۔' : 'No WAQAS CHAT conversations available yet.'}
                </p>
              ) : (
                allInboxEntries.map((entry) => (
                  <button
                    key={entry.convId}
                    type="button"
                    disabled={sharingConvId === entry.convId}
                    onClick={() => void handleShareToChat(entry)}
                    className="w-full px-4 py-3 flex items-center justify-between gap-2 hover:bg-emerald-50 dark:hover:bg-slate-800 text-start"
                  >
                    <span className="text-xs font-semibold truncate">{entry.title}</span>
                    {sharingConvId === entry.convId ? (
                      <Loader2 className="w-4 h-4 animate-spin text-emerald-600 shrink-0" />
                    ) : (
                      <Send className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    )}
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
