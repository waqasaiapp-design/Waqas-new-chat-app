import React, { useEffect, useState } from 'react';
import {
  EmailAuthProvider,
  GoogleAuthProvider,
  linkWithPopup,
  reauthenticateWithCredential,
  signOut,
  updatePassword,
} from 'firebase/auth';
import {
  Bell,
  Camera,
  Database,
  Fingerprint,
  Globe,
  HelpCircle,
  Info,
  KeyRound,
  Lock,
  LogOut,
  MessageCircle,
  Moon,
  Palette,
  Shield,
  Smartphone,
  Sun,
  Trash2,
  User,
} from 'lucide-react';
import { LinkedDevicesSection } from './LinkedDevicesSection';
import { PWAInstallButton } from './PWAControls';
import { StatusPrivacySettings } from './StatusPrivacySettings';
import { WallpaperPickerModal } from './WallpaperPickerModal';
import { WhatsAppConnectSection } from './WhatsAppConnectSection';
import { t } from '../i18n/translations';
import {
  clearLocalBiometricCredential,
  isWebAuthnSupported,
  registerLocalBiometricCredential,
} from '../lib/biometrics';
import {
  deleteAccountPermanently,
  updatePrivatePreferences,
  updateUserProfile,
} from '../lib/chatService';
import { formatAuthErrorMessage } from '../lib/authResilience';
import { hashAppPin } from '../lib/crypto';
import { activeFirebaseProjectId, auth, formatAppError, runAuthOperation } from '../lib/firebase';
import { uploadProfilePhoto } from '../lib/mediaUpload';
import {
  PushRegistrationStatus,
  registerWebPushNotifications,
  showServiceWorkerNotification,
  syncPushPrefsToServiceWorker,
} from '../lib/pushService';
import {
  ContactRecord,
  FriendRecord,
  Language,
  PrivacyScope,
  ThemeMode,
  UserPrivateInfo,
  UserProfile,
} from '../types/chat';

interface SettingsPanelProps {
  myProfile: UserProfile;
  privateInfo: UserPrivateInfo | null;
  contacts: ContactRecord[];
  friends?: FriendRecord[];
  language: Language;
  theme: ThemeMode;
  initialSection?: SettingsSection;
  onLanguageChange: (lang: Language) => void;
  onThemeChange: (theme: ThemeMode) => void;
  onProfileUpdated: () => Promise<void>;
  onLockNow?: () => void;
  onSignOut?: () => Promise<void>;
}

