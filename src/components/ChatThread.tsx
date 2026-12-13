import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  Copy,
  Download,
  Edit3,
  FileText,
  Forward,
  Info,
  Lock,
  Mic,
  MoreVertical,
  Paperclip,
  Pause,
  Phone,
  Pin,
  Play,
  Reply,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  Smile,
  Square,
  Trash2,
  Video,
  X,
} from 'lucide-react';
import { t } from '../i18n/translations';
import {
  deleteMessageForEveryone,
  deleteMessageForMe,
  editChatMessage,
  fetchAllowedContactViewerMap,
  getConversationDetails,
  markInboxRead,
  markMessageRead,
  sendChatMessage,
  submitAbuseReport,
  subscribeConversationMembers,
  subscribeConversationMessages,
  toggleMessageReaction,
  updateInboxFlags,
} from '../lib/chatService';
import { decryptDirectMessage, encryptDirectMessage } from '../lib/crypto';
import { downloadMediaWithProgress, uploadMediaFile, UploadTaskHandle } from '../lib/mediaUpload';
import { presenceService } from '../lib/presenceService';
import { canSeeUserProfilePhoto, resolveVisiblePresence } from '../lib/presenceUtils';
import { wsClient } from '../lib/wsClient';
import {
  ChatMessage,
  Conversation,
  ConversationMember,
  InboxEntry,
  Language,
  MessageType,
  UserProfile,
} from '../types/chat';

interface ChatThreadProps {
  myProfile: UserProfile;
  inboxEntry: InboxEntry;
  peerProfile: UserProfile | null;
  isBlocked: boolean;
  language: Language;
  allInboxEntries: InboxEntry[];
  onBack: () => void;
  onStartCall: (peer: UserProfile, type: 'voice' | 'video') => void;
  onOpenInfo: (conv: Conversation, members: ConversationMember[]) => void;
  onToggleBlockPeer?: (peer: UserProfile) => void;
}

const EMOJI_CHOICES = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '🎉'];

