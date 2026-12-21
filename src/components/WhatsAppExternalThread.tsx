import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCheck,
  Clock,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  MessageCircle,
  Mic,
  MoreVertical,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  Trash2,
  X,
} from 'lucide-react';
import type { Language } from '../types/chat';
import type {
  WhatsAppConversation,
  WhatsAppMessage,
  WhatsAppTemplateSummary,
} from '../types/whatsapp';
import {
  fetchWhatsAppMediaBlobUrl,
  fetchWhatsAppMessages,
  fetchWhatsAppStatus,
  fetchWhatsAppTemplates,
  markWhatsAppConversationRead,
  sendWhatsAppBusinessMedia,
  sendWhatsAppBusinessTemplate,
  sendWhatsAppBusinessText,
  unlinkExternalWhatsAppContact,
} from '../lib/whatsappService';
import { getRemaining24hWindowLabel } from '../lib/whatsappUtils';

const BusinessMediaPreview: React.FC<{ msg: WhatsAppMessage }> = ({ msg }) => {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!msg.mediaId) return;
    let active = true;
    let created: string | null = null;
    fetchWhatsAppMediaBlobUrl(msg.mediaId)
      .then((url) => {
        if (!active) {
          URL.revokeObjectURL(url);
          return;
        }
        created = url;
        setBlobUrl(url);
      })
      .catch(() => {
        if (active) setError(true);
      });
    return () => {
      active = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [msg.mediaId]);

  if (!msg.mediaId) return null;
  if (error) {
    return (
      <div className="text-[11px] opacity-80 italic flex items-center gap-1 py-1">
        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
        <span>Media unavailable from Meta</span>
      </div>
    );
  }
  if (!blobUrl) {
    return (
      <div className="py-2 flex items-center gap-1.5 text-[11px] opacity-75">
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
        <span>Loading media...</span>
      </div>
    );
  }
  if (msg.type === 'image') {
    return (
      <img
        src={blobUrl}
        alt={msg.mediaName || 'WhatsApp photo'}
        className="rounded-xl max-h-64 max-w-full object-cover mb-1"
      />
    );
  }
  if (msg.type === 'video') {
    return (
      <video
        src={blobUrl}
        controls
        playsInline
        className="rounded-xl max-h-64 max-w-full mb-1"
      />
    );
  }
  if (msg.type === 'audio') {
    return <audio src={blobUrl} controls className="w-full max-w-[240px] mb-1" />;
  }
  return (
    <a
      href={blobUrl}
      download={msg.mediaName || 'whatsapp-document'}
      className="flex items-center gap-2 px-3 py-2 rounded-xl bg-black/10 dark:bg-white/10 text-xs font-medium mb-1 hover:underline"
    >
      <FileText className="w-4 h-4 shrink-0" />
      <span className="truncate">{msg.mediaName || 'Download document'}</span>
      <Download className="w-3.5 h-3.5 shrink-0 ms-auto" />
    </a>
  );
};

interface WhatsAppExternalThreadProps {
  conversation: WhatsAppConversation;
  language: Language;
  refreshTrigger?: number;
  onBack: () => void;
  onConversationUpdated?: () => void;
  onUnlinked?: () => void;
  onOpenSettings?: () => void;
}