export type SettingsSection =
  | 'profile'
  | 'account'
  | 'linkedDevices'
  | 'whatsapp'
  | 'statusPrivacy'
  | 'privacy'
  | 'security'
  | 'notifications'
  | 'storage'
  | 'appearance'
  | 'about';

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  myProfile,
  privateInfo,
  contacts,
  friends = [],
  language,
  theme,
  initialSection,
  onLanguageChange,
  onThemeChange,
  onProfileUpdated,
  onLockNow,
  onSignOut,
}) => {
  const [section, setSection] = useState<SettingsSection>(initialSection || 'profile');
  const [statusBanner, setStatusBanner] = useState('');
  const [errorBanner, setErrorBanner] = useState('');
  const [showWallpaperModal, setShowWallpaperModal] = useState(false);
  const [pushStatus, setPushStatus] = useState<PushRegistrationStatus | null>(null);
  const [checkingPush, setCheckingPush] = useState(false);

  useEffect(() => {
    if (initialSection) {
      setSection(initialSection);
    }
  }, [initialSection]);

  const currentPushPrefs = {
    notifySound: privateInfo?.notifySound !== false,
    notifyVibrate: privateInfo?.notifyVibrate !== false,
    hideLockedPreviews: privateInfo?.hideLockedPreviews !== false,
  };

  useEffect(() => {
    if (section !== 'notifications') return;
    let active = true;
    registerWebPushNotifications(myProfile.uid, currentPushPrefs, false).then((st) => {
      if (active) setPushStatus(st);
    });
    return () => {
      active = false;
    };
  }, [section, myProfile.uid, privateInfo?.notifySound, privateInfo?.notifyVibrate, privateInfo?.hideLockedPreviews]);

  // Profile edit state
  const [fullName, setFullName] = useState(myProfile.fullName);
  const [username, setUsername] = useState(myProfile.username);
  const [about, setAbout] = useState(myProfile.about);
  const [photoUrl, setPhotoUrl] = useState(myProfile.photoUrl);
  const [photoLoadError, setPhotoLoadError] = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');

  // App PIN & biometric state
  const [newPin, setNewPin] = useState('');
  const [togglingBio, setTogglingBio] = useState(false);

  // Delete confirmation
  const [deleteConfirmText, setDeleteConfirmText] = useState('');

  useEffect(() => {
    setFullName(myProfile.fullName);
    setUsername(myProfile.username);
    setAbout(myProfile.about);
    setPhotoUrl(myProfile.photoUrl);
    setPhotoLoadError(false);
  }, [myProfile.fullName, myProfile.username, myProfile.about, myProfile.photoUrl]);

  const notify = (msg: string) => {
    setErrorBanner('');
    setStatusBanner(msg);
  };

  const fail = (err: unknown, source?: 'firestore' | 'storage' | 'auth') => {
    setStatusBanner('');
    setErrorBanner(typeof err === 'string' ? err : formatAppError(err, source));
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingProfile(true);
    try {
      await updateUserProfile(
        myProfile,
        { fullName, username, about, photoUrl },
        privateInfo
      );
      await onProfileUpdated();
      notify('Profile updated.');
    } catch (err) {
      fail(err, 'firestore');
    } finally {
      setSavingProfile(false);
    }
  };

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploadingPhoto(true);
    setErrorBanner('');
    setStatusBanner('');

    const previousUrl = photoUrl;
    let uploadedUrl = '';
    try {
      const task = uploadProfilePhoto(file, myProfile.uid);
      const res = await task.promise;
      uploadedUrl = res.mediaUrl;
    } catch (err) {
      setUploadingPhoto(false);
      fail(err, 'storage');
      return;
    }

    try {
      await updateUserProfile(myProfile, { photoUrl: uploadedUrl }, privateInfo);
      setPhotoUrl(uploadedUrl);
      setPhotoLoadError(false);
      await onProfileUpdated();
      notify('Profile photo updated permanently.');
    } catch (err) {
      setPhotoUrl(previousUrl);
      fail(err, 'firestore');
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    const user = auth.currentUser;
    if (!user || !user.email) {
      fail('Password change is available for Email/Password accounts.');
      return;
    }
    if (newPassword.length < 8 || newPassword !== confirmNewPassword) {
      fail('New password must be 8+ characters and match confirmation.');
      return;
    }
    try {
      const cred = EmailAuthProvider.credential(user.email, currentPassword);
      await runAuthOperation(
        () => reauthenticateWithCredential(user, cred),
        {
          timeoutMs: 18_000,
          maxRetries: 1,
          retryOnNetworkFailure: true,
        }
      );
      await runAuthOperation(
        () => updatePassword(user, newPassword),
        {
          timeoutMs: 18_000,
          maxRetries: 1,
          retryOnNetworkFailure: false,
        }
      );
      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      notify('WAQAS CHAT password changed securely.');
    } catch (err) {
      fail(
        formatAuthErrorMessage(err, {
          language: language === 'ur' ? 'ur' : 'en',
          projectId: activeFirebaseProjectId,
          host: typeof window !== 'undefined' ? window.location.hostname : 'this domain',
          context: 'generic',
        })
      );
    }
  };

  const handleLinkGoogle = async () => {
    const currentUser = auth.currentUser;
    if (!currentUser) return;
    try {
      const provider = new GoogleAuthProvider();
      await runAuthOperation(
        () => linkWithPopup(currentUser, provider),
        {
          timeoutMs: 45_000,
          retryOnNetworkFailure: false,
        }
      );
      notify('Verified Google identity linked to this WAQAS CHAT account.');
    } catch (err) {
      fail(
        formatAuthErrorMessage(err, {
          language: language === 'ur' ? 'ur' : 'en',
          projectId: activeFirebaseProjectId,
          host: typeof window !== 'undefined' ? window.location.hostname : 'this domain',
          context: 'google',
        })
      );
    }
  };

  const handleSavePin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^[0-9]{4,6}$/.test(newPin)) {
      fail('App PIN must be 4 to 6 digits.');
      return;
    }
    try {
      const pinHash = await hashAppPin(myProfile.uid, newPin);
      const defaultTimeout =
        typeof privateInfo?.autoLockTimeoutMs === 'number'
          ? privateInfo.autoLockTimeoutMs
          : 300000;
      await updatePrivatePreferences(myProfile.uid, {
        pinHash,
        autoLockTimeoutMs: defaultTimeout,
      });
      setNewPin('');
      await onProfileUpdated();
      notify('App PIN lock enabled.');
    } catch (err) {
      fail(err);
    }
  };

  const handleRemovePin = async () => {
    try {
      clearLocalBiometricCredential(myProfile.uid);
      await updatePrivatePreferences(myProfile.uid, {
        pinHash: '',
        biometricEnabled: false,
        biometricCredentialId: '',
      });
      await onProfileUpdated();
      notify('App PIN lock removed.');
    } catch (err) {
      fail(err);
    }
  };

  const handleEnableBiometric = async () => {
    if (!isWebAuthnSupported()) {
      fail('Device biometric WebAuthn API is not available in this browser.');
      return;
    }
    if (!privateInfo?.pinHash && !privateInfo?.biometricEnabled) {
      fail('Save a 4–6 digit App PIN above first so you always have a backup unlock method.');
      return;
    }
    setTogglingBio(true);
    try {
      if (privateInfo?.biometricEnabled) {
        clearLocalBiometricCredential(myProfile.uid);
        await updatePrivatePreferences(myProfile.uid, {
          biometricEnabled: false,
          biometricCredentialId: '',
        });
        await onProfileUpdated();
        notify('Device biometric unlock disabled.');
      } else {
        const credentialId = await registerLocalBiometricCredential(
          myProfile.uid,
          myProfile.fullName
        );
        await updatePrivatePreferences(myProfile.uid, {
          biometricEnabled: true,
          biometricCredentialId: credentialId,
        });
        await onProfileUpdated();
        notify('Device biometric unlock registered for this device (no Google passkey chooser popup).');
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : err);
    } finally {
      setTogglingBio(false);
    }
  };

  const handleRequestBrowserNotifications = async () => {
    setCheckingPush(true);
    try {
      const status = await registerWebPushNotifications(myProfile.uid, currentPushPrefs, true);
      setPushStatus(status);
      if (status.permission === 'granted') {
        await showServiceWorkerNotification({
          kind: 'message',
          title: 'WAQAS CHAT',
          body: 'Background message and incoming call alerts are enabled.',
          notifySound: currentPushPrefs.notifySound,
          notifyVibrate: currentPushPrefs.notifyVibrate,
        });
        notify(status.note);
      } else {
        fail(status.note);
      }
    } catch (err) {
      fail(err);
    } finally {
      setCheckingPush(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (deleteConfirmText !== 'DELETE') {
      fail('Type DELETE in capital letters to confirm permanent account deletion.');
      return;
    }
    try {
      await deleteAccountPermanently(myProfile, privateInfo);
    } catch (err) {
      fail(err);
    }
  };

  const menuItems: Array<{ id: SettingsSection; label: string; icon: React.ReactNode }> = [
    { id: 'profile', label: t(language, 'profile'), icon: <User className="w-4 h-4" /> },
    { id: 'account', label: t(language, 'account'), icon: <KeyRound className="w-4 h-4" /> },
    { id: 'linkedDevices', label: t(language, 'linkedDevices'), icon: <Smartphone className="w-4 h-4" /> },
    { id: 'whatsapp', label: t(language, 'whatsappConnect'), icon: <MessageCircle className="w-4 h-4 text-[#00A884]" /> },
    { id: 'statusPrivacy', label: t(language, 'statusPrivacy'), icon: <Shield className="w-4 h-4 text-emerald-600" /> },
    { id: 'privacy', label: t(language, 'privacy'), icon: <Shield className="w-4 h-4" /> },
    { id: 'security', label: t(language, 'security'), icon: <Lock className="w-4 h-4" /> },
    { id: 'notifications', label: t(language, 'notifications'), icon: <Bell className="w-4 h-4" /> },
    { id: 'storage', label: t(language, 'storageAndData'), icon: <Database className="w-4 h-4" /> },
    { id: 'appearance', label: `${t(language, 'language')} & ${t(language, 'theme')}`, icon: <Globe className="w-4 h-4" /> },
    { id: 'about', label: `${t(language, 'help')} & ${t(language, 'aboutApp')}`, icon: <Info className="w-4 h-4" /> },
  ];

  const createdDateStr =
    typeof (myProfile.createdAt as { toDate?: () => Date })?.toDate === 'function'
      ? (myProfile.createdAt as { toDate: () => Date }).toDate().toLocaleDateString()
      : 'Active';

  return (
    <div className="flex-1 overflow-y-auto p-6 max-w-4xl mx-auto w-full space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="font-display text-xl font-bold">{t(language, 'settings')}</h2>
        <button
          type="button"
          onClick={() => (onSignOut ? onSignOut() : signOut(auth))}
          className="px-3.5 py-2 rounded-xl border border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400 text-xs font-medium flex items-center gap-1.5 hover:bg-rose-50 dark:hover:bg-rose-950/30"
        >
          <LogOut className="w-4 h-4" />
          <span>{t(language, 'logout')}</span>
        </button>
      </div>

      {statusBanner && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-300">
          {statusBanner}
        </div>
      )}
      {errorBanner && (
        <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
          {errorBanner}
        </div>
      )}

      <div className="grid md:grid-cols-[220px_1fr] gap-6">
        {/* Section Selector */}
        <nav className="space-y-1">
          {menuItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setSection(item.id);
                setStatusBanner('');
                setErrorBanner('');
              }}
              className={`w-full px-3.5 py-2.5 rounded-xl text-left text-xs font-medium flex items-center gap-2.5 transition-colors ${
                section === item.id
                  ? 'bg-emerald-600 text-white'
                  : 'hover:bg-emerald-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
              }`}
            >
              {item.icon}
              <span className="truncate">{item.label}</span>
            </button>
          ))}
        </nav>

        {/* Section Content */}
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111B21] p-6 space-y-5">
          {section === 'profile' && (
            <form onSubmit={handleSaveProfile} className="space-y-4">
              <div className="flex items-center gap-4">
                <div className="w-16 h-16 rounded-full bg-emerald-100 dark:bg-emerald-950 overflow-hidden flex items-center justify-center font-bold text-xl text-emerald-700 shrink-0">
                  {photoUrl && !photoLoadError ? (
                    <img
                      src={photoUrl}
                      alt="Profile"
                      referrerPolicy="no-referrer"
                      onError={() => setPhotoLoadError(true)}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    myProfile.fullName.slice(0, 1).toUpperCase()
                  )}
                </div>
                <div>
                  <div className="flex flex-wrap gap-2">
                    <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium cursor-pointer hover:bg-emerald-50 dark:hover:bg-slate-800">
                      <Camera className="w-4 h-4 text-emerald-600" />
                      <span>{uploadingPhoto ? 'Uploading...' : 'Gallery'}</span>
                      <input
                        type="file"
                        accept="image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif"
                        className="hidden"
                        disabled={uploadingPhoto}
                        onChange={handlePhotoUpload}
                      />
                    </label>
                    <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium cursor-pointer hover:bg-emerald-50 dark:hover:bg-slate-800">
                      <Camera className="w-4 h-4 text-emerald-600" />
                      <span>Camera</span>
                      <input
                        type="file"
                        accept="image/*"
                        capture="user"
                        className="hidden"
                        disabled={uploadingPhoto}
                        onChange={handlePhotoUpload}
                      />
                    </label>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-1 font-mono">
                    ID: {myProfile.waqasId} · Joined {createdDateStr}
                  </p>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-500 mb-1">Full Name</label>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-500 mb-1">Username</label>
                <input
                  type="text"
                  required
                  maxLength={32}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-500 mb-1">About</label>
                <input
                  type="text"
                  maxLength={200}
                  value={about}
                  onChange={(e) => setAbout(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
                />
              </div>

              <button
                type="submit"
                disabled={savingProfile || uploadingPhoto}
                className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-semibold"
              >
                {savingProfile ? 'Saving...' : t(language, 'save')}
              </button>
            </form>
          )}

          {section === 'account' && (
            <div className="space-y-6">
              <div className="space-y-1 text-xs">
                <p className="font-semibold text-sm">Connected Identities</p>
                <p className="text-slate-500">Email: {privateInfo?.email || 'Not linked'}</p>
                <p className="text-slate-500">Mobile: {privateInfo?.phoneNumber || 'Not linked'}</p>
                <p className="text-slate-500">Auth Method: {privateInfo?.authMethod || 'email'}</p>
                <button
                  type="button"
                  onClick={handleLinkGoogle}
                  className="mt-2 px-3 py-2 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400 font-medium"
                >
                  Link Google Identity (Requires Verification)
                </button>
              </div>

              <form onSubmit={handleChangePassword} className="space-y-3 pt-4 border-t border-slate-200 dark:border-slate-800">
                <p className="font-semibold text-sm">Change WAQAS CHAT Password</p>
                <input
                  type="password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="Current WAQAS CHAT password"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
                />
                <input
                  type="password"
                  required
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="New password (8+ characters)"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
                />
                <input
                  type="password"
                  required
                  value={confirmNewPassword}
                  onChange={(e) => setConfirmNewPassword(e.target.value)}
                  placeholder="Confirm new password"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
                />
                <button
                  type="submit"
                  className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
                >
                  Update Password
                </button>
              </form>

              <div className="space-y-3 pt-4 border-t border-slate-200 dark:border-slate-800">
                <p className="font-semibold text-sm text-rose-600">{t(language, 'deleteAccount')}</p>
                <p className="text-xs text-slate-500">
                  Permanently deletes your WAQAS CHAT profile, username reservation, and identity account. Type DELETE to confirm.
                </p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={deleteConfirmText}
                    onChange={(e) => setDeleteConfirmText(e.target.value)}
                    placeholder="Type DELETE"
                    className="flex-1 px-3 py-2 rounded-xl border border-rose-200 dark:border-rose-900 bg-white dark:bg-[#0B141A] text-sm"
                  />
                  <button
                    type="button"
                    onClick={handleDeleteAccount}
                    className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold flex items-center gap-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Delete
                  </button>
                </div>
              </div>
            </div>
          )}

          {section === 'linkedDevices' && (
            <LinkedDevicesSection
              myProfile={myProfile}
              privateInfo={privateInfo}
              onNotify={notify}
              onError={(msg) => fail(msg)}
              language={language}
            />
          )}

          {section === 'whatsapp' && (
            <WhatsAppConnectSection
              myUid={myProfile.uid}
              language={language}
            />
          )}

          {section === 'statusPrivacy' && (
            <StatusPrivacySettings
              myProfile={myProfile}
              friends={friends}
              language={language}
              onProfileUpdated={onProfileUpdated}
            />
          )}

          {section === 'privacy' && (
            <div className="space-y-4 text-xs">
              <div className="flex items-center justify-between">
                <span>Profile Photo Visibility</span>
                <select
                  value={myProfile.privacyProfilePhoto}
                  onChange={async (e) => {
                    try {
                      await updateUserProfile(myProfile, { privacyProfilePhoto: e.target.value as PrivacyScope });
                      await onProfileUpdated();
                      notify('Privacy updated.');
                    } catch (err) {
                      fail(err, 'firestore');
                    }
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A]"
                >
                  <option value="everyone">{t(language, 'everyone')}</option>
                  <option value="contacts">{t(language, 'myContacts')}</option>
                  <option value="nobody">{t(language, 'nobody')}</option>
                </select>
              </div>
              <div className="flex items-center justify-between gap-4">
                <div>
                  <span className="block font-medium">Who can see my last seen</span>
                  <span className="text-[11px] text-slate-500">Applies when you appear offline or hide online status</span>
                </div>
                <select
                  value={myProfile.privacyLastSeen}
                  onChange={async (e) => {
                    try {
                      await updateUserProfile(myProfile, { privacyLastSeen: e.target.value as PrivacyScope });
                      await onProfileUpdated();
                      notify('Last seen privacy updated.');
                    } catch (err) {
                      fail(err, 'firestore');
                    }
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A]"
                >
                  <option value="everyone">{t(language, 'everyone')}</option>
                  <option value="contacts">{t(language, 'myContacts')}</option>
                  <option value="nobody">{t(language, 'nobody')}</option>
                </select>
              </div>
              <div className="flex items-center justify-between gap-4">
                <div>
                  <span className="block font-medium">Who can see my online status</span>
                  <span className="text-[11px] text-slate-500">Applies across Online Status, Chats, and Contacts</span>
                </div>
                <select
                  value={myProfile.privacyOnline}
                  onChange={async (e) => {
                    try {
                      await updateUserProfile(myProfile, { privacyOnline: e.target.value as PrivacyScope });
                      await onProfileUpdated();
                      notify('Online status privacy updated.');
                    } catch (err) {
                      fail(err, 'firestore');
                    }
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A]"
                >
                  <option value="everyone">{t(language, 'everyone')}</option>
                  <option value="contacts">{t(language, 'myContacts')}</option>
                  <option value="nobody">{t(language, 'nobody')}</option>
                </select>
              </div>
              <label className="flex items-center justify-between cursor-pointer">
                <span>Read Receipts (Double Checkmarks)</span>
                <input
                  type="checkbox"
                  checked={myProfile.privacyReadReceipts}
                  onChange={async (e) => {
                    try {
                      await updateUserProfile(myProfile, { privacyReadReceipts: e.target.checked });
                      await onProfileUpdated();
                      notify('Read receipts preference saved.');
                    } catch (err) {
                      fail(err, 'firestore');
                    }
                  }}
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span>Allow Discovery by Email Lookup</span>
                <input
                  type="checkbox"
                  checked={myProfile.allowEmailLookup}
                  onChange={async (e) => {
                    try {
                      await updateUserProfile(myProfile, { allowEmailLookup: e.target.checked }, privateInfo);
                      await onProfileUpdated();
                      notify('Email lookup preference saved.');
                    } catch (err) {
                      fail(err, 'firestore');
                    }
                  }}
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span>Allow Discovery by Phone Lookup</span>
                <input
                  type="checkbox"
                  checked={myProfile.allowPhoneLookup}
                  onChange={async (e) => {
                    try {
                      await updateUserProfile(myProfile, { allowPhoneLookup: e.target.checked }, privateInfo);
                      await onProfileUpdated();
                      notify('Phone lookup preference saved.');
                    } catch (err) {
                      fail(err, 'firestore');
                    }
                  }}
                />
              </label>
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
                <button
                  type="button"
                  onClick={() => setSection('statusPrivacy')}
                  className="w-full py-2.5 px-3.5 rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50/50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-between hover:bg-emerald-50 dark:hover:bg-emerald-950/50"
                >
                  <span>{t(language, 'statusPrivacy')}</span>
                  <span className="text-[11px] font-normal">
                    {myProfile.statusPrivacyMode === 'close_friends'
                      ? t(language, 'closeFriends')
                      : myProfile.statusPrivacyMode === 'except'
                        ? t(language, 'contactsExcept')
                        : myProfile.statusPrivacyMode === 'only'
                          ? t(language, 'onlyShareWith')
                          : t(language, 'myContacts')}
                  </span>
                </button>
                <p className="font-semibold mb-1 pt-1">Blocked Contacts: {contacts.filter((c) => c.blocked).length}</p>
                <p className="text-slate-500">Manage blocked users directly from Find Friends by Gmail, Contacts, or inside any conversation menu.</p>
              </div>
            </div>
          )}

          {section === 'security' && (
            <div className="space-y-5">
              <form onSubmit={handleSavePin} className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-semibold text-sm">App PIN Lock</p>
                  {privateInfo?.pinHash && onLockNow && (
                    <button
                      type="button"
                      onClick={onLockNow}
                      className="px-3 py-1.5 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-medium flex items-center gap-1 hover:bg-emerald-50 dark:hover:bg-emerald-950/30"
                    >
                      <Lock className="w-3.5 h-3.5" />
                      <span>Lock App Now</span>
                    </button>
                  )}
                </div>
                <p className="text-xs text-slate-500">
                  {privateInfo?.pinHash
                    ? 'PIN lock is currently active. It stays unlocked while you browse and only re-locks after your chosen timeout.'
                    : 'Set a 4–6 digit PIN to protect WAQAS CHAT when locked or reopened.'}
                </p>
                <div className="flex gap-2">
                  <input
                    type="password"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={newPin}
                    onChange={(e) => setNewPin(e.target.value.replace(/[^0-9]/g, ''))}
                    placeholder="4-6 digit PIN"
                    className="flex-1 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm tabular-nums"
                  />
                  <button type="submit" className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-semibold">
                    Save PIN
                  </button>
                  {privateInfo?.pinHash && (
                    <button
                      type="button"
                      onClick={handleRemovePin}
                      className="px-3 py-2 rounded-xl border border-rose-200 text-rose-600 text-xs"
                    >
                      Remove
                    </button>
                  )}
                </div>
              </form>

              {privateInfo?.pinHash && (
                <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold">Auto-Lock Timeout</p>
                    <p className="text-xs text-slate-500">
                      Only asks for PIN/biometrics after leaving the app or staying idle for this duration.
                    </p>
                  </div>
                  <select
                    value={String(privateInfo?.autoLockTimeoutMs ?? 300000)}
                    onChange={async (e) => {
                      const val = Number(e.target.value);
                      try {
                        await updatePrivatePreferences(myProfile.uid, { autoLockTimeoutMs: val });
                        await onProfileUpdated();
                        notify('Auto-lock timeout saved.');
                      } catch (err) {
                        fail(err, 'firestore');
                      }
                    }}
                    className="px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-xs font-medium"
                  >
                    <option value="0">When reopened / left</option>
                    <option value="60000">After 1 minute</option>
                    <option value="300000">After 5 minutes</option>
                    <option value="900000">After 15 minutes</option>
                    <option value="3600000">After 1 hour</option>
                    <option value="86400000">Once per day (24h)</option>
                  </select>
                </div>
              )}

              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold">Device Biometric Unlock</p>
                  <p className="text-xs text-slate-500">
                    Registers a local platform fingerprint/face credential on this device (no saved passkey account popup).
                  </p>
                </div>
                <button
                  type="button"
                  disabled={togglingBio}
                  onClick={handleEnableBiometric}
                  className={`px-3.5 py-2 rounded-xl text-xs font-medium flex items-center gap-1.5 border shrink-0 disabled:opacity-60 ${
                    privateInfo?.biometricEnabled
                      ? 'bg-emerald-600 text-white border-emerald-600'
                      : 'border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <Fingerprint className="w-4 h-4" />
                  <span>
                    {togglingBio
                      ? 'Setting up...'
                      : privateInfo?.biometricEnabled
                        ? 'Enabled'
                        : 'Enable'}
                  </span>
                </button>
              </div>

              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-1.5 text-xs text-slate-500">
                <p className="font-semibold text-slate-800 dark:text-slate-200">Encryption Transparency</p>
                <p>{t(language, 'e2eeNotice')}</p>
              </div>
            </div>
          )}

          {section === 'notifications' && (
            <div className="space-y-4 text-xs">
              <div className="p-3.5 rounded-xl bg-emerald-50/70 dark:bg-[#0B141A] border border-emerald-200 dark:border-slate-800 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-semibold text-sm text-slate-900 dark:text-white">
                      Background & Call Alerts
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Permission: <strong>{pushStatus?.permission || (typeof Notification !== 'undefined' ? Notification.permission : 'unsupported')}</strong>
                      {pushStatus?.swReady ? ' · Service Worker Active' : ''}
                      {pushStatus?.token ? ' · FCM Token Registered' : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={checkingPush}
                    onClick={handleRequestBrowserNotifications}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-semibold"
                  >
                    {checkingPush ? 'Checking...' : 'Enable Push & Call Alerts'}
                  </button>
                </div>
                {pushStatus?.note && (
                  <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
                    {pushStatus.note}
                  </p>
                )}
              </div>

              {[
                { key: 'notifyMessages', label: 'New Message Notifications' },
                { key: 'notifyCalls', label: 'Incoming & Missed Call Notifications' },
                { key: 'notifyGroups', label: 'Group Message Notifications' },
                { key: 'notifyStatus', label: 'Status Update Notifications' },
                { key: 'notifySound', label: 'Notification & Ring Tone Sound' },
                { key: 'notifyVibrate', label: 'Vibration on Messages & Calls' },
                { key: 'hideLockedPreviews', label: 'Hide Locked Chat Previews in Notifications' },
              ].map((item) => {
                const k = item.key as keyof Pick<
                  UserPrivateInfo,
                  | 'notifyMessages'
                  | 'notifyCalls'
                  | 'notifyGroups'
                  | 'notifyStatus'
                  | 'notifySound'
                  | 'notifyVibrate'
                  | 'hideLockedPreviews'
                >;
                const checked = privateInfo && privateInfo[k] !== undefined ? Boolean(privateInfo[k]) : true;
                return (
                  <label key={item.key} className="flex items-center justify-between cursor-pointer pt-2">
                    <span>{item.label}</span>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={async (e) => {
                        const val = e.target.checked;
                        try {
                          await updatePrivatePreferences(myProfile.uid, { [k]: val });
                          syncPushPrefsToServiceWorker({
                            notifySound: k === 'notifySound' ? val : currentPushPrefs.notifySound,
                            notifyVibrate: k === 'notifyVibrate' ? val : currentPushPrefs.notifyVibrate,
                            hideLockedPreviews:
                              k === 'hideLockedPreviews' ? val : currentPushPrefs.hideLockedPreviews,
                          });
                          await onProfileUpdated();
                          notify('Notification preferences saved.');
                        } catch (err) {
                          fail(err, 'firestore');
                        }
                      }}
                    />
                  </label>
                );
              })}

              <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 space-y-1">
                <p className="font-semibold text-slate-700 dark:text-slate-300">
                  Android PWA Background Tips
                </p>
                <p>
                  For reliable incoming call & message banners while using other apps on Android, install WAQAS CHAT as a PWA, allow Chrome notifications for this site, and set App Battery Usage to Unrestricted in Android settings.
                </p>
              </div>
            </div>
          )}

          {section === 'storage' && (
            <div className="space-y-4 text-xs">
              <p className="font-semibold text-sm">Local Cache & Large Media Storage</p>
              <p className="text-slate-500">
                Media attachments, videos, voice notes, and documents are stored persistently in cloud media storage (Backblaze B2 or Cloudinary) with resumable chunked uploads, progress and automatic retry on interruption. The maximum file size depends on the active storage provider.
              </p>
              <button
                type="button"
                onClick={() => {
                  localStorage.removeItem(`waqas_viewed_statuses_${myProfile.uid}`);
                  notify('Local status cache cleared.');
                }}
                className="px-4 py-2 rounded-xl border border-slate-200 dark:border-slate-700 font-medium"
              >
                Clear Local Viewed-Status Cache
              </button>
            </div>
          )}

          {section === 'appearance' && (
            <div className="space-y-5 text-xs">
              <div className="space-y-2">
                <p className="font-semibold text-sm">{t(language, 'language')}</p>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => onLanguageChange('en')}
                    className={`py-2.5 px-3 rounded-xl border font-medium ${
                      language === 'en'
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    {t(language, 'english')}
                  </button>
                  <button
                    type="button"
                    onClick={() => onLanguageChange('ur')}
                    className={`py-2.5 px-3 rounded-xl border font-medium ${
                      language === 'ur'
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    {t(language, 'urdu')}
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                <p className="font-semibold text-sm">{t(language, 'theme')}</p>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => onThemeChange('light')}
                    className={`py-2.5 px-3 rounded-xl border font-medium flex items-center justify-center gap-2 ${
                      theme === 'light'
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    <Sun className="w-4 h-4" /> {t(language, 'lightMode')}
                  </button>
                  <button
                    type="button"
                    onClick={() => onThemeChange('dark')}
                    className={`py-2.5 px-3 rounded-xl border font-medium flex items-center justify-center gap-2 ${
                      theme === 'dark'
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    <Moon className="w-4 h-4" /> {t(language, 'darkMode')}
                  </button>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                <div>
                  <p className="font-semibold text-sm">{t(language, 'wallpaper')}</p>
                  <p className="text-[11px] text-slate-500">
                    Customize the doodle background pattern for your chats
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowWallpaperModal(true)}
                  className="px-3.5 py-2 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-medium flex items-center gap-1.5 hover:bg-emerald-50 dark:hover:bg-slate-800"
                >
                  <Palette className="w-4 h-4" />
                  <span>{t(language, 'changeWallpaper')}</span>
                </button>
              </div>
            </div>
          )}

          {section === 'about' && (
            <div className="space-y-4 text-xs leading-relaxed">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-emerald-600 text-white font-display font-bold text-xl flex items-center justify-center">
                  W
                </div>
                <div>
                  <h3 className="font-display text-base font-bold">{t(language, 'appName')}</h3>
                  <p className="text-emerald-600 dark:text-emerald-400">{t(language, 'tagline')}</p>
                </div>
              </div>
              <p className="text-slate-600 dark:text-slate-300">
                Developed by <strong>WAQAS POS SOFTWARE</strong>. Powered by Firebase Authentication, Cloud Firestore, Express + WebSocket WebRTC signaling, and Web Crypto ECDH + AES-GCM encryption.
              </p>
              <div className="p-3 rounded-xl bg-emerald-50/70 dark:bg-[#0B141A] border border-emerald-200/70 dark:border-slate-800 space-y-1">
                <p className="font-semibold flex items-center gap-1.5">
                  <HelpCircle className="w-4 h-4 text-emerald-600" />
                  <span>Account & Security Help</span>
                </p>
                <p className="text-slate-500">
                  Email and Mobile Phone registrations are stored as separate accounts and never merged automatically. Use Account → Link Identity if you wish to connect both after authenticating.
                </p>
              </div>
              <div className="pt-2">
                <PWAInstallButton />
              </div>
            </div>
          )}
        </div>
      </div>

      {showWallpaperModal && (
        <WallpaperPickerModal
          uid={myProfile.uid}
          theme={theme}
          onClose={() => setShowWallpaperModal(false)}
        />
      )}
    </div>
  );
};
