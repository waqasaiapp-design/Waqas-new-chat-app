import React, { useEffect, useState } from 'react';
import { Eye, Image as ImageIcon, Plus, Trash2, Type, X } from 'lucide-react';
import { t } from '../i18n/translations';
import {
  deleteStatusUpdate,
  getStatusViewers,
  publishStatusUpdate,
  recordStatusView,
  subscribeActiveStatuses,
} from '../lib/chatService';
import { uploadMediaFile } from '../lib/mediaUpload';
import { Language, StatusUpdate, StatusViewer, UserProfile } from '../types/chat';

interface UpdatesPanelProps {
  myProfile: UserProfile;
  language: Language;
}

const BG_PALETTE = ['#15803D', '#0F766E', '#1D4ED8', '#7C3AED', '#B45309', '#BE123C'];

export const UpdatesPanel: React.FC<UpdatesPanelProps> = ({ myProfile, language }) => {
  const [statuses, setStatuses] = useState<StatusUpdate[]>([]);
  const [viewedIds, setViewedIds] = useState<Set<string>>(() => {
    try {
      const saved = localStorage.getItem(`waqas_viewed_statuses_${myProfile.uid}`);
      return new Set(saved ? JSON.parse(saved) : []);
    } catch {
      return new Set();
    }
  });

  const [showComposer, setShowComposer] = useState(false);
  const [composeType, setComposeType] = useState<'text' | 'media'>('text');
  const [statusText, setStatusText] = useState('');
  const [bgColor, setBgColor] = useState(BG_PALETTE[0]);
  const [caption, setCaption] = useState('');
  const [privacy, setPrivacy] = useState<'contacts' | 'everyone'>(myProfile.privacyStatus);
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [publishing, setPublishing] = useState(false);

  const [activeStatus, setActiveStatus] = useState<StatusUpdate | null>(null);
  const [viewers, setViewers] = useState<StatusViewer[]>([]);

  useEffect(() => {
    return subscribeActiveStatuses(setStatuses);
  }, []);

  const myStatuses = statuses.filter((s) => s.uid === myProfile.uid);
  const peerStatuses = statuses.filter((s) => s.uid !== myProfile.uid);
  const recentPeerStatuses = peerStatuses.filter((s) => !viewedIds.has(s.id));
  const viewedPeerStatuses = peerStatuses.filter((s) => viewedIds.has(s.id));

  const openStatus = async (st: StatusUpdate) => {
    setActiveStatus(st);
    setViewers([]);
    if (st.uid === myProfile.uid) {
      const list = await getStatusViewers(st.id);
      setViewers(list);
    } else {
      await recordStatusView(st.id, myProfile);
      setViewedIds((prev) => {
        const next = new Set(prev);
        next.add(st.id);
        localStorage.setItem(
          `waqas_viewed_statuses_${myProfile.uid}`,
          JSON.stringify(Array.from(next))
        );
        return next;
      });
    }
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setPublishing(true);
    try {
      if (composeType === 'text') {
        if (!statusText.trim()) return;
        await publishStatusUpdate({
          myProfile,
          type: 'text',
          text: statusText.trim(),
          bgColor,
          mediaUrl: '',
          caption: '',
          privacy,
        });
      } else if (mediaFile) {
        const handle = uploadMediaFile(mediaFile, mediaFile.name);
        const uploaded = await handle.promise;
        await publishStatusUpdate({
          myProfile,
          type: uploaded.mediaMime.startsWith('video/') ? 'video' : 'image',
          text: '',
          bgColor,
          mediaUrl: uploaded.mediaUrl,
          caption: caption.trim(),
          privacy,
        });
      }
      setStatusText('');
      setCaption('');
      setMediaFile(null);
      setShowComposer(false);
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-6 max-w-3xl mx-auto w-full space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-display text-xl font-bold">{t(language, 'updates')}</h2>
          <p className="text-xs text-slate-500">Statuses expire automatically after 24 hours</p>
        </div>
        <button
          type="button"
          onClick={() => setShowComposer(true)}
          className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1.5"
        >
          <Plus className="w-4 h-4" />
          <span>{t(language, 'addStatus')}</span>
        </button>
      </div>

      {/* My Status */}
      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-slate-500">{t(language, 'myStatus')}</h3>
        {myStatuses.length === 0 ? (
          <button
            type="button"
            onClick={() => setShowComposer(true)}
            className="w-full p-4 rounded-2xl border border-dashed border-emerald-300 dark:border-emerald-800 text-left flex items-center gap-3 hover:bg-emerald-50/40 dark:hover:bg-slate-900"
          >
            <div className="w-11 h-11 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 flex items-center justify-center">
              <Plus className="w-5 h-5" />
            </div>
            <div>
              <p className="text-sm font-medium">Share a 24-hour update</p>
              <p className="text-xs text-slate-500">Text, photo, or short video status</p>
            </div>
          </button>
        ) : (
          <div className="space-y-2">
            {myStatuses.map((st) => (
              <div
                key={st.id}
                className="p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex items-center justify-between gap-3"
              >
                <button
                  type="button"
                  onClick={() => openStatus(st)}
                  className="flex items-center gap-3 text-left flex-1 min-w-0"
                >
                  <div
                    className="w-11 h-11 rounded-full border-2 border-emerald-500 flex items-center justify-center text-white text-xs font-bold shrink-0 overflow-hidden"
                    style={{ backgroundColor: st.bgColor }}
                  >
                    {st.type === 'image' && st.mediaUrl ? (
                      <img src={st.mediaUrl} alt="" referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                    ) : (
                      st.type.toUpperCase()
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">
                      {st.type === 'text' ? st.text : st.caption || `${st.type} update`}
                    </p>
                    <p className="text-xs text-slate-500">Privacy: {st.privacy}</p>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => deleteStatusUpdate(st.id)}
                  className="p-2 rounded-lg text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                  title="Delete status"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Recent Updates */}
      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-slate-500">{t(language, 'recentStatus')}</h3>
        {recentPeerStatuses.length === 0 ? (
          <p className="text-xs text-slate-400 py-2">No unseen status updates right now.</p>
        ) : (
          <div className="space-y-2">
            {recentPeerStatuses.map((st) => (
              <button
                key={st.id}
                type="button"
                onClick={() => openStatus(st)}
                className="w-full p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex items-center gap-3 text-left hover:bg-emerald-50/40 dark:hover:bg-slate-900"
              >
                <div className="w-11 h-11 rounded-full border-2 border-emerald-500 p-0.5 shrink-0 overflow-hidden">
                  <div className="w-full h-full rounded-full bg-emerald-100 dark:bg-emerald-950 flex items-center justify-center font-semibold text-emerald-700 overflow-hidden">
                    {st.authorPhoto ? (
                      <img src={st.authorPhoto} alt={st.authorName} referrerPolicy="no-referrer" className="w-full h-full object-cover" />
                    ) : (
                      st.authorName.slice(0, 1).toUpperCase()
                    )}
                  </div>
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold truncate">{st.authorName}</p>
                  <p className="text-xs text-slate-500 truncate">{st.caption || st.text || st.type}</p>
                </div>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Viewed Updates */}
      {viewedPeerStatuses.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-500">{t(language, 'viewedStatus')}</h3>
          <div className="space-y-2">
            {viewedPeerStatuses.map((st) => (
              <button
                key={st.id}
                type="button"
                onClick={() => openStatus(st)}
                className="w-full p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] flex items-center gap-3 text-left opacity-75"
              >
                <div className="w-11 h-11 rounded-full border-2 border-slate-300 dark:border-slate-700 flex items-center justify-center font-semibold">
                  {st.authorName.slice(0, 1).toUpperCase()}
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold truncate">{st.authorName}</p>
                  <p className="text-xs text-slate-500 truncate">{st.caption || st.text || st.type}</p>
                </div>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Composer Modal */}
      {showComposer && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handlePublish}
            className="max-w-md w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display font-bold text-base">Create 24-Hour Status</h3>
              <button type="button" onClick={() => setShowComposer(false)}>
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-slate-100 dark:bg-[#0B141A]">
              <button
                type="button"
                onClick={() => setComposeType('text')}
                className={`py-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 ${
                  composeType === 'text' ? 'bg-white dark:bg-emerald-700 shadow-sm' : ''
                }`}
              >
                <Type className="w-4 h-4" /> Text
              </button>
              <button
                type="button"
                onClick={() => setComposeType('media')}
                className={`py-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 ${
                  composeType === 'media' ? 'bg-white dark:bg-emerald-700 shadow-sm' : ''
                }`}
              >
                <ImageIcon className="w-4 h-4" /> Photo / Video
              </button>
            </div>

            {composeType === 'text' ? (
              <>
                <textarea
                  rows={4}
                  required
                  maxLength={700}
                  value={statusText}
                  onChange={(e) => setStatusText(e.target.value)}
                  placeholder="Share an update..."
                  style={{ backgroundColor: bgColor }}
                  className="w-full p-4 rounded-xl text-white placeholder-white/70 text-center text-base font-medium focus:outline-none"
                />
                <div className="flex items-center gap-2">
                  {BG_PALETTE.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setBgColor(c)}
                      style={{ backgroundColor: c }}
                      className={`w-7 h-7 rounded-full border-2 ${
                        bgColor === c ? 'border-slate-900 dark:border-white scale-110' : 'border-transparent'
                      }`}
                    />
                  ))}
                </div>
              </>
            ) : (
              <div className="space-y-3">
                <input
                  type="file"
                  accept="image/*,video/*"
                  required
                  onChange={(e) => setMediaFile(e.target.files?.[0] || null)}
                  className="text-xs w-full"
                />
                <input
                  type="text"
                  maxLength={300}
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  placeholder="Add a caption..."
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
                />
              </div>
            )}

            <div className="flex items-center justify-between text-xs">
              <span className="text-slate-500">Status Privacy</span>
              <select
                value={privacy}
                onChange={(e) => setPrivacy(e.target.value as 'contacts' | 'everyone')}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A]"
              >
                <option value="contacts">Contacts</option>
                <option value="everyone">Everyone on WAQAS CHAT</option>
              </select>
            </div>

            <button
              type="submit"
              disabled={publishing}
              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold"
            >
              {publishing ? 'Publishing...' : 'Publish Status'}
            </button>
          </form>
        </div>
      )}

      {/* Fullscreen Status Viewer */}
      {activeStatus && (
        <div className="fixed inset-0 z-50 bg-black text-white flex flex-col justify-between p-6">
          <div className="flex items-center justify-between">
            <div>
              <p className="font-semibold text-sm">{activeStatus.authorName}</p>
              <p className="text-xs text-slate-400">24h Status</p>
            </div>
            <button type="button" onClick={() => setActiveStatus(null)} className="p-2">
              <X className="w-6 h-6" />
            </button>
          </div>

          <div
            className="flex-1 my-4 rounded-2xl flex items-center justify-center overflow-hidden p-6"
            style={{ backgroundColor: activeStatus.type === 'text' ? activeStatus.bgColor : '#000' }}
          >
            {activeStatus.type === 'text' && (
              <p className="text-2xl font-medium text-center max-w-xl whitespace-pre-wrap">
                {activeStatus.text}
              </p>
            )}
            {activeStatus.type === 'image' && activeStatus.mediaUrl && (
              <img src={activeStatus.mediaUrl} alt="" referrerPolicy="no-referrer" className="max-h-full object-contain" />
            )}
            {activeStatus.type === 'video' && activeStatus.mediaUrl && (
              <video src={activeStatus.mediaUrl} controls autoPlay className="max-h-full" />
            )}
          </div>

          <div className="text-center space-y-2">
            {activeStatus.caption && <p className="text-sm">{activeStatus.caption}</p>}
            {activeStatus.uid === myProfile.uid && (
              <div className="text-xs text-slate-300 inline-flex items-center gap-1.5">
                <Eye className="w-4 h-4 text-emerald-400" />
                <span>Viewed by {viewers.length}: {viewers.map((v) => v.viewerName).join(', ') || 'No views yet'}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
