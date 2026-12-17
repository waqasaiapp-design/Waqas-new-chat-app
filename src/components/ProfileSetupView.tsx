import React, { useState } from 'react';
import { User, signOut } from 'firebase/auth';
import { Camera, Check, AlertCircle } from 'lucide-react';
import { auth, formatAppError } from '../lib/firebase';
import { createInitialUserProfile, generateWaqasId, isUsernameAvailable } from '../lib/chatService';
import { uploadProfilePhoto } from '../lib/mediaUpload';
import { Language, ThemeMode, UserPrivateInfo, UserProfile } from '../types/chat';

interface ProfileSetupViewProps {
  user: User;
  language: Language;
  theme: ThemeMode;
  onCompleted: (profile: UserProfile, privateInfo: UserPrivateInfo) => void;
}

export const ProfileSetupView: React.FC<ProfileSetupViewProps> = ({
  user,
  language,
  theme,
  onCompleted,
}) => {
  const candidateUsername = (
    user.displayName?.toLowerCase().replace(/[^a-z0-9_.]/g, '') ||
    user.email?.split('@')[0]?.toLowerCase().replace(/[^a-z0-9_.]/g, '') ||
    ''
  ).slice(0, 24);
  const defaultUsername =
    candidateUsername.length >= 3
      ? candidateUsername
      : `user_${user.uid.slice(0, 6).toLowerCase()}`;

  const [fullName, setFullName] = useState(user.displayName || '');
  const [username, setUsername] = useState(defaultUsername);
  const [about, setAbout] = useState('Available on WAQAS CHAT');
  const [photoUrl, setPhotoUrl] = useState((user.photoURL || '').slice(0, 1000));
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const authMethod: 'email' | 'phone' | 'google' = user.providerData.some(
    (p) => p.providerId === 'phone'
  )
    ? 'phone'
    : user.providerData.some((p) => p.providerId === 'google.com')
      ? 'google'
      : 'email';

  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploading(true);
    setError('');
    try {
      const task = uploadProfilePhoto(file, user.uid);
      const res = await task.promise;
      setPhotoUrl(res.mediaUrl);
    } catch (err) {
      setError(formatAppError(err, 'storage'));
    } finally {
      setUploading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!fullName.trim()) {
      setError('Full name is required.');
      return;
    }
    const cleanUser = username.trim().toLowerCase();
    if (!/^[a-z0-9_.]{3,32}$/.test(cleanUser)) {
      setError('Username must be 3–32 characters (letters, numbers, underscore, or dot).');
      return;
    }

    setSaving(true);
    try {
      const available = await isUsernameAvailable(cleanUser, user.uid);
      if (!available) {
        setError('That username is already taken.');
        setSaving(false);
        return;
      }

      const result = await createInitialUserProfile({
        user,
        fullName,
        username: cleanUser,
        about,
        photoUrl,
        authMethod,
        language,
        theme,
      });
      onCompleted(result.profile, result.privateInfo);
    } catch (err) {
      setError(formatAppError(err, 'firestore'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen bg-emerald-50/40 dark:bg-[#0B141A] text-slate-900 dark:text-slate-100 flex items-center justify-center p-6">
      <div className="max-w-lg w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-6 sm:p-8 space-y-6">
        <div className="space-y-1">
          <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
            WAQAS CHAT ID: <span className="font-mono">{generateWaqasId(user.uid)}</span>
          </p>
          <h1 className="font-display text-2xl font-bold">Complete Your Profile</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Set up your public identity before entering WAQAS CHAT.
          </p>
        </div>

        {error && (
          <div className="p-3 rounded-xl border border-rose-200 dark:border-rose-900 bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex items-center gap-4">
            <div className="relative w-20 h-20 rounded-full bg-emerald-100 dark:bg-emerald-950 border border-emerald-200 dark:border-emerald-800 overflow-hidden flex items-center justify-center shrink-0">
              {photoUrl ? (
                <img
                  src={photoUrl}
                  alt="Avatar preview"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-cover"
                />
              ) : (
                <span className="text-2xl font-bold text-emerald-700 dark:text-emerald-300">
                  {(fullName || 'W').slice(0, 1).toUpperCase()}
                </span>
              )}
            </div>
            <div className="space-y-1.5">
              <label className="inline-flex items-center gap-2 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium cursor-pointer hover:bg-emerald-50 dark:hover:bg-slate-800">
                <Camera className="w-4 h-4 text-emerald-600" />
                <span>{uploading ? 'Uploading...' : 'Upload Profile Photo'}</span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif"
                  className="hidden"
                  onChange={handleAvatarUpload}
                />
              </label>
              <label className="inline-flex items-center gap-2 ml-2 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium cursor-pointer hover:bg-emerald-50 dark:hover:bg-slate-800">
                <Camera className="w-4 h-4 text-emerald-600" />
                <span>Take Photo</span>
                <input
                  type="file"
                  accept="image/*"
                  capture="user"
                  className="hidden"
                  onChange={handleAvatarUpload}
                />
              </label>
              <p className="text-[11px] text-slate-400">
                {user.email ? `Verified Email: ${user.email}` : `Verified Phone: ${user.phoneNumber}`}
              </p>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
              Full Name
            </label>
            <input
              type="text"
              required
              maxLength={80}
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Waqas Ahmad"
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
              Unique Username
            </label>
            <input
              type="text"
              required
              maxLength={32}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="waqas_pos"
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1.5">
              About
            </label>
            <input
              type="text"
              maxLength={200}
              value={about}
              onChange={(e) => setAbout(e.target.value)}
              placeholder="Available on WAQAS CHAT"
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div className="flex gap-3 pt-2">
            <button
              type="button"
              onClick={() => signOut(auth)}
              className="px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
            >
              Sign Out
            </button>
            <button
              type="submit"
              disabled={saving || uploading}
              className="flex-1 py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold flex items-center justify-center gap-2"
            >
              <Check className="w-4 h-4" />
              <span>{saving ? 'Creating Profile...' : 'Enter WAQAS CHAT'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