export const WhatsAppExternalThread: React.FC<WhatsAppExternalThreadProps> = ({
  conversation,
  language,
  refreshTrigger = 0,
  onBack,
  onConversationUpdated,
  onUnlinked,
  onOpenSettings,
}) => {
  const isUr = language === 'ur';
  const [messages, setMessages] = useState<WhatsAppMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [apiConfigured, setApiConfigured] = useState<boolean | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [showMenu, setShowMenu] = useState(false);

  const [showTemplateModal, setShowTemplateModal] = useState(false);
  const [templates, setTemplates] = useState<WhatsAppTemplateSummary[]>([]);
  const [tplName, setTplName] = useState('');
  const [tplLang, setTplLang] = useState('en_US');
  const [tplParams, setTplParams] = useState('');
  const [tplLoading, setTplLoading] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [fileAccept, setFileAccept] = useState('image/*,video/*,audio/*,.pdf,.doc,.docx,.txt');
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const onConversationUpdatedRef = useRef(onConversationUpdated);
  onConversationUpdatedRef.current = onConversationUpdated;
  const hasUnreadRef = useRef(conversation.unreadCount > 0);
  hasUnreadRef.current = conversation.unreadCount > 0;
  const loadedWaIdRef = useRef<string | null>(null);

  const loadMessages = useCallback(async (opts?: { silent?: boolean }) => {
    const isSilent = Boolean(opts?.silent);
    if (!isSilent) {
      setError('');
      setLoading(true);
    }
    try {
      const [list, st] = await Promise.all([
        fetchWhatsAppMessages(conversation.waId),
        fetchWhatsAppStatus().catch(() => null),
      ]);
      setMessages(list);
      if (st) {
        setApiConfigured(
          Boolean(st.configured && st.accessTokenConfigured && st.phoneNumberIdConfigured)
        );
      }
      if (hasUnreadRef.current) {
        await markWhatsAppConversationRead(conversation.waId);
        onConversationUpdatedRef.current?.();
      }
    } catch (err) {
      if (!isSilent) {
        setError(err instanceof Error ? err.message : 'Unable to load WhatsApp messages.');
      }
    } finally {
      if (!isSilent) {
        setLoading(false);
      }
    }
  }, [conversation.waId]);

  useEffect(() => {
    const isNewConv = loadedWaIdRef.current !== conversation.waId;
    loadedWaIdRef.current = conversation.waId;
    void loadMessages({ silent: !isNewConv });
  }, [loadMessages, conversation.waId, refreshTrigger]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  const windowRemainingLabel = getRemaining24hWindowLabel(conversation.lastIncomingAtMs);

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setError('');
    try {
      const res = await sendWhatsAppBusinessText({
        to: conversation.phoneNumber,
        text: trimmed,
        displayName: conversation.displayName,
      });
      if (!res.ok) {
        setError(res.error || (isUr ? 'پیغام نہیں بھیجا جا سکا۔' : 'Message failed to send.'));
        if (res.message) {
          setMessages((prev) =>
            prev.some((m) => m.id === res.message!.id) ? prev : [...prev, res.message!]
          );
        }
        return;
      }
      setDraft('');
      if (res.message) {
        setMessages((prev) =>
          prev.some((m) => m.id === res.message!.id) ? prev : [...prev, res.message!]
        );
      }
      onConversationUpdated?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send message via Meta API.');
    } finally {
      setSending(false);
    }
  };

  const handleRetryFailedMessage = async (msg: WhatsAppMessage) => {
    if (retryingId || sending) return;
    setRetryingId(msg.id);
    setError('');
    try {
      const res =
        msg.type === 'template' && msg.templateName
          ? await sendWhatsAppBusinessTemplate({
              to: conversation.phoneNumber,
              templateName: msg.templateName,
              languageCode: msg.templateLanguage || 'en_US',
              displayName: conversation.displayName,
            })
          : await sendWhatsAppBusinessText({
              to: conversation.phoneNumber,
              text: msg.text,
              displayName: conversation.displayName,
            });
      if (!res.ok) {
        setError(res.error || (isUr ? 'دوبارہ بھیجنا ناکام رہا۔' : 'Retry failed.'));
        if (res.message) {
          setMessages((prev) =>
            prev.some((m) => m.id === res.message!.id) ? prev : [...prev, res.message!]
          );
        }
        return;
      }
      if (res.message) {
        setMessages((prev) => {
          const filtered = prev.filter((m) => m.id !== msg.id);
          return filtered.some((m) => m.id === res.message!.id)
            ? filtered
            : [...filtered, res.message!];
        });
      }
      onConversationUpdatedRef.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Retry failed.');
    } finally {
      setRetryingId(null);
    }
  };

  const triggerAttachPick = (accept: string) => {
    setFileAccept(accept);
    setShowAttachMenu(false);
    window.setTimeout(() => fileInputRef.current?.click(), 0);
  };

  const handleSendMedia = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setSending(true);
    setError('');
    try {
      const res = await sendWhatsAppBusinessMedia({
        to: conversation.phoneNumber,
        file,
        caption: draft.trim() || undefined,
        displayName: conversation.displayName,
      });
      if (!res.ok) {
        setError(res.error || (isUr ? 'میڈیا نہیں بھیجا جا سکا۔' : 'Media failed to send.'));
        if (res.message) {
          setMessages((prev) =>
            prev.some((m) => m.id === res.message!.id) ? prev : [...prev, res.message!]
          );
        }
        return;
      }
      setDraft('');
      if (res.message) {
        setMessages((prev) =>
          prev.some((m) => m.id === res.message!.id) ? prev : [...prev, res.message!]
        );
      }
      onConversationUpdatedRef.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send media via Meta API.');
    } finally {
      setSending(false);
    }
  };

  const openTemplates = async () => {
    setShowTemplateModal(true);
    setTplLoading(true);
    try {
      const res = await fetchWhatsAppTemplates();
      if (res.ok) {
        setTemplates(res.templates);
        if (!tplName && res.templates[0]) {
          setTplName(res.templates[0].name);
          setTplLang(res.templates[0].language);
        }
      }
    } finally {
      setTplLoading(false);
    }
  };

  const handleSendTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tplName.trim() || sending) return;
    setSending(true);
    setError('');
    try {
      const bodyParams = tplParams
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await sendWhatsAppBusinessTemplate({
        to: conversation.phoneNumber,
        templateName: tplName,
        languageCode: tplLang,
        bodyParams,
        displayName: conversation.displayName,
      });
      if (!res.ok) {
        setError(res.error || 'Template failed to send.');
        if (res.message) {
          setMessages((prev) =>
            prev.some((m) => m.id === res.message!.id) ? prev : [...prev, res.message!]
          );
        }
        return;
      }
      setShowTemplateModal(false);
      setTplParams('');
      if (res.message) {
        setMessages((prev) =>
          prev.some((m) => m.id === res.message!.id) ? prev : [...prev, res.message!]
        );
      }
      onConversationUpdatedRef.current?.();
    } finally {
      setSending(false);
    }
  };

  const handleUnlink = async () => {
    setShowMenu(false);
    const res = await unlinkExternalWhatsAppContact(conversation.waId);
    if (!res.ok) {
      setError(res.error || 'Could not remove WhatsApp contact link.');
      return;
    }
    onConversationUpdated?.();
    onUnlinked?.();
  };

  const renderStatusTick = (st: WhatsAppMessage['status']) => {
    if (st === 'read') return <CheckCheck className="w-3.5 h-3.5 text-sky-500 dark:text-sky-400" />;
    if (st === 'delivered') return <CheckCheck className="w-3.5 h-3.5 opacity-80" />;
    if (st === 'sent') return <Check className="w-3.5 h-3.5 opacity-80" />;
    if (st === 'failed') return <AlertCircle className="w-3.5 h-3.5 text-rose-500 dark:text-rose-400" />;
    return <Clock className="w-3 h-3 opacity-60" />;
  };

  return (
    <div className="flex-1 flex flex-col min-w-0 h-full bg-[#EFEAE2] dark:bg-[#0B141A]">
      {/* Header matching existing WAQAS CHAT conversation chrome */}
      <header className="px-3 md:px-4 py-2.5 bg-white dark:bg-[#202C33] border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5 shrink-0 z-20">
        <button
          type="button"
          onClick={onBack}
          className="md:hidden p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700"
          aria-label="Back"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="relative w-10 h-10 rounded-full bg-[#00A884] text-white font-bold text-sm flex items-center justify-center shrink-0">
          {conversation.displayName.charAt(0).toUpperCase()}
          <span className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full bg-white dark:bg-[#202C33] flex items-center justify-center">
            <MessageCircle className="w-2.5 h-2.5 text-[#00A884]" />
          </span>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="text-sm font-semibold truncate">{conversation.displayName}</p>
            <span className="px-2 py-0.5 rounded-full bg-[#00A884]/15 text-[#00A884] text-[10px] font-semibold inline-flex items-center gap-1 shrink-0">
              <MessageCircle className="w-3 h-3" />
              <span>{isUr ? 'WhatsApp' : 'WhatsApp'}</span>
            </span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono truncate">
            {conversation.phoneNumber}
            {windowRemainingLabel
              ? ` · 24h: ${windowRemainingLabel}`
              : isUr
                ? ' · Template درکار'
                : ' · Template required'}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadMessages()}
          className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300"
          title={isUr ? 'ریفریش کریں' : 'Refresh'}
          aria-label="Refresh"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>

        <div className="relative">
          <button
            type="button"
            onClick={() => setShowMenu((v) => !v)}
            className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300"
            aria-label="Conversation menu"
          >
            <MoreVertical className="w-4 h-4" />
          </button>
          {showMenu && (
            <div className="absolute right-0 top-full mt-1 w-52 rounded-xl bg-white dark:bg-[#233138] shadow-xl border border-slate-200 dark:border-slate-700 py-1 z-30 text-xs">
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  void openTemplates();
                }}
                className="w-full px-3.5 py-2.5 text-left hover:bg-slate-50 dark:hover:bg-slate-700/60 flex items-center gap-2"
              >
                <MessageCircle className="w-4 h-4 text-[#00A884]" />
                <span>{isUr ? 'منظور شدہ Template بھیجیں' : 'Send Approved Template'}</span>
              </button>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    onOpenSettings();
                  }}
                  className="w-full px-3.5 py-2.5 text-left hover:bg-slate-50 dark:hover:bg-slate-700/60 flex items-center gap-2"
                >
                  <Settings className="w-4 h-4 text-slate-500" />
                  <span>{isUr ? 'WhatsApp API سیٹنگز' : 'WhatsApp API Settings'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleUnlink()}
                className="w-full px-3.5 py-2.5 text-left hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 dark:text-rose-400 flex items-center gap-2"
              >
                <Trash2 className="w-4 h-4" />
                <span>{isUr ? 'رابطہ لنک ہٹائیں' : 'Unlink WhatsApp Contact'}</span>
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Missing Meta Credentials honest notice */}
      {apiConfigured === false && (
        <div className="px-4 py-2 bg-rose-50 dark:bg-rose-950/50 border-b border-rose-200 dark:border-rose-900 text-xs text-rose-800 dark:text-rose-200 flex items-center justify-between gap-2 shrink-0">
          <span className="flex items-center gap-1.5">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>
              {isUr
                ? 'Meta WhatsApp Business API credentials سرور پر سیٹ نہیں ہیں۔ پیغام بھیجنے کے لیے Settings → WhatsApp Connect چیک کریں۔'
                : 'Meta WhatsApp Business API credentials are not configured on the server. No fake messages will be sent.'}
            </span>
          </span>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="px-2.5 py-1 rounded-lg bg-rose-600 text-white text-[11px] font-semibold shrink-0"
            >
              {isUr ? 'سیٹنگز' : 'Settings'}
            </button>
          )}
        </div>
      )}

      {/* 24-hour Meta customer care window banner */}
      {!conversation.windowOpen && (
        <div className="px-4 py-2 bg-amber-50 dark:bg-amber-950/50 border-b border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2 shrink-0">
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              {isUr
                ? '24 گھنٹے کی میعاد ختم یا نئی چیٹ: Meta اصول کے مطابق پہلے منظور شدہ Template بھیجیں۔'
                : '24-hour customer reply window is closed. Send an approved Meta template to start or reopen.'}
            </span>
          </span>
          <button
            type="button"
            onClick={() => void openTemplates()}
            className="px-2.5 py-1 rounded-lg bg-amber-600 text-white text-[11px] font-semibold shrink-0"
          >
            {isUr ? 'Template بھیجیں' : 'Use Template'}
          </button>
        </div>
      )}

      {error && (
        <div className="px-4 py-2 bg-rose-50 dark:bg-rose-950/60 border-b border-rose-200/70 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-200 flex items-center justify-between gap-2 shrink-0">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError('')}
            className="p-0.5 hover:opacity-70 shrink-0"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Message List */}
      <div className="flex-1 overflow-y-auto p-3 md:p-4 space-y-2">
        {loading ? (
          <div className="h-full flex items-center justify-center text-xs text-slate-500 gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{isUr ? 'پیغامات لوڈ ہو رہے ہیں...' : 'Loading WhatsApp conversation...'}</span>
          </div>
        ) : messages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center p-6 text-slate-500 dark:text-slate-400 gap-2">
            <MessageCircle className="w-9 h-9 text-[#00A884]/60" />
            <p className="text-xs font-medium max-w-xs">
              {isUr
                ? 'یہ چیٹ آفیشل Meta WhatsApp Business Cloud API کے ذریعے منسلک ہے۔ گفتگو شروع کرنے کے لیے منظور شدہ Template بھیجیں یا WhatsApp صارف کے پیغام کا انتظار کریں۔'
                : 'Connected via official Meta WhatsApp Business Cloud API. Send an approved template to start, or wait for their WhatsApp reply.'}
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            const isOut = msg.direction === 'outgoing';
            const canRetry =
              isOut &&
              msg.status === 'failed' &&
              (msg.type === 'text' || (msg.type === 'template' && Boolean(msg.templateName)));
            return (
              <div
                key={msg.id}
                className={`flex ${isOut ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[82%] md:max-w-[68%] px-3 py-2 rounded-2xl text-xs shadow-xs ${
                    isOut
                      ? 'bg-[#D9FDD3] dark:bg-[#005C4B] text-slate-900 dark:text-white'
                      : 'bg-white dark:bg-[#202C33] text-slate-900 dark:text-slate-100'
                  }`}
                >
                  {msg.mediaId && <BusinessMediaPreview msg={msg} />}
                  {msg.text && <p className="whitespace-pre-wrap break-words leading-relaxed">{msg.text}</p>}
                  {msg.errorMessage && (
                    <p className="text-[10px] text-rose-600 dark:text-rose-300 mt-1">
                      {msg.errorMessage}
                    </p>
                  )}
                  <div className="mt-1 flex items-center justify-end gap-1.5 text-[10px] opacity-70">
                    {canRetry && (
                      <button
                        type="button"
                        disabled={retryingId === msg.id}
                        onClick={() => void handleRetryFailedMessage(msg)}
                        className="inline-flex items-center gap-0.5 text-rose-600 dark:text-rose-300 font-semibold hover:underline me-auto"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>{retryingId === msg.id ? (isUr ? 'بھیج رہے ہیں...' : 'Retrying...') : isUr ? 'دوبارہ بھیجیں' : 'Retry'}</span>
                      </button>
                    )}
                    <span className="tabular-nums">
                      {new Date(msg.timestampMs).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    {isOut && renderStatusTick(msg.status)}
                  </div>
                </div>
              </div>
            );
          })
        )}
        <div ref={threadEndRef} />
      </div>

      {/* Composer matching existing WAQAS CHAT input bar & attachment picker */}
      <div className="relative px-2.5 md:px-3 py-2.5 bg-white dark:bg-[#202C33] border-t border-slate-200 dark:border-slate-800 shrink-0">
        {showAttachMenu && (
          <div className="absolute bottom-full left-3 mb-2 w-48 rounded-2xl bg-white dark:bg-[#233138] border border-slate-200 dark:border-slate-700 shadow-xl py-1.5 z-30 text-xs">
            <button
              type="button"
              onClick={() => triggerAttachPick('image/*')}
              className="w-full px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-700/60 flex items-center gap-2.5"
            >
              <ImageIcon className="w-4 h-4 text-emerald-600" />
              <span>{isUr ? 'تصویر' : 'Photo'}</span>
            </button>
            <button
              type="button"
              onClick={() => triggerAttachPick('video/*')}
              className="w-full px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-700/60 flex items-center gap-2.5"
            >
              <Film className="w-4 h-4 text-indigo-500" />
              <span>{isUr ? 'ویڈیو' : 'Video'}</span>
            </button>
            <button
              type="button"
              onClick={() => triggerAttachPick('audio/*')}
              className="w-full px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-700/60 flex items-center gap-2.5"
            >
              <Mic className="w-4 h-4 text-amber-500" />
              <span>{isUr ? 'آڈیو فائل' : 'Audio file'}</span>
            </button>
            <button
              type="button"
              onClick={() => triggerAttachPick('.pdf,.doc,.docx,.xls,.xlsx,.txt,application/pdf')}
              className="w-full px-3.5 py-2 text-left hover:bg-slate-50 dark:hover:bg-slate-700/60 flex items-center gap-2.5"
            >
              <FileText className="w-4 h-4 text-sky-500" />
              <span>{isUr ? 'دستاویز / PDF' : 'Document / PDF'}</span>
            </button>
          </div>
        )}

        <form onSubmit={handleSendText} className="flex items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            accept={fileAccept}
            onChange={handleSendMedia}
          />
          <button
            type="button"
            disabled={!conversation.windowOpen || sending}
            onClick={() => setShowAttachMenu((v) => !v)}
            className="p-2.5 rounded-full hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-40"
            title={isUr ? 'تصویر، ویڈیو، آڈیو یا PDF بھیجیں' : 'Attach photo, video, audio or PDF'}
            aria-label="Attach media"
          >
            <Paperclip className="w-5 h-5" />
          </button>
          <input
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            disabled={!conversation.windowOpen || sending}
            placeholder={
              conversation.windowOpen
                ? isUr
                  ? 'پیغام لکھیں (WhatsApp Business API)...'
                  : 'Type a message (WhatsApp Business API)...'
                : isUr
                  ? '24 گھنٹے بعد Template درکار ہے'
                  : 'Use approved template to start or reopen'
            }
            className="flex-1 px-4 py-2.5 rounded-full bg-slate-100 dark:bg-[#2A3942] text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 disabled:opacity-50"
          />
          {!conversation.windowOpen ? (
            <button
              type="button"
              disabled={sending}
              onClick={() => void openTemplates()}
              className="px-3.5 h-10 rounded-full bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white text-xs font-semibold flex items-center gap-1.5 shrink-0"
            >
              <MessageCircle className="w-3.5 h-3.5" />
              <span>{isUr ? 'Template' : 'Template'}</span>
            </button>
          ) : (
            <button
              type="submit"
              disabled={!draft.trim() || sending}
              className="w-10 h-10 rounded-full bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white flex items-center justify-center shrink-0"
              aria-label="Send message"
            >
              {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            </button>
          )}
        </form>
      </div>

      {/* Approved Template Modal */}
      {showTemplateModal && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <form
            onSubmit={handleSendTemplate}
            className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">
                {isUr ? 'منظور شدہ Template بھیجیں' : 'Send Approved Template'}
              </h3>
              <button
                type="button"
                onClick={() => setShowTemplateModal(false)}
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              {tplLoading && (
                <p className="text-slate-500 flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading Meta templates...
                </p>
              )}
              {templates.length > 0 && (
                <div>
                  <label className="font-medium block mb-1">Approved Templates</label>
                  <select
                    value={`${tplName}|${tplLang}`}
                    onChange={(e) => {
                      const [n, l] = e.target.value.split('|');
                      setTplName(n || '');
                      setTplLang(l || 'en_US');
                    }}
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B141A]"
                  >
                    {templates.map((t) => (
                      <option key={`${t.name}-${t.language}`} value={`${t.name}|${t.language}`}>
                        {t.name} ({t.language})
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="font-medium block mb-1">Template Name</label>
                  <input
                    type="text"
                    required
                    value={tplName}
                    onChange={(e) => setTplName(e.target.value)}
                    placeholder="hello_world"
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B141A] font-mono"
                  />
                </div>
                <div>
                  <label className="font-medium block mb-1">Language Code</label>
                  <input
                    type="text"
                    required
                    value={tplLang}
                    onChange={(e) => setTplLang(e.target.value)}
                    placeholder="en_US"
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B141A] font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="font-medium block mb-1">
                  Body Parameters (comma separated, optional)
                </label>
                <input
                  type="text"
                  value={tplParams}
                  onChange={(e) => setTplParams(e.target.value)}
                  placeholder="Ali, Message"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B141A]"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowTemplateModal(false)}
                className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs"
              >
                {isUr ? 'منسوخ' : 'Cancel'}
              </button>
              <button
                type="submit"
                disabled={sending}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5"
              >
                {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                <span>{isUr ? 'Template بھیجیں' : 'Send Template'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
