import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  ExternalLink,
  Heart,
  Loader2,
  Lock,
  Search,
  Share2,
  UserCheck,
  UserMinus,
  Users,
} from 'lucide-react';
import { t } from '../i18n/translations';
import { saveStatusPrivacySettings } from '../lib/chatService';
import { auth, formatAppError } from '../lib/firebase';
import {
  FriendRecord,
  Language,
  StatusPrivacyMode,
  UserProfile,
} from '../types/chat';

interface ShareAppIntegrationStatus {
  configured: boolean;
  connected: boolean;
  reason: string;
}

interface ShareAppsApiResponse {
  facebookStory: ShareAppIntegrationStatus;
  instagramStory: ShareAppIntegrationStatus;
}

interface StatusPrivacySettingsProps {
  myProfile: UserProfile;
  friends: FriendRecord[];
  language: Language;
  onProfileUpdated: () => Promise<void>;
  onClose?: () => void;
  compactModal?: boolean;
}

type PickerTarget = null | 'except' | 'only' | 'close_friends';

export const StatusPrivacySettings: React.FC<StatusPrivacySettingsProps> = ({
  myProfile,
  friends,
  language,
  onProfileUpdated,
  onClose,
  compactModal = false,
}) => {
  const initialMode: StatusPrivacyMode =
    myProfile.statusPrivacyMode === 'except' ||
    myProfile.statusPrivacyMode === 'only' ||
    myProfile.statusPrivacyMode === 'close_friends' ||
    myProfile.statusPrivacyMode === 'everyone'
      ? myProfile.statusPrivacyMode
      : 'contacts';

  const [privacyMode, setPrivacyMode] = useState<StatusPrivacyMode>(initialMode);
  const [excludedUids, setExcludedUids] = useState<string[]>(myProfile.statusExcludedUids || []);
  const [includedUids, setIncludedUids] = useState<string[]>(myProfile.statusIncludedUids || []);
  const [closeFriendUids, setCloseFriendUids] = useState<string[]>(() => {
    const set = new Set<string>(myProfile.statusCloseFriendsUids || []);
    friends.forEach((f) => {
      if (f.isCloseFriend) set.add(f.friendUid);
    });
    return Array.from(set);
  });
  const [allowSharing, setAllowSharing] = useState<boolean>(myProfile.statusAllowSharing !== false);

  const [pickerTarget, setPickerTarget] = useState<PickerTarget>(null);
  const [pickerSearch, setPickerSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const [shareApps, setShareApps] = useState<ShareAppsApiResponse | null>(null);
  const [loadingApps, setLoadingApps] = useState(true);

  useEffect(() => {
    const nextMode: StatusPrivacyMode =
      myProfile.statusPrivacyMode === 'except' ||
      myProfile.statusPrivacyMode === 'only' ||
      myProfile.statusPrivacyMode === 'close_friends' ||
      myProfile.statusPrivacyMode === 'everyone'
        ? myProfile.statusPrivacyMode
        : 'contacts';
    setPrivacyMode(nextMode);
    setExcludedUids(myProfile.statusExcludedUids || []);
    setIncludedUids(myProfile.statusIncludedUids || []);
    const closeSet = new Set<string>(myProfile.statusCloseFriendsUids || []);
    friends.forEach((f) => {
      if (f.isCloseFriend) closeSet.add(f.friendUid);
    });
    setCloseFriendUids(Array.from(closeSet));
    setAllowSharing(myProfile.statusAllowSharing !== false);
  }, [
    myProfile.statusPrivacyMode,
    myProfile.statusExcludedUids,
    myProfile.statusIncludedUids,
    myProfile.statusCloseFriendsUids,
    myProfile.statusAllowSharing,
    friends,
  ]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const token = await auth.currentUser?.getIdToken();
        if (!token) {
          if (active) setLoadingApps(false);
          return;
        }
        const res = await fetch('/api/status/share-apps/status', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok && active) {
          const data = (await res.json()) as ShareAppsApiResponse;
          setShareApps(data);
        }
      } catch {
        // Honest fallback: stay unconfigured
      } finally {
        if (active) setLoadingApps(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const acceptedFriendUids = useMemo(() => friends.map((f) => f.friendUid), [friends]);
  const friendUidSet = useMemo(() => new Set(acceptedFriendUids), [acceptedFriendUids]);

  // Filter saved lists strictly to currently accepted friends
  const validExcludedCount = useMemo(
    () => excludedUids.filter((u) => friendUidSet.has(u)).length,
    [excludedUids, friendUidSet]
  );
  const validIncludedCount = useMemo(
    () => includedUids.filter((u) => friendUidSet.has(u)).length,
    [includedUids, friendUidSet]
  );
  const validCloseCount = useMemo(
    () => closeFriendUids.filter((u) => friendUidSet.has(u)).length,
    [closeFriendUids, friendUidSet]
  );

  const filteredFriends = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return friends;
    return friends.filter(
      (f) =>
        f.displayName.toLowerCase().includes(q) ||
        f.username.toLowerCase().includes(q)
    );
  }, [friends, pickerSearch]);

  const activePickerList =
    pickerTarget === 'except'
      ? excludedUids
      : pickerTarget === 'only'
        ? includedUids
        : closeFriendUids;

  const setActivePickerList = (next: string[]) => {
    if (pickerTarget === 'except') setExcludedUids(next);
    else if (pickerTarget === 'only') setIncludedUids(next);
    else if (pickerTarget === 'close_friends') setCloseFriendUids(next);
  };

  const toggleUid = (uid: string) => {
    if (activePickerList.includes(uid)) {
      setActivePickerList(activePickerList.filter((id) => id !== uid));
    } else {
      setActivePickerList([...activePickerList, uid]);
    }
  };

  const handleSelectAll = () => {
    setActivePickerList(friends.map((f) => f.friendUid));
  };

  const handleDeselectAll = () => {
    setActivePickerList([]);
  };

  const persistSettings = async (override?: {
    privacyMode?: StatusPrivacyMode;
    excludedUids?: string[];
    includedUids?: string[];
    closeFriendUids?: string[];
    allowSharing?: boolean;
  }) => {
    setErrorMsg('');
    setStatusMsg('');
    const nextMode = override?.privacyMode ?? privacyMode;
    const nextExcluded = override?.excludedUids ?? excludedUids;
    const nextIncluded = override?.includedUids ?? includedUids;
    const nextClose = override?.closeFriendUids ?? closeFriendUids;
    const nextAllow = override?.allowSharing ?? allowSharing;

    if (nextMode === 'only' && nextIncluded.filter((u) => friendUidSet.has(u)).length === 0 && !override?.privacyMode) {
      setErrorMsg('Select at least 1 friend for "Only share with..." or choose another option.');
      return;
    }

    setSaving(true);
    try {
      await saveStatusPrivacySettings(
        myProfile,
        {
          privacyMode: nextMode,
          excludedUids: nextExcluded,
          includedUids: nextIncluded,
          closeFriendUids: nextClose,
          allowSharing: nextAllow,
        },
        acceptedFriendUids
      );
      await onProfileUpdated();
      setStatusMsg('Status privacy settings saved.');
      if (onClose && !pickerTarget) {
        onClose();
      }
    } catch (err) {
      setErrorMsg(formatAppError(err, 'firestore'));
    } finally {
      setSaving(false);
    }
  };

  // Sub-picker view (for Except / Only / Close friends)
  if (pickerTarget) {
    const pickerTitle =
      pickerTarget === 'except'
        ? t(language, 'contactsExcept')
        : pickerTarget === 'only'
          ? t(language, 'onlyShareWith')
          : t(language, 'closeFriends');
    const countLabel =
      pickerTarget === 'except'
        ? `${activePickerList.filter((u) => friendUidSet.has(u)).length} ${t(language, 'excludedCount')}`
        : `${activePickerList.filter((u) => friendUidSet.has(u)).length} ${t(language, 'selectedCount')}`;

    return (
      <div className={`bg-white dark:bg-[#111B21] text-slate-900 dark:text-white ${compactModal ? '' : 'rounded-2xl'} space-y-4`}>
        <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => {
                setPickerSearch('');
                setPickerTarget(null);
              }}
              className="p-1.5 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800"
              aria-label="Back"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <h3 className="font-semibold text-base truncate">{pickerTitle}</h3>
              <p className="text-xs text-emerald-600 dark:text-emerald-400 font-medium">{countLabel}</p>
            </div>
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={async () => {
              const targetMode: StatusPrivacyMode = pickerTarget;
              setPrivacyMode(targetMode);
              await persistSettings({ privacyMode: targetMode });
              setPickerSearch('');
              setPickerTarget(null);
            }}
            className="px-4 py-1.5 rounded-full bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-semibold flex items-center gap-1"
          >
            <Check className="w-3.5 h-3.5" />
            <span>{t(language, 'done')}</span>
          </button>
        </div>

        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute top-2.5 left-3" />
          <input
            type="text"
            value={pickerSearch}
            onChange={(e) => setPickerSearch(e.target.value)}
            placeholder="Search accepted friends..."
            className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
          />
        </div>

        {(pickerTarget === 'only' || pickerTarget === 'close_friends') && friends.length > 0 && (
          <div className="flex items-center justify-between text-xs px-1">
            <button
              type="button"
              onClick={handleSelectAll}
              className="font-semibold text-emerald-600 hover:underline"
            >
              {t(language, 'selectAll')}
            </button>
            <button
              type="button"
              onClick={handleDeselectAll}
              className="font-medium text-slate-500 hover:underline"
            >
              {t(language, 'deselectAll')}
            </button>
          </div>
        )}

        {filteredFriends.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500 space-y-1">
            <Users className="w-7 h-7 text-slate-400 mx-auto" />
            <p>
              {friends.length === 0
                ? 'No accepted friends yet. Add friends by Gmail first.'
                : 'No friends match your search.'}
            </p>
          </div>
        ) : (
          <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
            {filteredFriends.map((f) => {
              const checked = activePickerList.includes(f.friendUid);
              return (
                <label
                  key={f.friendUid}
                  className="flex items-center justify-between gap-3 py-3 px-2 hover:bg-slate-50 dark:hover:bg-slate-900/50 cursor-pointer"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-semibold flex items-center justify-center overflow-hidden shrink-0">
                      {f.photoUrl ? (
                        <img
                          src={f.photoUrl}
                          alt={f.displayName}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        f.displayName.slice(0, 1).toUpperCase()
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-medium truncate">{f.displayName}</p>
                      <p className="text-xs text-slate-500 truncate">@{f.username}</p>
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleUid(f.friendUid)}
                    className={`w-4 h-4 rounded cursor-pointer ${
                      pickerTarget === 'except'
                        ? 'accent-rose-600'
                        : pickerTarget === 'close_friends'
                          ? 'accent-purple-600'
                          : 'accent-emerald-600'
                    }`}
                  />
                </label>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  // Main WhatsApp-style Status Privacy screen
  return (
    <div className="bg-white dark:bg-[#111B21] text-slate-900 dark:text-white space-y-6">
      <div className="space-y-1">
        <h3 className="text-base font-semibold text-emerald-700 dark:text-emerald-400">
          {t(language, 'statusPrivacyHeading')}
        </h3>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {t(language, 'statusPrivacySubtitle')}
        </p>
      </div>

      {statusMsg && (
        <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-300">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300">
          {errorMsg}
        </div>
      )}

      {/* 4 Radio Options matching WhatsApp Status Privacy */}
      <div className="divide-y divide-slate-100 dark:divide-slate-800 border-y border-slate-100 dark:border-slate-800">
        {/* 1. My contacts (default) */}
        <label className="flex items-start gap-3.5 py-3.5 cursor-pointer">
          <input
            type="radio"
            name="waqas_status_privacy"
            checked={privacyMode === 'contacts'}
            onChange={() => setPrivacyMode('contacts')}
            className="mt-1 w-4 h-4 accent-emerald-600 shrink-0"
          />
          <Users className="w-4 h-4 mt-1 text-slate-500 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{t(language, 'myContacts')}</p>
            <p className="text-xs text-slate-500">
              {t(language, 'myContactsDesc')} ({friends.length})
            </p>
          </div>
        </label>

        {/* 2. My contacts except... */}
        <div className="flex items-start justify-between gap-3 py-3.5">
          <label className="flex items-start gap-3.5 cursor-pointer flex-1 min-w-0">
            <input
              type="radio"
              name="waqas_status_privacy"
              checked={privacyMode === 'except'}
              onChange={() => setPrivacyMode('except')}
              className="mt-1 w-4 h-4 accent-emerald-600 shrink-0"
            />
            <UserMinus className="w-4 h-4 mt-1 text-slate-500 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{t(language, 'contactsExcept')}</p>
              <p className="text-xs text-slate-500">
                {validExcludedCount} {t(language, 'excludedCount')}
              </p>
            </div>
          </label>
          <button
            type="button"
            onClick={() => {
              setPrivacyMode('except');
              setPickerTarget('except');
            }}
            className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 hover:underline px-2 py-1 shrink-0"
          >
            {t(language, 'edit')}
          </button>
        </div>

        {/* 3. Only share with... */}
        <div className="flex items-start justify-between gap-3 py-3.5">
          <label className="flex items-start gap-3.5 cursor-pointer flex-1 min-w-0">
            <input
              type="radio"
              name="waqas_status_privacy"
              checked={privacyMode === 'only'}
              onChange={() => setPrivacyMode('only')}
              className="mt-1 w-4 h-4 accent-emerald-600 shrink-0"
            />
            <UserCheck className="w-4 h-4 mt-1 text-slate-500 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{t(language, 'onlyShareWith')}</p>
              <p className="text-xs text-slate-500">
                {validIncludedCount} {t(language, 'selectedCount')}
              </p>
            </div>
          </label>
          <button
            type="button"
            onClick={() => {
              setPrivacyMode('only');
              setPickerTarget('only');
            }}
            className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 hover:underline px-2 py-1 shrink-0"
          >
            {t(language, 'edit')}
          </button>
        </div>

        {/* 4. Close friends */}
        <div className="flex items-start justify-between gap-3 py-3.5">
          <label className="flex items-start gap-3.5 cursor-pointer flex-1 min-w-0">
            <input
              type="radio"
              name="waqas_status_privacy"
              checked={privacyMode === 'close_friends'}
              onChange={() => setPrivacyMode('close_friends')}
              className="mt-1 w-4 h-4 accent-emerald-600 shrink-0"
            />
            <Heart className="w-4 h-4 mt-1 text-purple-600 fill-purple-600/20 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{t(language, 'closeFriends')}</p>
              <p className="text-xs text-slate-500">
                {validCloseCount > 0
                  ? `${validCloseCount} ${t(language, 'selectedCount')}`
                  : t(language, 'closeFriendsDesc')}
              </p>
            </div>
          </label>
          <button
            type="button"
            onClick={() => {
              setPrivacyMode('close_friends');
              setPickerTarget('close_friends');
            }}
            className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 hover:underline px-2 py-1 shrink-0"
          >
            {validCloseCount > 0 ? t(language, 'edit') : t(language, 'includePeople')}
          </button>
        </div>
      </div>

      {/* Sharing Settings */}
      <div className="space-y-3">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
          {t(language, 'allowSharing')}
        </h4>
        <label className="flex items-center justify-between gap-4 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 cursor-pointer">
          <div className="flex items-start gap-3 min-w-0">
            <Share2 className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium">{t(language, 'allowSharing')}</p>
              <p className="text-xs text-slate-500">{t(language, 'allowSharingDesc')}</p>
            </div>
          </div>
          <input
            type="checkbox"
            checked={allowSharing}
            onChange={(e) => setAllowSharing(e.target.checked)}
            className="w-4 h-4 accent-emerald-600 shrink-0 cursor-pointer"
          />
        </label>
      </div>

      {/* Share Across Apps (Honest Integration Status Only — NO fake switches) */}
      <div className="space-y-2.5">
        <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
          {t(language, 'shareAcrossApps')}
        </h4>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
          {[
            {
              key: 'fb',
              label: t(language, 'facebookStory'),
              info: shareApps?.facebookStory,
            },
            {
              key: 'ig',
              label: t(language, 'instagramStory'),
              info: shareApps?.instagramStory,
            },
          ].map((row) => (
            <div key={row.key} className="p-3.5 flex items-center justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <ExternalLink className="w-4 h-4 text-slate-400 mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <p className="text-sm font-medium">{row.label}</p>
                  <p className="text-[11px] text-slate-500 leading-snug">
                    {loadingApps
                      ? 'Checking official Meta API configuration...'
                      : row.info?.reason ||
                        'Official Meta App OAuth & Story Publishing credentials are not configured on this server yet.'}
                  </p>
                </div>
              </div>
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[10px] font-semibold shrink-0">
                {loadingApps ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Lock className="w-3 h-3" />
                )}
                <span>{row.info?.configured ? 'Connect Required' : t(language, 'notConfigured')}</span>
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* Save Button */}
      <button
        type="button"
        disabled={saving}
        onClick={() => persistSettings()}
        className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-sm font-semibold flex items-center justify-center gap-2"
      >
        {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <ChevronRight className="w-4 h-4" />}
        <span>{saving ? 'Saving...' : t(language, 'save')}</span>
      </button>
    </div>
  );
};
