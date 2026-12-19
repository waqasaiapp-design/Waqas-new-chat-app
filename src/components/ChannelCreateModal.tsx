import React, { useRef, useState } from 'react';
import { Camera, Globe, Loader2, Lock, X } from 'lucide-react';
import {
  CHANNEL_CATEGORIES,
  Channel,
  ChannelCategory,
  ChannelVisibility,
} from '../types/channel';
import { Language, UserProfile } from '../types/chat';
import { createChannel, updateChannelDetails } from '../lib/channelService';
import { CHANNEL_DESC_MAX, CHANNEL_NAME_MAX } from '../lib/channelUtils';
import { formatAppError } from '../lib/firebase';
import { uploadProfilePhoto } from '../lib/mediaUpload';

interface ChannelCreateModalProps {
  myProfile: UserProfile;
  language: Language;
  editingChannel?: Channel | null;
  onClose: () => void;
  onSaved: (channel: Channel) => void;
}

export const ChannelCreateModal: React.FC<ChannelCreateModalProps> = ({
  myProfile,
  language,
  editingChannel,
  onClose,
  onSaved,
}) => {
  const isUr = language === 'ur';
  const [name, setName] = useState(editingChannel?.name || '');
  const [description, setDescription] = useState(editingChannel?.description || '');
  const [category, setCategory] = useState<ChannelCategory>(editingChannel?.category || 'general');
  const [visibility, setVisibility] = useState<ChannelVisibility>(
    editingChannel?.visibility || 'public'
  );
  const [inviteEnabled, setInviteEnabled] = useState(editingChannel?.inviteEnabled !== false);
  const [photoUrl, setPhotoUrl] = useState(editingChannel?.photoUrl || '');
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement | null>(null);

  const handlePickPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError('');
    setUploadPct(0);
    try {
      const handle = uploadProfilePhoto(file, myProfile.uid, (pct) => setUploadPct(pct));
      const uploaded = await handle.promise;
      setPhotoUrl(uploaded.mediaUrl);
      setUploadPct(null);
    } catch (err) {
      setUploadPct(null);
      setError(formatAppError(err, 'storage'));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const cleanName = name.trim();
    if (!cleanName) {
      setError(isUr ? 'چینل کا نام درج کریں۔' : 'Please enter a channel name.');
      return;
    }
    setSaving(true);
    try {
      if (editingChannel) {
        const res = await updateChannelDetails({
          channel: editingChannel,
          name: cleanName,
          description,
          photoUrl,
          category,
          visibility,
          inviteEnabled,
        });
        onSaved({
          ...editingChannel,
          name: cleanName,
          nameLower: cleanName.toLowerCase(),
          description: description.trim(),
          photoUrl,
          category,
          visibility,
          inviteEnabled,
          inviteCode: res.inviteCode,
        });
      } else {
        const created = await createChannel({
          owner: myProfile,
          name: cleanName,
          description,
          photoUrl,
          category,
          visibility,
        });
        onSaved(created);
      }
    } catch (err) {
      setError(formatAppError(err, 'firestore'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-3xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 p-5 space-y-4 shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-display font-bold text-base text-slate-900 dark:text-white">
            {editingChannel
              ? isUr
                ? 'چینل کی ترتیبات تبدیل کریں'
                : 'Edit Channel'
              : isUr
                ? 'نیا چینل بنائیں'
                : 'Create Channel'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Channel avatar picker */}
        <div className="flex flex-col items-center gap-2">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="relative w-20 h-20 rounded-full bg-emerald-100 dark:bg-emerald-950 border-2 border-dashed border-emerald-400 flex items-center justify-center overflow-hidden hover:opacity-90"
            title={isUr ? 'چینل تصویر منتخب کریں' : 'Choose channel photo'}
          >
            {photoUrl ? (
              <img
                src={photoUrl}
                alt={name || 'Channel'}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              <Camera className="w-6 h-6 text-emerald-700 dark:text-emerald-300" />
            )}
            {uploadPct !== null && (
              <span className="absolute inset-0 bg-black/55 text-white text-xs font-bold flex items-center justify-center">
                {uploadPct}%
              </span>
            )}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif"
            onChange={handlePickPhoto}
            className="hidden"
          />
          <span className="text-[11px] text-slate-500">
            {isUr ? 'چینل پروفائل تصویر (اختیاری)' : 'Channel profile picture (optional)'}
          </span>
        </div>

        <div className="space-y-3">
          <div>
            <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
              {isUr ? 'چینل کا نام' : 'Channel name'} *
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={CHANNEL_NAME_MAX}
              placeholder={isUr ? 'مثلاً: وقاص ٹیک نیوز' : 'e.g. Waqas Tech News'}
              className="mt-1 w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
              required
            />
          </div>

          <div>
            <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
              {isUr ? 'تفصیل' : 'Description'}
            </label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={CHANNEL_DESC_MAX}
              rows={3}
              placeholder={
                isUr
                  ? 'لوگوں کو بتائیں کہ آپ کے چینل میں کیا ملے گا...'
                  : 'Tell followers what updates this channel shares...'
              }
              className="mt-1 w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500 resize-none"
            />
          </div>

          <div>
            <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
              {isUr ? 'کیٹیگری' : 'Category'}
            </label>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as ChannelCategory)}
              className="mt-1 w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs focus:outline-none focus:ring-2 focus:ring-emerald-500"
            >
              {CHANNEL_CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {isUr ? c.labelUr : c.labelEn}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
              {isUr ? 'رازداری' : 'Privacy'}
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setVisibility('public')}
                className={`p-2.5 rounded-xl border text-left flex items-start gap-2 text-xs ${
                  visibility === 'public'
                    ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                <Globe className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">{isUr ? 'پبلک' : 'Public'}</p>
                  <p className="text-[10px] opacity-75">
                    {isUr ? 'تلاش اور فالو کے لیے کھلا' : 'Discoverable in search'}
                  </p>
                </div>
              </button>
              <button
                type="button"
                onClick={() => setVisibility('private')}
                className={`p-2.5 rounded-xl border text-left flex items-start gap-2 text-xs ${
                  visibility === 'private'
                    ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                <Lock className="w-4 h-4 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">{isUr ? 'پرائیویٹ' : 'Private'}</p>
                  <p className="text-[10px] opacity-75">
                    {isUr ? 'صرف لنک / QR کے ذریعے' : 'Invite link or QR only'}
                  </p>
                </div>
              </button>
            </div>
          </div>

          {editingChannel && (
            <label className="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs cursor-pointer">
              <span>{isUr ? 'انوائٹ لنک اور QR فعال رکھیں' : 'Enable invite link & QR'}</span>
              <input
                type="checkbox"
                checked={inviteEnabled}
                onChange={(e) => setInviteEnabled(e.target.checked)}
                className="accent-emerald-600 w-4 h-4"
              />
            </label>
          )}
        </div>

        {error && (
          <p className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs">
            {error}
          </p>
        )}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="flex-1 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold"
          >
            {isUr ? 'منسوخ' : 'Cancel'}
          </button>
          <button
            type="submit"
            disabled={saving || uploadPct !== null}
            className="flex-1 py-2.5 rounded-xl bg-[#00A884] hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-60"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>
              {editingChannel
                ? isUr
                  ? 'محفوظ کریں'
                  : 'Save Changes'
                : isUr
                  ? 'چینل بنائیں'
                  : 'Create Channel'}
            </span>
          </button>
        </div>
      </form>
    </div>
  );
};
