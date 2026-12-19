import React, { useEffect, useRef, useState } from 'react';
import {
  BarChart3,
  Film,
  Image as ImageIcon,
  Loader2,
  Mic,
  Music,
  Plus,
  RefreshCw,
  Send,
  Smile,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import {
  CHANNEL_STICKER_PACK,
  Channel,
  ChannelPost,
  ChannelPostType,
} from '../types/channel';
import { Language, UserProfile } from '../types/chat';
import { publishChannelPost } from '../lib/channelService';
import {
  CHANNEL_POLL_MAX_OPTIONS,
  CHANNEL_POLL_MIN_OPTIONS,
  CHANNEL_POLL_OPTION_MAX,
  CHANNEL_POLL_QUESTION_MAX,
  CHANNEL_POST_TEXT_MAX,
} from '../lib/channelUtils';
import { formatAppError } from '../lib/firebase';
import { uploadMediaFile } from '../lib/mediaUpload';

interface ChannelPostComposerProps {
  channel: Channel;
  myProfile: UserProfile;
  language: Language;
  onPublished: (post: ChannelPost) => void;
}

const QUICK_EMOJIS = ['😊', '🎉', '🔥', '❤️', '👍', '📢', '🚀', '✨', '🙏', '😂', '👏', '✅'];

interface PendingMedia {
  blob: Blob;
  name: string;
  mime: string;
  type: 'image' | 'video' | 'audio' | 'voice';
  previewUrl: string;
  durationSec?: number;
}

export const ChannelPostComposer: React.FC<ChannelPostComposerProps> = ({
  channel,
  myProfile,
  language,
  onPublished,
}) => {
  const isUr = language === 'ur';
  const [text, setText] = useState('');
  const [showEmoji, setShowEmoji] = useState(false);
  const [showStickers, setShowStickers] = useState(false);
  const [showPoll, setShowPoll] = useState(false);
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState<string[]>(['', '']);
  const [pollMultiple, setPollMultiple] = useState(false);

  const [pendingMedia, setPendingMedia] = useState<PendingMedia | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState('');

  // Standalone voice update recorder inside channel composer (does not touch private chat recorder)
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [voiceSec, setVoiceSec] = useState(0);
  const mediaRecRef = useRef<MediaRecorder | null>(null);
  const voiceChunksRef = useRef<Blob[]>([]);
  const voiceStreamRef = useRef<MediaStream | null>(null);
  const voiceTimerRef = useRef<number | null>(null);
  const voiceStartRef = useRef(0);

  const imgInputRef = useRef<HTMLInputElement | null>(null);
  const vidInputRef = useRef<HTMLInputElement | null>(null);
  const audInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      if (pendingMedia?.previewUrl) URL.revokeObjectURL(pendingMedia.previewUrl);
      if (voiceTimerRef.current) window.clearInterval(voiceTimerRef.current);
      voiceStreamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, [pendingMedia?.previewUrl]);

  const clearPendingMedia = () => {
    if (pendingMedia?.previewUrl) URL.revokeObjectURL(pendingMedia.previewUrl);
    setPendingMedia(null);
    setUploadPct(null);
    setError('');
  };

  const handleSelectFile = (
    e: React.ChangeEvent<HTMLInputElement>,
    kind: 'image' | 'video' | 'audio'
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    clearPendingMedia();
    setShowPoll(false);
    setShowStickers(false);
    const previewUrl = URL.createObjectURL(file);
    setPendingMedia({
      blob: file,
      name: file.name,
      mime: file.type || (kind === 'image' ? 'image/jpeg' : kind === 'video' ? 'video/mp4' : 'audio/mpeg'),
      type: kind,
      previewUrl,
    });
  };

  const startVoiceRecording = async () => {
    setError('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError(
        isUr
          ? 'اس براؤزر میں وائس ریکارڈنگ سپورٹ نہیں ہے۔'
          : 'Voice recording is not supported in this browser.'
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      voiceStreamRef.current = stream;
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/mp4')
          ? 'audio/mp4'
          : '';
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      voiceChunksRef.current = [];
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) voiceChunksRef.current.push(ev.data);
      };
      rec.onstop = () => {
        const dur = Math.max(1, Math.round((Date.now() - voiceStartRef.current) / 1000));
        const finalMime = (rec.mimeType || 'audio/webm').split(';')[0];
        const blob = new Blob(voiceChunksRef.current, { type: finalMime });
        stream.getTracks().forEach((t) => t.stop());
        voiceStreamRef.current = null;
        if (blob.size > 0) {
          clearPendingMedia();
          setPendingMedia({
            blob,
            name: `channel-voice-${Date.now()}.${finalMime.includes('mp4') ? 'm4a' : 'webm'}`,
            mime: finalMime,
            type: 'voice',
            previewUrl: URL.createObjectURL(blob),
            durationSec: dur,
          });
        }
      };
      mediaRecRef.current = rec;
      voiceStartRef.current = Date.now();
      setVoiceSec(0);
      setRecordingVoice(true);
      rec.start(250);
      voiceTimerRef.current = window.setInterval(() => {
        setVoiceSec(Math.round((Date.now() - voiceStartRef.current) / 1000));
      }, 500);
    } catch {
      setError(
        isUr
          ? 'مائیکروفون کی اجازت درکار ہے۔'
          : 'Microphone permission denied. Allow mic access to record a voice update.'
      );
    }
  };

  const stopVoiceRecording = () => {
    if (voiceTimerRef.current) {
      window.clearInterval(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
    setRecordingVoice(false);
    if (mediaRecRef.current && mediaRecRef.current.state !== 'inactive') {
      mediaRecRef.current.stop();
    }
  };

  const handlePublish = async (overrideType?: ChannelPostType, stickerEmoji?: string) => {
    setError('');
    const postType: ChannelPostType =
      overrideType || (showPoll ? 'poll' : pendingMedia ? pendingMedia.type : 'text');

    if (postType === 'text' && !text.trim()) {
      return;
    }
    if (postType === 'poll') {
      const validOpts = pollOptions.map((o) => o.trim()).filter(Boolean);
      if (!pollQuestion.trim() || validOpts.length < CHANNEL_POLL_MIN_OPTIONS) {
        setError(
          isUr
            ? 'پول کا سوال اور کم از کم 2 جوابات درج کریں۔'
            : 'Enter a poll question and at least 2 options.'
        );
        return;
      }
    }

    setPublishing(true);
    try {
      let mediaUrl = '';
      let mediaName = '';
      let mediaSize = 0;
      let mediaMime = '';
      let audioDuration = 0;

      if (pendingMedia && postType !== 'sticker' && postType !== 'poll' && postType !== 'text') {
        setUploadPct(0);
        const handle = uploadMediaFile(
          pendingMedia.blob,
          pendingMedia.name,
          (pct) => setUploadPct(pct),
          'chat'
        );
        const uploaded = await handle.promise;
        mediaUrl = uploaded.mediaUrl;
        mediaName = uploaded.mediaName;
        mediaSize = uploaded.mediaSize;
        mediaMime = uploaded.mediaMime || pendingMedia.mime;
        audioDuration = pendingMedia.durationSec || 0;
      }

      const published = await publishChannelPost({
        channel,
        author: myProfile,
        type: postType,
        text: postType === 'sticker' ? '' : text,
        mediaUrl,
        mediaName,
        mediaSize,
        mediaMime,
        audioDuration,
        stickerEmoji: postType === 'sticker' ? stickerEmoji || '🎉' : '',
        pollQuestion: postType === 'poll' ? pollQuestion : '',
        pollOptions: postType === 'poll' ? pollOptions : [],
        pollMultiple: postType === 'poll' ? pollMultiple : false,
      });

      onPublished(published);
      setText('');
      setShowPoll(false);
      setShowStickers(false);
      setShowEmoji(false);
      setPollQuestion('');
      setPollOptions(['', '']);
      setPollMultiple(false);
      clearPendingMedia();
    } catch (err) {
      // Keep pendingMedia intact so the admin can Retry without losing their file/recording!
      setUploadPct(null);
      setError(formatAppError(err, pendingMedia ? 'storage' : 'firestore'));
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-3 space-y-2.5 shrink-0">
      {/* Hidden file inputs */}
      <input
        ref={imgInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif"
        onChange={(e) => handleSelectFile(e, 'image')}
        className="hidden"
      />
      <input
        ref={vidInputRef}
        type="file"
        accept="video/*"
        onChange={(e) => handleSelectFile(e, 'video')}
        className="hidden"
      />
      <input
        ref={audInputRef}
        type="file"
        accept="audio/*"
        onChange={(e) => handleSelectFile(e, 'audio')}
        className="hidden"
      />

      {/* Error + Retry banner */}
      {error && (
        <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 flex items-center justify-between gap-2 text-xs text-rose-700 dark:text-rose-300">
          <span className="flex-1">{error}</span>
          {pendingMedia && !publishing && (
            <button
              type="button"
              onClick={() => handlePublish()}
              className="px-2.5 py-1 rounded-lg bg-rose-600 text-white font-semibold flex items-center gap-1 shrink-0"
            >
              <RefreshCw className="w-3 h-3" />
              <span>{isUr ? 'دوبارہ کوشش' : 'Retry'}</span>
            </button>
          )}
        </div>
      )}

      {/* Pending media preview */}
      {pendingMedia && (
        <div className="p-2.5 rounded-2xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800 flex items-center gap-3">
          {pendingMedia.type === 'image' && (
            <img
              src={pendingMedia.previewUrl}
              alt="Preview"
              className="w-16 h-16 rounded-xl object-cover shrink-0"
            />
          )}
          {pendingMedia.type === 'video' && (
            <video
              src={pendingMedia.previewUrl}
              className="w-20 h-16 rounded-xl object-cover bg-black shrink-0"
              muted
              controls
            />
          )}
          {(pendingMedia.type === 'audio' || pendingMedia.type === 'voice') && (
            <audio src={pendingMedia.previewUrl} controls className="h-9 max-w-[200px]" />
          )}
          <div className="flex-1 min-w-0">
            <p className="text-xs font-semibold truncate">{pendingMedia.name}</p>
            <p className="text-[10px] text-slate-500">
              {(pendingMedia.blob.size / (1024 * 1024)).toFixed(2)} MB
              {uploadPct !== null ? ` · ${isUr ? 'اپ لوڈ' : 'Uploading'} ${uploadPct}%` : ''}
            </p>
            {uploadPct !== null && (
              <div className="mt-1 h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-[#00A884] transition-all"
                  style={{ width: `${uploadPct}%` }}
                />
              </div>
            )}
          </div>
          {!publishing && (
            <button
              type="button"
              onClick={clearPendingMedia}
              className="p-1.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800"
              aria-label="Remove attachment"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {/* Poll Builder */}
      {showPoll && (
        <div className="p-3 rounded-2xl bg-slate-50 dark:bg-[#0B141A] border border-emerald-200 dark:border-emerald-900 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400">
              {isUr ? 'نیا پول بنائیں' : 'Create Poll'}
            </span>
            <button
              type="button"
              onClick={() => setShowPoll(false)}
              className="p-1 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <input
            type="text"
            value={pollQuestion}
            onChange={(e) => setPollQuestion(e.target.value)}
            maxLength={CHANNEL_POLL_QUESTION_MAX}
            placeholder={isUr ? 'پول کا سوال لکھیں...' : 'Ask a question...'}
            className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs"
          />
          <div className="space-y-1.5">
            {pollOptions.map((opt, idx) => (
              <div key={idx} className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={opt}
                  onChange={(e) => {
                    const next = [...pollOptions];
                    next[idx] = e.target.value;
                    setPollOptions(next);
                  }}
                  maxLength={CHANNEL_POLL_OPTION_MAX}
                  placeholder={`${isUr ? 'آپشن' : 'Option'} ${idx + 1}`}
                  className="flex-1 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-xs"
                />
                {pollOptions.length > CHANNEL_POLL_MIN_OPTIONS && (
                  <button
                    type="button"
                    onClick={() => setPollOptions(pollOptions.filter((_, i) => i !== idx))}
                    className="p-1.5 text-slate-400 hover:text-rose-500"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2 pt-1">
            {pollOptions.length < CHANNEL_POLL_MAX_OPTIONS ? (
              <button
                type="button"
                onClick={() => setPollOptions([...pollOptions, ''])}
                className="text-xs font-semibold text-[#00A884] flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{isUr ? 'مزید آپشن' : 'Add option'}</span>
              </button>
            ) : (
              <span />
            )}
            <label className="flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400 cursor-pointer">
              <input
                type="checkbox"
                checked={pollMultiple}
                onChange={(e) => setPollMultiple(e.target.checked)}
                className="accent-emerald-600"
              />
              <span>{isUr ? 'متعدد جوابات کی اجازت' : 'Multiple answers'}</span>
            </label>
          </div>
        </div>
      )}

      {/* Emoji tray */}
      {showEmoji && (
        <div className="flex flex-wrap gap-1.5 p-2 rounded-2xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800">
          {QUICK_EMOJIS.map((em) => (
            <button
              key={em}
              type="button"
              onClick={() => setText((prev) => `${prev}${em}`)}
              className="w-8 h-8 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-800 text-lg"
            >
              {em}
            </button>
          ))}
        </div>
      )}

      {/* Stickers tray */}
      {showStickers && (
        <div className="grid grid-cols-4 gap-2 p-2 rounded-2xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800">
          {CHANNEL_STICKER_PACK.map((st) => (
            <button
              key={st.id}
              type="button"
              disabled={publishing}
              onClick={() => handlePublish('sticker', st.emoji)}
              className={`p-2 rounded-xl bg-gradient-to-br ${st.bg} text-white flex flex-col items-center justify-center gap-0.5 hover:opacity-90`}
            >
              <span className="text-2xl">{st.emoji}</span>
              <span className="text-[10px] font-semibold">{st.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* Toolbar */}
      <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
        <button
          type="button"
          onClick={() => {
            setShowEmoji((v) => !v);
            setShowStickers(false);
          }}
          className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
          title="Emoji"
        >
          <Smile className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => {
            setShowStickers((v) => !v);
            setShowEmoji(false);
            setShowPoll(false);
          }}
          className="px-2 py-1.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-300"
          title="Stickers"
        >
          {isUr ? 'اسٹیکرز' : 'Stickers'}
        </button>
        <button
          type="button"
          onClick={() => imgInputRef.current?.click()}
          className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-emerald-600"
          title={isUr ? 'تصویر' : 'Photo'}
        >
          <ImageIcon className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => vidInputRef.current?.click()}
          className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-sky-600"
          title={isUr ? 'ویڈیو' : 'Video'}
        >
          <Film className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => audInputRef.current?.click()}
          className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-amber-600"
          title={isUr ? 'آڈیو فائل' : 'Audio file'}
        >
          <Music className="w-4 h-4" />
        </button>
        <button
          type="button"
          onClick={() => {
            setShowPoll((v) => !v);
            setShowStickers(false);
          }}
          className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 text-violet-600"
          title={isUr ? 'پول' : 'Poll'}
        >
          <BarChart3 className="w-4 h-4" />
        </button>
      </div>

      {/* Input + Voice / Send */}
      {recordingVoice ? (
        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800">
          <div className="flex items-center gap-2 text-xs font-semibold text-rose-600 dark:text-rose-300">
            <span className="w-2.5 h-2.5 rounded-full bg-rose-600 animate-pulse" />
            <span>
              {isUr ? 'وائس اپ ڈیٹ ریکارڈ ہو رہی ہے...' : 'Recording voice update'} ({voiceSec}s)
            </span>
          </div>
          <button
            type="button"
            onClick={stopVoiceRecording}
            className="px-3 py-1.5 rounded-xl bg-rose-600 text-white text-xs font-semibold flex items-center gap-1"
          >
            <Square className="w-3 h-3 fill-current" />
            <span>{isUr ? 'روکیں' : 'Stop'}</span>
          </button>
        </div>
      ) : (
        <div className="flex items-end gap-2">
          {!showPoll && (
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={CHANNEL_POST_TEXT_MAX}
              rows={1}
              placeholder={
                pendingMedia
                  ? isUr
                    ? 'کیپشن شامل کریں (اختیاری)...'
                    : 'Add a caption...'
                  : isUr
                    ? 'چینل اپ ڈیٹ لکھیں...'
                    : 'Post a channel update...'
              }
              className="flex-1 px-3.5 py-2.5 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 resize-none max-h-28"
            />
          )}
          {showPoll && (
            <div className="flex-1 text-xs text-slate-500 py-2.5 px-2">
              {isUr ? 'پول شائع کرنے کے لیے سینڈ دبائیں' : 'Tap Publish to post this poll'}
            </div>
          )}

          {!text.trim() && !pendingMedia && !showPoll ? (
            <button
              type="button"
              onClick={startVoiceRecording}
              className="w-11 h-11 rounded-full bg-[#00A884] hover:bg-emerald-700 text-white flex items-center justify-center shrink-0"
              title={isUr ? 'وائس اپ ڈیٹ ریکارڈ کریں' : 'Record voice update'}
            >
              <Mic className="w-5 h-5" />
            </button>
          ) : (
            <button
              type="button"
              disabled={publishing}
              onClick={() => handlePublish()}
              className="h-11 px-4 rounded-full bg-[#00A884] hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-60"
            >
              {publishing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              <span>{isUr ? 'شائع کریں' : 'Publish'}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