function formatMsgTime(ts: unknown): string {
  if (!ts) return '';
  const date =
    typeof (ts as { toDate?: () => Date }).toDate === 'function'
      ? (ts as { toDate: () => Date }).toDate()
      : new Date(ts as string | number);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatBytes(bytes?: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(sec?: number): string {
  const total = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export const ChatThread: React.FC<ChatThreadProps> = ({
  myProfile,
  inboxEntry,
  peerProfile,
  isBlocked,
  language,
  allInboxEntries,
  onBack,
  onStartCall,
  onOpenInfo,
  onToggleBlockPeer,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [decryptedTexts, setDecryptedTexts] = useState<Record<string, string>>({});
  const [members, setMembers] = useState<ConversationMember[]>([]);
  const [convMeta, setConvMeta] = useState<Conversation | null>(null);
  const [msgLimit, setMsgLimit] = useState(40);

  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [editingMsg, setEditingMsg] = useState<ChatMessage | null>(null);
  const [forwardingMsg, setForwardingMsg] = useState<ChatMessage | null>(null);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [typingPeerName, setTypingPeerName] = useState<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [activeActionMsgId, setActiveActionMsgId] = useState<string | null>(null);
  const [peerAllowsContactView, setPeerAllowsContactView] = useState(false);
  const [, setPresenceTick] = useState(0);

  // Upload state
  const [uploadState, setUploadState] = useState<{
    file: File;
    progress: number;
    error: string;
    handle: UploadTaskHandle;
  } | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<Record<string, number>>({});

  // Voice recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [recordedPreview, setRecordedPreview] = useState<{
    blob: Blob;
    url: string;
    duration: number;
  } | null>(null);
  const [playingVoiceId, setPlayingVoiceId] = useState<string | null>(null);
  const [voiceSpeed, setVoiceSpeed] = useState<number>(1);
  const [voiceProgress, setVoiceProgress] = useState<Record<string, number>>({});

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const lastTypingEmitRef = useRef<number>(0);

  const convId = inboxEntry.convId;

  useEffect(() => {
    setMessages([]);
    setDecryptedTexts({});
    setReplyTo(null);
    setEditingMsg(null);
    setSearchQuery('');
    setShowSearch(false);
    setMsgLimit(40);

    getConversationDetails(convId).then(setConvMeta).catch(() => {});
    markInboxRead(myProfile.uid, convId).catch(() => {});

    const unsubMsgs = subscribeConversationMessages(convId, msgLimit, setMessages);
    const unsubMembers = subscribeConversationMembers(convId, setMembers);
    return () => {
      unsubMsgs();
      unsubMembers();
    };
  }, [convId, myProfile.uid, msgLimit]);

  // Decrypt E2EE 1-to-1 messages & mark receipts
  useEffect(() => {
    let active = true;
    const run = async () => {
      const updates: Record<string, string> = {};
      for (const m of messages) {
        if (m.senderId !== myProfile.uid) {
          markMessageRead(
            convId,
            m.id,
            m.deliveredByIds || [],
            m.readByIds || [],
            myProfile.uid,
            myProfile.privacyReadReceipts
          );
        }
        if (m.isEncrypted && m.ciphertext && m.iv && !m.deletedForEveryone) {
          const otherPubKey =
            m.senderId === myProfile.uid
              ? peerProfile?.publicKeyJwk || ''
              : m.senderPublicKeyJwk || peerProfile?.publicKeyJwk || '';
          if (otherPubKey) {
            const plain = await decryptDirectMessage(
              myProfile.uid,
              otherPubKey,
              m.ciphertext,
              m.iv
            );
            if (plain !== null) {
              updates[m.id] = plain;
            }
          }
        }
      }
      if (active && Object.keys(updates).length > 0) {
        setDecryptedTexts((prev) => ({ ...prev, ...updates }));
      }
    };
    run();
    return () => {
      active = false;
    };
  }, [messages, convId, myProfile.uid, myProfile.privacyReadReceipts, peerProfile?.publicKeyJwk]);

  // Auto-scroll on new messages
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  // Subscribe to real-time presence changes & refresh relative timestamps every 30s
  useEffect(() => {
    const unsubPresence = presenceService.subscribe(() => {
      setPresenceTick((n) => n + 1);
    });
    const timer = window.setInterval(() => {
      setPresenceTick((n) => n + 1);
    }, 30000);
    return () => {
      unsubPresence();
      window.clearInterval(timer);
    };
  }, []);

  // Check if direct peer allows contacts-scoped visibility for us
  useEffect(() => {
    if (inboxEntry.type !== 'direct' || !peerProfile?.uid) {
      setPeerAllowsContactView(false);
      return;
    }
    let active = true;
    fetchAllowedContactViewerMap(myProfile.uid, [peerProfile.uid]).then((map) => {
      if (active) setPeerAllowsContactView(Boolean(map[peerProfile.uid]));
    });
    return () => {
      active = false;
    };
  }, [
    inboxEntry.type,
    myProfile.uid,
    peerProfile?.uid,
    peerProfile?.privacyOnline,
    peerProfile?.privacyLastSeen,
    peerProfile?.privacyProfilePhoto,
  ]);

  // Listen for WebSocket typing events
  useEffect(() => {
    let timer: number | null = null;
    const unsub = wsClient.subscribe((evt) => {
      if (evt.type === 'typing' && evt.convId === convId && evt.senderId !== myProfile.uid) {
        if (evt.isTyping) {
          setTypingPeerName(String(evt.senderName || 'Someone'));
          if (timer) window.clearTimeout(timer);
          timer = window.setTimeout(() => setTypingPeerName(null), 3200);
        } else {
          setTypingPeerName(null);
        }
      }
    });
    return () => {
      unsub();
      if (timer) window.clearTimeout(timer);
    };
  }, [convId, myProfile.uid]);

  const memberUids = useMemo(() => {
    if (members.length > 0) return members.map((m) => m.uid);
    return peerProfile ? [myProfile.uid, peerProfile.uid] : [myProfile.uid];
  }, [members, myProfile.uid, peerProfile]);

  const myMemberRecord = useMemo(
    () => members.find((m) => m.uid === myProfile.uid),
    [members, myProfile.uid]
  );

  const canPost = useMemo(() => {
    if (isBlocked) return false;
    if (convMeta?.onlyAdminsPost && myMemberRecord?.role !== 'admin') return false;
    return true;
  }, [isBlocked, convMeta?.onlyAdminsPost, myMemberRecord?.role]);

  const getDisplayText = (m: ChatMessage): string => {
    if (m.deletedForEveryone) return t(language, 'deletedMessage');
    if (m.isEncrypted) {
      return decryptedTexts[m.id] || m.text || 'Encrypted message (key unavailable on this device)';
    }
    return m.text;
  };

  const visibleMessages = useMemo(() => {
    const filtered = messages.filter((m) => !(m.deletedForIds || []).includes(myProfile.uid));
    if (!searchQuery.trim()) return filtered;
    const q = searchQuery.toLowerCase();
    return filtered.filter((m) => getDisplayText(m).toLowerCase().includes(q));
  }, [messages, myProfile.uid, searchQuery, decryptedTexts]);

  const emitTyping = (isTyping: boolean) => {
    const now = Date.now();
    if (isTyping && now - lastTypingEmitRef.current < 1500) return;
    lastTypingEmitRef.current = now;
    wsClient.send({
      type: 'typing',
      convId,
      targetUids: memberUids,
      senderName: myProfile.fullName,
      isTyping,
    });
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = draft.trim();
    if (!content || !canPost) return;

    setDraft('');
    emitTyping(false);

    if (editingMsg) {
      let encryptedPayload: { ciphertext: string; iv: string } | undefined;
      let storedText = content;
      if (editingMsg.isEncrypted && peerProfile?.publicKeyJwk) {
        const enc = await encryptDirectMessage(myProfile.uid, peerProfile.publicKeyJwk, content);
        if (enc) {
          encryptedPayload = { ciphertext: enc.ciphertext, iv: enc.iv };
          storedText = '';
          setDecryptedTexts((prev) => ({ ...prev, [editingMsg.id]: content }));
        }
      }
      await editChatMessage(convId, editingMsg.id, storedText, encryptedPayload);
      setEditingMsg(null);
      return;
    }

    let isEncrypted = false;
    let ciphertext: string | undefined;
    let iv: string | undefined;
    let senderPublicKeyJwk: string | undefined;
    let textToSave = content;

    if (inboxEntry.type === 'direct' && peerProfile?.publicKeyJwk) {
      const enc = await encryptDirectMessage(myProfile.uid, peerProfile.publicKeyJwk, content);
      if (enc) {
        isEncrypted = true;
        ciphertext = enc.ciphertext;
        iv = enc.iv;
        senderPublicKeyJwk = enc.senderPublicKeyJwk;
        textToSave = '';
      }
    }

    const msgId = await sendChatMessage({
      convId,
      convType: inboxEntry.type,
      convTitle: inboxEntry.title,
      convPhoto: inboxEntry.photoUrl,
      senderProfile: myProfile,
      memberUids,
      type: 'text',
      text: textToSave,
      ciphertext,
      iv,
      senderPublicKeyJwk,
      isEncrypted,
      replyToId: replyTo?.id,
      replyPreview: replyTo ? getDisplayText(replyTo).slice(0, 140) : undefined,
    });

    if (isEncrypted) {
      setDecryptedTexts((prev) => ({ ...prev, [msgId]: content }));
    }
    setReplyTo(null);

    wsClient.send({
      type: 'notify:event',
      targetUids: memberUids,
      convId,
      title: myProfile.fullName,
      body: isEncrypted ? 'New encrypted message' : content.slice(0, 80),
      kind: inboxEntry.type === 'group' ? 'group' : 'message',
    });
  };

  const startFileUpload = (file: File) => {
    if (!canPost) return;
    const handle = uploadMediaFile(file, file.name, (progress) => {
      setUploadState((prev) => (prev ? { ...prev, progress } : null));
    });
    setUploadState({ file, progress: 0, error: '', handle });

    handle.promise
      .then(async (uploaded) => {
        setUploadState(null);
        const mime = uploaded.mediaMime;
        let msgType: MessageType = 'file';
        if (mime.startsWith('image/')) msgType = 'image';
        else if (mime.startsWith('video/')) msgType = 'video';
        else if (mime.startsWith('audio/')) msgType = 'audio';

        await sendChatMessage({
          convId,
          convType: inboxEntry.type,
          convTitle: inboxEntry.title,
          convPhoto: inboxEntry.photoUrl,
          senderProfile: myProfile,
          memberUids,
          type: msgType,
          text: '',
          isEncrypted: false,
          mediaUrl: uploaded.mediaUrl,
          mediaName: uploaded.mediaName,
          mediaSize: uploaded.mediaSize,
          mediaMime: uploaded.mediaMime,
          replyToId: replyTo?.id,
          replyPreview: replyTo ? getDisplayText(replyTo).slice(0, 140) : undefined,
        });
        setReplyTo(null);
      })
      .catch((err) => {
        setUploadState((prev) =>
          prev
            ? { ...prev, error: err instanceof Error ? err.message : 'Upload failed.' }
            : null
        );
      });
  };

  const handleStartRecording = async () => {
    if (!canPost || isRecording) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      recordChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) recordChunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((tr) => tr.stop());
        const blob = new Blob(recordChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size > 0) {
          const url = URL.createObjectURL(blob);
          setRecordedPreview({ blob, url, duration: recordSeconds });
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
      setRecordSeconds(0);
      recordTimerRef.current = window.setInterval(() => {
        setRecordSeconds((s) => s + 1);
      }, 1000);
    } catch {
      alert('Microphone permission is required to record voice messages.');
    }
  };

  const stopRecording = (cancel: boolean) => {
    if (recordTimerRef.current) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    const rec = mediaRecorderRef.current;
    if (rec && rec.state !== 'inactive') {
      if (cancel) {
        rec.ondataavailable = null;
        rec.onstop = () => {
          rec.stream.getTracks().forEach((tr) => tr.stop());
        };
      }
      rec.stop();
    }
    setIsRecording(false);
  };

  const sendRecordedVoice = async () => {
    if (!recordedPreview) return;
    const { blob, url, duration } = recordedPreview;
    setRecordedPreview(null);
    URL.revokeObjectURL(url);
    const filename = `voice-${Date.now()}.webm`;
    const handle = uploadMediaFile(blob, filename);
    const uploaded = await handle.promise;
    await sendChatMessage({
      convId,
      convType: inboxEntry.type,
      convTitle: inboxEntry.title,
      convPhoto: inboxEntry.photoUrl,
      senderProfile: myProfile,
      memberUids,
      type: 'voice',
      text: '',
      isEncrypted: false,
      mediaUrl: uploaded.mediaUrl,
      mediaName: uploaded.mediaName,
      mediaSize: uploaded.mediaSize,
      mediaMime: uploaded.mediaMime,
      audioDuration: duration,
    });
  };

  const toggleVoicePlayback = (msg: ChatMessage) => {
    if (!msg.mediaUrl) return;
    if (playingVoiceId === msg.id && audioElRef.current) {
      audioElRef.current.pause();
      setPlayingVoiceId(null);
      return;
    }
    if (audioElRef.current) {
      audioElRef.current.pause();
    }
    const audio = new Audio(msg.mediaUrl);
    audio.playbackRate = voiceSpeed;
    audio.ontimeupdate = () => {
      if (audio.duration > 0) {
        setVoiceProgress((prev) => ({
          ...prev,
          [msg.id]: Math.round((audio.currentTime / audio.duration) * 100),
        }));
      }
    };
    audio.onended = () => {
      setPlayingVoiceId(null);
      setVoiceProgress((prev) => ({ ...prev, [msg.id]: 0 }));
    };
    audioElRef.current = audio;
    audio.play();
    setPlayingVoiceId(msg.id);
  };

  const handleForwardTo = async (targetEntry: InboxEntry) => {
    if (!forwardingMsg) return;
    const text = getDisplayText(forwardingMsg);
    await sendChatMessage({
      convId: targetEntry.convId,
      convType: targetEntry.type,
      convTitle: targetEntry.title,
      convPhoto: targetEntry.photoUrl,
      senderProfile: myProfile,
      memberUids: targetEntry.peerUid ? [myProfile.uid, targetEntry.peerUid] : [myProfile.uid],
      type: forwardingMsg.type,
      text: forwardingMsg.type === 'text' ? text : '',
      isEncrypted: false,
      mediaUrl: forwardingMsg.mediaUrl,
      mediaName: forwardingMsg.mediaName,
      mediaSize: forwardingMsg.mediaSize,
      mediaMime: forwardingMsg.mediaMime,
      audioDuration: forwardingMsg.audioDuration,
      forwarded: true,
    });
    setForwardingMsg(null);
  };

  const resolvedPeerPresence =
    inboxEntry.type === 'direct' && peerProfile
      ? resolveVisiblePresence({
          viewerUid: myProfile.uid,
          targetProfile: peerProfile,
          realtimePresence: presenceService.getUserPresence(peerProfile.uid),
          targetAllowsViewerAsContact: peerAllowsContactView,
          viewerConnectionState: presenceService.getConnectionState(),
          language,
          nowMs: presenceService.getServerNowMs(),
        })
      : null;

  const showPeerPhoto =
    inboxEntry.type === 'direct' && peerProfile
      ? canSeeUserProfilePhoto(myProfile.uid, peerProfile, peerAllowsContactView)
      : Boolean(inboxEntry.photoUrl);

  const subtitle = useMemo(() => {
    if (typingPeerName) return `${typingPeerName} ${t(language, 'typing')}`;
    if (inboxEntry.type === 'group') return `${members.length || convMeta?.memberCount || 1} members`;
    if (resolvedPeerPresence) return resolvedPeerPresence.statusLabel;
    return t(language, 'offline');
  }, [typingPeerName, inboxEntry.type, members.length, convMeta?.memberCount, resolvedPeerPresence, language]);

  const isMuted = inboxEntry.mutedUntil > Date.now();

  return (
    <div className="flex-1 flex flex-col h-full bg-[#F7FBF8] dark:bg-[#0B141A]">
      {/* Chat Header */}
      <header className="h-16 px-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="md:hidden p-2 -ml-1 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800"
            aria-label="Back to chats"
          >
            <ArrowLeft className="w-5 h-5" />
          </button>

          <button
            type="button"
            onClick={() => convMeta && onOpenInfo(convMeta, members)}
            className="flex items-center gap-3 min-w-0 text-left"
          >
            <div className="relative w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
              {showPeerPhoto && (peerProfile?.photoUrl || inboxEntry.photoUrl) ? (
                <img
                  src={peerProfile?.photoUrl || inboxEntry.photoUrl}
                  alt={inboxEntry.title}
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
              ) : (
                inboxEntry.title.slice(0, 1).toUpperCase()
              )}
              {resolvedPeerPresence?.showOnlineIndicator && (
                <span
                  className="absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#111B21]"
                  title={resolvedPeerPresence.statusLabel}
                />
              )}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h2 className="font-semibold text-sm text-slate-900 dark:text-white truncate">
                  {inboxEntry.title}
                </h2>
                {inboxEntry.type === 'direct' && peerProfile?.publicKeyJwk && (
                  <span title="End-to-end encrypted 1-to-1 text" className="inline-flex shrink-0">
                    <Lock className="w-3.5 h-3.5 text-emerald-600" />
                  </span>
                )}
              </div>
              <p
                className={`text-xs truncate ${
                  resolvedPeerPresence?.showOnlineIndicator || typingPeerName
                    ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {subtitle}
              </p>
            </div>
          </button>
        </div>

        <div className="flex items-center gap-1 shrink-0 relative">
          {inboxEntry.type === 'direct' && peerProfile && (
            <>
              <button
                type="button"
                disabled={isBlocked}
                onClick={() => onStartCall(peerProfile, 'voice')}
                className="p-2.5 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-40"
                title={t(language, 'voiceCall')}
              >
                <Phone className="w-4 h-4" />
              </button>
              <button
                type="button"
                disabled={isBlocked}
                onClick={() => onStartCall(peerProfile, 'video')}
                className="p-2.5 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-40"
                title={t(language, 'videoCall')}
              >
                <Video className="w-4 h-4" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setShowSearch((s) => !s)}
            className="p-2.5 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            title={t(language, 'searchInChat')}
          >
            <Search className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setShowMenu((m) => !m)}
            className="p-2.5 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            aria-label="Conversation options"
          >
            <MoreVertical className="w-4 h-4" />
          </button>

          {showMenu && (
            <div className="absolute right-0 top-12 w-52 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] shadow-lg py-1.5 z-30 text-xs">
              {convMeta && (
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    onOpenInfo(convMeta, members);
                  }}
                  className="w-full px-3.5 py-2 text-left hover:bg-emerald-50 dark:hover:bg-slate-800 flex items-center gap-2"
                >
                  <Info className="w-4 h-4 text-emerald-600" />
                  <span>{inboxEntry.type === 'group' ? 'Group Info' : 'Contact Info'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  updateInboxFlags(myProfile.uid, convId, { pinned: !inboxEntry.pinned });
                }}
                className="w-full px-3.5 py-2 text-left hover:bg-emerald-50 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <Pin className="w-4 h-4" />
                <span>{inboxEntry.pinned ? t(language, 'unpinChat') : t(language, 'pinChat')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  updateInboxFlags(myProfile.uid, convId, { archived: !inboxEntry.archived });
                }}
                className="w-full px-3.5 py-2 text-left hover:bg-emerald-50 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <Archive className="w-4 h-4" />
                <span>{inboxEntry.archived ? t(language, 'unarchiveChat') : t(language, 'archiveChat')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowMenu(false);
                  updateInboxFlags(myProfile.uid, convId, {
                    mutedUntil: isMuted ? 0 : Date.now() + 7 * 24 * 60 * 60 * 1000,
                  });
                }}
                className="w-full px-3.5 py-2 text-left hover:bg-emerald-50 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                {isMuted ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
                <span>{isMuted ? t(language, 'unmuteChat') : t(language, 'muteChat')}</span>
              </button>
              {peerProfile && onToggleBlockPeer && (
                <button
                  type="button"
                  onClick={() => {
                    setShowMenu(false);
                    onToggleBlockPeer(peerProfile);
                  }}
                  className="w-full px-3.5 py-2 text-left hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 flex items-center gap-2"
                >
                  <ShieldAlert className="w-4 h-4" />
                  <span>{isBlocked ? t(language, 'unblockUser') : t(language, 'blockUser')}</span>
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  setShowMenu(false);
                  await submitAbuseReport({
                    reporterId: myProfile.uid,
                    targetType: inboxEntry.type === 'group' ? 'group' : 'user',
                    targetId: peerProfile?.uid || convId,
                    reason: 'Inappropriate behavior / spam',
                    details: `Reported from conversation ${convId}`,
                  });
                  alert('Report submitted for review.');
                }}
                className="w-full px-3.5 py-2 text-left hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 flex items-center gap-2"
              >
                <ShieldAlert className="w-4 h-4" />
                <span>{t(language, 'reportUser')}</span>
              </button>
            </div>
          )}
        </div>
      </header>

      {/* In-chat Search Bar */}
      {showSearch && (
        <div className="px-4 py-2 bg-white dark:bg-[#111B21] border-b border-slate-200 dark:border-slate-800 flex items-center gap-2">
          <Search className="w-4 h-4 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t(language, 'searchInChat')}
            className="flex-1 text-xs bg-transparent focus:outline-none"
          />
          {searchQuery && (
            <button type="button" onClick={() => setSearchQuery('')} className="text-slate-400">
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {/* E2EE Honest Transparency Banner */}
      <div className="px-4 py-2 text-center">
        <p className="inline-flex items-center gap-1.5 text-[11px] text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/50 px-3 py-1 rounded-lg border border-emerald-200/70 dark:border-emerald-900">
          <Lock className="w-3 h-3 shrink-0" />
          <span>
            {inboxEntry.type === 'direct' && peerProfile?.publicKeyJwk
              ? '1-to-1 text messages are end-to-end encrypted (ECDH P-256 + AES-GCM-256). Media files use TLS transport.'
              : 'Group chats and media transfers use TLS + authenticated member access controls.'}
          </span>
        </p>
      </div>

      {/* Messages Feed */}
      <div className="flex-1 overflow-y-auto px-4 py-2 space-y-2.5">
        {messages.length >= msgLimit && (
          <div className="text-center pb-2">
            <button
              type="button"
              onClick={() => setMsgLimit((l) => l + 40)}
              className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline"
            >
              Load older messages
            </button>
          </div>
        )}

        {visibleMessages.map((msg) => {
          const isMine = msg.senderId === myProfile.uid;
          const displayText = getDisplayText(msg);
          const createdMs =
            typeof (msg.createdAt as { toMillis?: () => number })?.toMillis === 'function'
              ? (msg.createdAt as { toMillis: () => number }).toMillis()
              : Date.now();
          const canDeleteForEveryone = isMine && !msg.deletedForEveryone && Date.now() - createdMs < 15 * 60 * 1000;
          const isRead = (msg.readByIds || []).some((id) => id !== myProfile.uid);
          const isDelivered = (msg.deliveredByIds || []).some((id) => id !== myProfile.uid);

          // Group reactions by emoji
          const reactionCounts = new Map<string, number>();
          (msg.reactionEntries || []).forEach((entry) => {
            const parts = entry.split(':');
            const emoji = parts[1];
            if (emoji) reactionCounts.set(emoji, (reactionCounts.get(emoji) || 0) + 1);
          });

          return (
            <div
              key={msg.id}
              className={`flex flex-col ${isMine ? 'items-end' : 'items-start'} group`}
            >
              <div
                className={`relative max-w-[82%] sm:max-w-[68%] rounded-2xl px-3.5 py-2.5 text-sm border transition-colors ${
                  isMine
                    ? 'bg-emerald-600 text-white border-emerald-700 rounded-br-sm'
                    : 'bg-white dark:bg-[#111B21] text-slate-900 dark:text-slate-100 border-slate-200 dark:border-slate-800 rounded-bl-sm'
                }`}
              >
                {/* Group sender name */}
                {!isMine && inboxEntry.type === 'group' && (
                  <p className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 mb-0.5">
                    {msg.senderName}
                  </p>
                )}

                {msg.forwarded && !msg.deletedForEveryone && (
                  <p className={`text-[10px] italic mb-1 ${isMine ? 'text-emerald-100' : 'text-slate-400'}`}>
                    Forwarded
                  </p>
                )}

                {msg.replyPreview && !msg.deletedForEveryone && (
                  <div
                    className={`mb-1.5 px-2.5 py-1.5 rounded-lg text-xs border ${
                      isMine
                        ? 'bg-emerald-700/60 border-emerald-500/40 text-emerald-50'
                        : 'bg-emerald-50/70 dark:bg-[#0B141A] border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    <p className="truncate">{msg.replyPreview}</p>
                  </div>
                )}

                {/* Media Content */}
                {!msg.deletedForEveryone && msg.type === 'image' && msg.mediaUrl && (
                  <button
                    type="button"
                    onClick={() => setLightboxUrl(msg.mediaUrl!)}
                    className="block mb-1.5 overflow-hidden rounded-xl"
                  >
                    <img
                      src={msg.mediaUrl}
                      alt={msg.mediaName || 'Photo'}
                      referrerPolicy="no-referrer"
                      className="max-h-64 w-auto object-cover rounded-xl"
                    />
                  </button>
                )}

                {!msg.deletedForEveryone && msg.type === 'video' && msg.mediaUrl && (
                  <video
                    src={msg.mediaUrl}
                    controls
                    className="max-h-64 rounded-xl mb-1.5 w-full bg-black"
                  />
                )}

                {!msg.deletedForEveryone && (msg.type === 'voice' || msg.type === 'audio') && msg.mediaUrl && (
                  <div className="flex items-center gap-2.5 min-w-[210px] py-1">
                    <button
                      type="button"
                      onClick={() => toggleVoicePlayback(msg)}
                      className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 ${
                        isMine ? 'bg-white text-emerald-700' : 'bg-emerald-600 text-white'
                      }`}
                    >
                      {playingVoiceId === msg.id ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                    </button>
                    <div className="flex-1 space-y-1">
                      <div className={`h-1.5 rounded-full overflow-hidden ${isMine ? 'bg-emerald-800' : 'bg-slate-200 dark:bg-slate-700'}`}>
                        <div
                          className={`h-full transition-all ${isMine ? 'bg-white' : 'bg-emerald-600'}`}
                          style={{ width: `${voiceProgress[msg.id] || 0}%` }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[10px] tabular-nums opacity-80">
                        <span>{formatDuration(msg.audioDuration)}</span>
                        <button
                          type="button"
                          onClick={() => {
                            const next = voiceSpeed === 1 ? 1.5 : voiceSpeed === 1.5 ? 2 : 1;
                            setVoiceSpeed(next);
                            if (audioElRef.current) audioElRef.current.playbackRate = next;
                          }}
                          className="font-mono underline"
                        >
                          {voiceSpeed}x
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {!msg.deletedForEveryone && msg.type === 'file' && msg.mediaUrl && (
                  <div
                    className={`flex items-center gap-3 p-2.5 rounded-xl border ${
                      isMine
                        ? 'bg-emerald-700/50 border-emerald-500/40'
                        : 'bg-slate-50 dark:bg-[#0B141A] border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    <FileText className="w-7 h-7 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium truncate">{msg.mediaName || 'Document'}</p>
                      <p className="text-[10px] opacity-80 tabular-nums">
                        {formatBytes(msg.mediaSize)}
                        {downloadProgress[msg.id] ? ` · ${downloadProgress[msg.id]}%` : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        downloadMediaWithProgress(
                          msg.mediaUrl!,
                          msg.mediaName || 'file',
                          (pct) => setDownloadProgress((p) => ({ ...p, [msg.id]: pct }))
                        )
                      }
                      className="p-2 rounded-lg hover:bg-black/10"
                      title="Download"
                    >
                      <Download className="w-4 h-4" />
                    </button>
                  </div>
                )}

                {/* Text body */}
                {(msg.type === 'text' || msg.deletedForEveryone) && (
                  <p className={`whitespace-pre-wrap break-words leading-relaxed ${msg.deletedForEveryone ? 'italic opacity-75 text-xs' : ''}`}>
                    {displayText}
                  </p>
                )}

                {/* Footer timestamp + receipts */}
                <div className={`flex items-center justify-end gap-1.5 mt-1 text-[10px] tabular-nums ${isMine ? 'text-emerald-100' : 'text-slate-400'}`}>
                  {msg.edited && !msg.deletedForEveryone && <span>{t(language, 'edited')}</span>}
                  <span>{formatMsgTime(msg.createdAt)}</span>
                  {isMine && !msg.deletedForEveryone && (
                    isRead ? (
                      <CheckCheck className="w-3.5 h-3.5 text-emerald-200" />
                    ) : isDelivered ? (
                      <CheckCheck className="w-3.5 h-3.5 opacity-70" />
                    ) : (
                      <Check className="w-3.5 h-3.5 opacity-70" />
                    )
                  )}
                </div>

                {/* Action trigger */}
                {!msg.deletedForEveryone && (
                  <button
                    type="button"
                    onClick={() =>
                      setActiveActionMsgId((prev) => (prev === msg.id ? null : msg.id))
                    }
                    className={`mt-1 text-[10px] opacity-70 hover:opacity-100 underline ${
                      isMine ? 'text-emerald-100' : 'text-slate-400'
                    }`}
                  >
                    Actions
                  </button>
                )}

                {/* Reaction chips */}
                {reactionCounts.size > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {Array.from(reactionCounts.entries()).map(([emoji, count]) => (
                      <button
                        key={emoji}
                        type="button"
                        onClick={() =>
                          toggleMessageReaction(convId, msg.id, msg.reactionEntries || [], myProfile.uid, emoji)
                        }
                        className="px-1.5 py-0.5 rounded-md text-xs bg-white/90 dark:bg-slate-800 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700"
                      >
                        {emoji} {count > 1 ? count : ''}
                      </button>
                    ))}
                  </div>
                )}

                {/* Message Action Popover */}
                {activeActionMsgId === msg.id && (
                  <div
                    className={`mt-2 p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] text-slate-800 dark:text-slate-100 shadow-lg space-y-1.5 z-20`}
                  >
                    <div className="flex items-center gap-1 pb-1 border-b border-slate-100 dark:border-slate-800">
                      {EMOJI_CHOICES.slice(0, 6).map((emoji) => (
                        <button
                          key={emoji}
                          type="button"
                          onClick={() => {
                            toggleMessageReaction(convId, msg.id, msg.reactionEntries || [], myProfile.uid, emoji);
                            setActiveActionMsgId(null);
                          }}
                          className="p-1 hover:bg-emerald-50 dark:hover:bg-slate-800 rounded text-sm"
                        >
                          {emoji}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap gap-1 text-xs">
                      <button
                        type="button"
                        onClick={() => {
                          setReplyTo(msg);
                          setActiveActionMsgId(null);
                        }}
                        className="px-2 py-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1"
                      >
                        <Reply className="w-3.5 h-3.5" /> {t(language, 'reply')}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setForwardingMsg(msg);
                          setActiveActionMsgId(null);
                        }}
                        className="px-2 py-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1"
                      >
                        <Forward className="w-3.5 h-3.5" /> {t(language, 'forward')}
                      </button>
                      {msg.type === 'text' && (
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard?.writeText(displayText);
                            setActiveActionMsgId(null);
                          }}
                          className="px-2 py-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1"
                        >
                          <Copy className="w-3.5 h-3.5" /> {t(language, 'copy')}
                        </button>
                      )}
                      {isMine && msg.type === 'text' && (
                        <button
                          type="button"
                          onClick={() => {
                            setEditingMsg(msg);
                            setDraft(displayText);
                            setActiveActionMsgId(null);
                          }}
                          className="px-2 py-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1"
                        >
                          <Edit3 className="w-3.5 h-3.5" /> {t(language, 'edit')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          deleteMessageForMe(convId, msg.id, msg.deletedForIds || [], myProfile.uid);
                          setActiveActionMsgId(null);
                        }}
                        className="px-2 py-1 rounded hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 flex items-center gap-1"
                      >
                        <Trash2 className="w-3.5 h-3.5" /> {t(language, 'deleteForMe')}
                      </button>
                      {canDeleteForEveryone && (
                        <button
                          type="button"
                          onClick={() => {
                            deleteMessageForEveryone(convId, msg.id);
                            setActiveActionMsgId(null);
                          }}
                          className="px-2 py-1 rounded hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-600 flex items-center gap-1"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> {t(language, 'deleteForEveryone')}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {/* Upload Progress / Retry Bar */}
      {uploadState && (
        <div className="px-4 py-2 bg-emerald-50 dark:bg-emerald-950/40 border-t border-emerald-200 dark:border-emerald-900 flex items-center justify-between gap-3 text-xs">
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">
              {uploadState.error
                ? `Failed: ${uploadState.file.name} (${uploadState.error})`
                : `Uploading ${uploadState.file.name} (${uploadState.progress}%)`}
            </p>
            {!uploadState.error && (
              <div className="h-1.5 bg-emerald-200 dark:bg-emerald-900 rounded-full mt-1 overflow-hidden">
                <div className="h-full bg-emerald-600 transition-all" style={{ width: `${uploadState.progress}%` }} />
              </div>
            )}
          </div>
          {uploadState.error ? (
            <button
              type="button"
              onClick={() => startFileUpload(uploadState.file)}
              className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white flex items-center gap-1"
            >
              <RotateCcw className="w-3.5 h-3.5" /> Retry
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                uploadState.handle.cancel();
                setUploadState(null);
              }}
              className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700"
            >
              Cancel
            </button>
          )}
        </div>
      )}

      {/* Reply / Edit Banner */}
      {(replyTo || editingMsg) && (
        <div className="px-4 py-2 bg-white dark:bg-[#111B21] border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
          <div className="min-w-0">
            <p className="font-semibold text-emerald-600">
              {editingMsg ? 'Editing message' : `Replying to ${replyTo?.senderName}`}
            </p>
            <p className="truncate text-slate-500">
              {editingMsg ? getDisplayText(editingMsg) : replyTo ? getDisplayText(replyTo) : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setReplyTo(null);
              setEditingMsg(null);
              setDraft('');
            }}
            className="p-1.5 text-slate-400"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Voice Recording Preview */}
      {recordedPreview && (
        <div className="px-4 py-2.5 bg-emerald-50 dark:bg-emerald-950/30 border-t border-emerald-200 dark:border-emerald-900 flex items-center justify-between gap-3">
          <audio src={recordedPreview.url} controls className="h-9 flex-1" />
          <button
            type="button"
            onClick={() => {
              URL.revokeObjectURL(recordedPreview.url);
              setRecordedPreview(null);
            }}
            className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 text-xs"
          >
            Discard
          </button>
          <button
            type="button"
            onClick={sendRecordedVoice}
            className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold"
          >
            Send Voice
          </button>
        </div>
      )}

      {/* Message Composer */}
      {!canPost ? (
        <div className="px-4 py-3 bg-white dark:bg-[#111B21] border-t border-slate-200 dark:border-slate-800 text-center text-xs text-slate-500">
          {isBlocked
            ? 'You have blocked this contact. Unblock to send messages.'
            : 'Only group administrators can send messages in this group.'}
        </div>
      ) : (
        <form
          onSubmit={handleSendText}
          className="relative p-3 bg-white dark:bg-[#111B21] border-t border-slate-200 dark:border-slate-800 flex items-center gap-2 shrink-0"
        >
          {showEmojiPicker && (
            <div className="absolute bottom-16 left-3 p-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111B21] shadow-lg flex gap-1.5 z-20">
              {EMOJI_CHOICES.map((e) => (
                <button
                  key={e}
                  type="button"
                  onClick={() => {
                    setDraft((d) => d + e);
                    setShowEmojiPicker(false);
                  }}
                  className="p-1.5 hover:bg-emerald-50 dark:hover:bg-slate-800 rounded-lg text-lg"
                >
                  {e}
                </button>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowEmojiPicker((v) => !v)}
            className="p-2.5 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-500"
            title="Emoji"
          >
            <Smile className="w-5 h-5" />
          </button>

          <label
            className="p-2.5 rounded-xl hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-500 cursor-pointer"
            title="Attach photo, video, audio, PDF, Word, Excel"
          >
            <Paperclip className="w-5 h-5" />
            <input
              type="file"
              accept="image/*,video/*,audio/*,.pdf,.doc,.docx,.xls,.xlsx,.txt,.zip"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) startFileUpload(file);
                e.target.value = '';
              }}
            />
          </label>

          {isRecording ? (
            <div className="flex-1 flex items-center justify-between px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs">
              <span className="text-rose-600 dark:text-rose-400 font-semibold tabular-nums">
                Recording... {formatDuration(recordSeconds)}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => stopRecording(true)}
                  className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => stopRecording(false)}
                  className="p-1.5 rounded-lg bg-emerald-600 text-white"
                >
                  <Square className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ) : (
            <input
              type="text"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                emitTyping(e.target.value.length > 0);
              }}
              placeholder={t(language, 'typeMessage')}
              className="flex-1 px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          )}

          {draft.trim() ? (
            <button
              type="submit"
              className="p-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white transition-colors"
              aria-label={t(language, 'send')}
            >
              <Send className="w-5 h-5" />
            </button>
          ) : (
            !isRecording && (
              <button
                type="button"
                onClick={handleStartRecording}
                className="p-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white transition-colors"
                title="Record voice message"
              >
                <Mic className="w-5 h-5" />
              </button>
            )
          )}
        </form>
      )}

      {/* Image Lightbox */}
      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4"
        >
          <img
            src={lightboxUrl}
            alt="Preview"
            referrerPolicy="no-referrer"
            className="max-w-full max-h-full rounded-xl object-contain"
          />
        </div>
      )}

      {/* Forward Message Modal */}
      {forwardingMsg && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="max-w-sm w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-sm">Forward Message To</h3>
              <button type="button" onClick={() => setForwardingMsg(null)}>
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
              {allInboxEntries.map((entry) => (
                <button
                  key={entry.convId}
                  type="button"
                  onClick={() => handleForwardTo(entry)}
                  className="w-full py-2.5 px-2 text-left text-sm hover:bg-emerald-50 dark:hover:bg-slate-800 rounded-lg flex items-center justify-between"
                >
                  <span className="truncate font-medium">{entry.title}</span>
                  <Forward className="w-4 h-4 text-emerald-600" />
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
