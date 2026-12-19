import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  FileText,
  Film,
  Headphones,
  Image as ImageIcon,
  Loader2,
  MessageCircle,
  Share2,
  Smartphone,
  UserPlus,
  X,
} from 'lucide-react';
import type { Language } from '../types/chat';
import type { WhatsAppRecentRecipient } from '../types/whatsapp';
import {
  buildWhatsAppSendUrl,
  buildWhatsAppShareTextUrl,
  canShareFilesNatively,
  canUseContactPicker,
  detectDevicePlatform,
  formatWhatsAppPhone,
  loadRecentWhatsAppRecipients,
  normalizeWhatsAppPhone,
  pickContactsWithConsent,
  saveRecentWhatsAppRecipient,
  shareMediaFileToWhatsApp,
} from '../lib/whatsappUtils';

export interface ShareableWhatsAppPayload {
  type: 'text' | 'image' | 'video' | 'video_note' | 'voice' | 'audio' | 'file';
  text?: string;
  mediaUrl?: string;
  mediaName?: string;
  mediaMime?: string;
}

interface WhatsAppShareModalProps {
  myUid: string;
  language: Language;
  payload: ShareableWhatsAppPayload;
  onClose: () => void;
}

export const WhatsAppShareModal: React.FC<WhatsAppShareModalProps> = ({
  myUid,
  language,
  payload,
  onClose,
}) => {
  const isUr = language === 'ur';
  const [phoneInput, setPhoneInput] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [messageText, setMessageText] = useState(payload.text || '');
  const [recent, setRecent] = useState<WhatsAppRecentRecipient[]>(() =>
    loadRecentWhatsAppRecipients(myUid)
  );
  const [busyMedia, setBusyMedia] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'info' | 'success' | 'error'; text: string } | null>(
    null
  );

  const hasMedia = Boolean(payload.mediaUrl && payload.type !== 'text');
  const nativeShareAvailable = useMemo(() => canShareFilesNatively(), []);
  const contactPickerAvailable = useMemo(() => canUseContactPicker(), []);
  const platform = useMemo(() => detectDevicePlatform(), []);

  const normalizedPhone = useMemo(() => normalizeWhatsAppPhone(phoneInput), [phoneInput]);

  const handlePickPhoneContact = async () => {
    setNotice(null);
    try {
      const picked = await pickContactsWithConsent();
      if (picked.length === 0) {
        setNotice({
          kind: 'info',
          text: isUr
            ? 'کوئی نمبر منتخب نہیں کیا گیا۔ آپ دستی طور پر نمبر لکھ سکتے ہیں۔'
            : 'No contact selected. You can enter a phone number manually.',
        });
        return;
      }
      setPhoneInput(picked[0].tel);
      setRecipientName(picked[0].name);
      setNotice({
        kind: 'success',
        text: isUr
          ? `${picked[0].name} منتخب ہو گیا۔ (تمام contacts اپ لوڈ نہیں ہوتے)`
          : `Selected ${picked[0].name}. Only this selected number is used locally.`,
      });
    } catch {
      setNotice({
        kind: 'error',
        text: isUr
          ? 'اس براؤزر میں فون کانٹیکٹس پکر دستیاب نہیں ہے۔ نمبر ہاتھ سے لکھیں۔'
          : 'Contact picker is unavailable or denied on this device. Please type the number manually.',
      });
    }
  };

  const handleOpenWhatsAppChat = () => {
    setNotice(null);
    const url = buildWhatsAppSendUrl(phoneInput, messageText);
    if (!url || !normalizedPhone.valid) {
      setNotice({
        kind: 'error',
        text:
          normalizedPhone.error ||
          (isUr
            ? 'درست انٹرنیشنل نمبر درج کریں (مثال: +923001234567)۔'
            : 'Enter a valid international phone number (e.g. +923001234567).'),
      });
      return;
    }

    const updated = saveRecentWhatsAppRecipient(
      myUid,
      normalizedPhone.digits,
      recipientName || formatWhatsAppPhone(normalizedPhone.digits)
    );
    setRecent(updated);

    // Open official WhatsApp link (never requests password/OTP; user confirms sending inside WhatsApp)
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    setNotice({
      kind: 'success',
      text: isUr
        ? 'WhatsApp کھل رہا ہے۔ ذاتی اکاؤنٹ میں پیغام بھیجنے کی تصدیق WhatsApp کے اندر کریں۔'
        : 'Opening official WhatsApp link. Please confirm sending inside WhatsApp.',
    });
  };

  const handleShareTextWithoutNumber = () => {
    const trimmed = messageText.trim();
    if (!trimmed) {
      setNotice({
        kind: 'error',
        text: isUr ? 'شیئر کرنے کے لیے پہلے پیغام لکھیں۔' : 'Please enter text to share.',
      });
      return;
    }
    const url = buildWhatsAppShareTextUrl(trimmed);
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleShareRealMedia = async () => {
    if (!payload.mediaUrl) return;
    setBusyMedia(true);
    setNotice(null);
    try {
      const result = await shareMediaFileToWhatsApp({
        url: payload.mediaUrl,
        filename: payload.mediaName,
        mime: payload.mediaMime,
        caption: messageText.trim() || undefined,
      });
      if (result.status === 'shared') {
        setNotice({ kind: 'success', text: result.message });
      } else if (result.status === 'cancelled') {
        setNotice({ kind: 'info', text: result.message });
      } else if (result.status === 'fallback_download') {
        setNotice({ kind: 'info', text: result.message });
      } else {
        setNotice({ kind: 'error', text: result.message });
      }
    } finally {
      setBusyMedia(false);
    }
  };

  const mediaIcon =
    payload.type === 'image' ? (
      <ImageIcon className="w-4 h-4 text-[#00A884]" />
    ) : payload.type === 'video' || payload.type === 'video_note' ? (
      <Film className="w-4 h-4 text-[#00A884]" />
    ) : payload.type === 'voice' || payload.type === 'audio' ? (
      <Headphones className="w-4 h-4 text-[#00A884]" />
    ) : (
      <FileText className="w-4 h-4 text-[#00A884]" />
    );

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl bg-white dark:bg-[#111B21] border border-emerald-200 dark:border-emerald-900/60 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 bg-gradient-to-r from-[#00A884] to-[#008069] text-white flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <MessageCircle className="w-5 h-5" />
            <div>
              <h3 className="font-semibold text-sm">
                {isUr ? 'WhatsApp پر بھیجیں / شیئر کریں' : 'Send / Share to WhatsApp'}
              </h3>
              <p className="text-[11px] text-emerald-50/90">
                {isUr
                  ? 'آفیشل wa.me لنک اور نیٹو شیئرنگ'
                  : 'Official wa.me link & native file share'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-white/15"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 max-h-[80vh] overflow-y-auto">
          {hasMedia && (
            <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-3.5 space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-800 dark:text-slate-100">
                {mediaIcon}
                <span className="truncate">{payload.mediaName || `WAQAS CHAT ${payload.type}`}</span>
              </div>
              <button
                type="button"
                disabled={busyMedia}
                onClick={handleShareRealMedia}
                className="w-full py-2.5 px-3 rounded-xl bg-[#00A884] hover:bg-[#008f72] disabled:opacity-60 text-white text-xs font-semibold flex items-center justify-center gap-2"
              >
                {busyMedia ? <Loader2 className="w-4 h-4 animate-spin" /> : <Share2 className="w-4 h-4" />}
                <span>
                  {nativeShareAvailable
                    ? isUr
                      ? 'اصل فائل WhatsApp میں شیئر کریں'
                      : 'Share Real File to WhatsApp'
                    : isUr
                      ? 'فائل ڈاؤن لوڈ کریں (WhatsApp میں اٹیچ کرنے کے لیے)'
                      : 'Download Real File for WhatsApp'}
                </span>
              </button>
              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                {isUr
                  ? 'جعل یا عارضی لنک نہیں بھیجا جاتا؛ صرف اصل فائل شیئر یا ڈاؤن لوڈ ہوتی ہے۔'
                  : 'Real media bytes are shared via your device share sheet (no fake URLs).'}
              </p>
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                {isUr ? 'انٹرنیشنل فون نمبر' : 'International Phone Number'}
              </label>
              {contactPickerAvailable && (
                <button
                  type="button"
                  onClick={handlePickPhoneContact}
                  className="text-[11px] font-medium text-[#00A884] hover:underline flex items-center gap-1"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  <span>{isUr ? 'کانٹیکٹ منتخب کریں' : 'Pick Contact'}</span>
                </button>
              )}
            </div>
            <input
              type="tel"
              value={phoneInput}
              onChange={(e) => setPhoneInput(e.target.value)}
              placeholder="+92 300 1234567"
              dir="ltr"
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-[#00A884]"
            />
            {phoneInput.trim() && (
              <p
                className={`text-[11px] ${
                  normalizedPhone.valid
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-rose-600 dark:text-rose-400'
                }`}
              >
                {normalizedPhone.valid
                  ? `Ready: ${normalizedPhone.e164}`
                  : normalizedPhone.error}
              </p>
            )}
          </div>

          {recent.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                {isUr ? 'حالیہ WhatsApp نمبرز' : 'Recent Recipients (Saved Locally)'}
              </p>
              <div className="flex flex-wrap gap-1.5">
                {recent.slice(0, 6).map((item) => (
                  <button
                    key={item.digits}
                    type="button"
                    onClick={() => {
                      setPhoneInput(`+${item.digits}`);
                      setRecipientName(item.displayName);
                    }}
                    className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] hover:border-[#00A884] hover:text-[#00A884] truncate max-w-[160px]"
                  >
                    {item.displayName}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-700 dark:text-slate-200">
              {hasMedia
                ? isUr
                  ? 'کیپشن / پیغام (اختیاری)'
                  : 'Caption / Message (Optional)'
                : isUr
                  ? 'WhatsApp پیغام'
                  : 'Message Text'}
            </label>
            <textarea
              rows={3}
              value={messageText}
              onChange={(e) => setMessageText(e.target.value)}
              placeholder={
                isUr ? 'اپنا پیغام یہاں لکھیں...' : 'Type your message to prefill in WhatsApp...'
              }
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-[#00A884] resize-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button
              type="button"
              onClick={handleOpenWhatsAppChat}
              className="py-2.5 px-3 rounded-xl bg-[#00A884] hover:bg-[#008f72] text-white text-xs font-semibold flex items-center justify-center gap-1.5"
            >
              <ExternalLink className="w-4 h-4" />
              <span>{isUr ? 'Send to WhatsApp' : 'Send to WhatsApp'}</span>
            </button>
            <button
              type="button"
              onClick={handleShareTextWithoutNumber}
              className="py-2.5 px-3 rounded-xl border border-[#00A884] text-[#00A884] hover:bg-emerald-50 dark:hover:bg-emerald-950/30 text-xs font-semibold flex items-center justify-center gap-1.5"
            >
              <MessageCircle className="w-4 h-4" />
              <span>{isUr ? 'بغیر نمبر شیئر کریں' : 'Pick Chat in WhatsApp'}</span>
            </button>
          </div>

          {notice && (
            <div
              className={`p-3 rounded-xl text-xs flex items-start gap-2 ${
                notice.kind === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-900'
                  : notice.kind === 'error'
                    ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-200 border border-rose-200 dark:border-rose-900'
                    : 'bg-slate-100 dark:bg-slate-800/70 text-slate-700 dark:text-slate-200'
              }`}
            >
              {notice.kind === 'success' && <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />}
              <span>{notice.text}</span>
            </div>
          )}

          <div className="rounded-xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800 p-3 text-[11px] text-slate-600 dark:text-slate-400 flex items-start gap-2">
            <Smartphone className="w-4 h-4 shrink-0 mt-0.5 text-slate-400" />
            <span>
              {platform === 'desktop'
                ? isUr
                  ? 'ڈیسک ٹاپ پر اگر WhatsApp ایپ نہ ہو تو WhatsApp Web استعمال ہوگا۔'
                  : 'On desktop, this opens WhatsApp Desktop or WhatsApp Web. Confirm sending inside WhatsApp.'
                : isUr
                  ? 'اگر فون میں WhatsApp انسٹال نہ ہو تو براؤزر آفیشل اسٹور صفحہ دکھائے گا۔'
                  : 'If WhatsApp is not installed on this phone, your browser will guide you to install it.'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};
