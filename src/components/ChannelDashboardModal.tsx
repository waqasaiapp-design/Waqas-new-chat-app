import React, { useEffect, useState } from 'react';
import {
  BarChart3,
  Edit3,
  Heart,
  Loader2,
  MessageSquareText,
  QrCode,
  ShieldCheck,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { Channel, ChannelAdmin, ChannelPost } from '../types/channel';
import { Language, UserProfile } from '../types/chat';
import {
  addChannelAdmin,
  deleteChannelCompletely,
  findUserByUsernameOrWaqasId,
  listChannelAdmins,
  removeChannelAdmin,
} from '../lib/channelService';
import {
  computePollPercentages,
  formatFollowerCount,
  getChannelCategoryLabel,
} from '../lib/channelUtils';
import { formatAppError } from '../lib/firebase';

interface ChannelDashboardModalProps {
  channel: Channel;
  posts: ChannelPost[];
  myProfile: UserProfile;
  language: Language;
  onClose: () => void;
  onOpenEdit: () => void;
  onOpenShare: () => void;
  onDeleted: () => void;
}

export const ChannelDashboardModal: React.FC<ChannelDashboardModalProps> = ({
  channel,
  posts,
  myProfile,
  language,
  onClose,
  onOpenEdit,
  onOpenShare,
  onDeleted,
}) => {
  const isUr = language === 'ur';
  const isOwner = channel.ownerUid === myProfile.uid;
  const [admins, setAdmins] = useState<ChannelAdmin[]>([]);
  const [loadingAdmins, setLoadingAdmins] = useState(true);
  const [adminInput, setAdminInput] = useState('');
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminMsg, setAdminMsg] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteTyped, setDeleteTyped] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    listChannelAdmins(channel.channelId)
      .then((list) => {
        if (active) setAdmins(list);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoadingAdmins(false);
      });
    return () => {
      active = false;
    };
  }, [channel.channelId]);

  const handleAddAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOwner) return;
    setError('');
    setAdminMsg('');
    const q = adminInput.trim();
    if (!q) return;
    setAdminBusy(true);
    try {
      const user = await findUserByUsernameOrWaqasId(q);
      if (!user) {
        setError(
          isUr
            ? 'کوئی صارف نہیں ملا۔ درست @username یا WAQAS ID درج کریں۔'
            : 'No user found. Enter an exact @username or WAQAS ID.'
        );
        return;
      }
      if (admins.some((a) => a.uid === user.uid)) {
        setAdminMsg(isUr ? 'یہ صارف پہلے سے ایڈمن ہے۔' : 'User is already an admin.');
        return;
      }
      await addChannelAdmin({
        channelId: channel.channelId,
        ownerUid: myProfile.uid,
        targetUser: user,
      });
      setAdmins((prev) => [
        ...prev,
        {
          uid: user.uid,
          displayName: user.fullName,
          photoUrl: user.photoUrl,
          role: 'admin',
          addedBy: myProfile.uid,
          addedAt: new Date(),
        },
      ]);
      setAdminInput('');
      setAdminMsg(
        isUr ? `${user.fullName} کو ایڈمن بنا دیا گیا۔` : `${user.fullName} added as admin.`
      );
    } catch (err) {
      setError(formatAppError(err, 'firestore'));
    } finally {
      setAdminBusy(false);
    }
  };

  const handleRemoveAdmin = async (adminUid: string) => {
    if (!isOwner || adminUid === channel.ownerUid) return;
    setAdminBusy(true);
    setError('');
    try {
      await removeChannelAdmin(channel.channelId, adminUid);
      setAdmins((prev) => prev.filter((a) => a.uid !== adminUid));
    } catch (err) {
      setError(formatAppError(err, 'firestore'));
    } finally {
      setAdminBusy(false);
    }
  };

  const handleDeleteChannel = async () => {
    if (!isOwner) return;
    setDeleting(true);
    setError('');
    try {
      await deleteChannelCompletely(channel, myProfile.uid);
      onDeleted();
    } catch (err) {
      setError(formatAppError(err, 'firestore'));
      setDeleting(false);
    }
  };

  const pollPosts = posts.filter((p) => p.type === 'poll').slice(0, 3);
  const topPosts = [...posts]
    .sort((a, b) => (b.totalReactions + b.totalVotes) - (a.totalReactions + a.totalVotes))
    .slice(0, 3);

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-lg max-h-[92dvh] overflow-y-auto rounded-3xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-700 p-5 space-y-5 shadow-2xl">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h3 className="font-display font-bold text-base text-slate-900 dark:text-white flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-[#00A884]" />
              <span>{isUr ? 'چینل ڈیش بورڈ' : 'Channel Dashboard'}</span>
            </h3>
            <p className="text-[11px] text-slate-500">
              {channel.name} · {getChannelCategoryLabel(channel.category, language)} ·{' '}
              {channel.visibility === 'private'
                ? isUr
                  ? 'پرائیویٹ'
                  : 'Private'
                : isUr
                  ? 'پبلک'
                  : 'Public'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Summary KPIs */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div className="p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200/70 dark:border-emerald-900">
            <Users className="w-4 h-4 text-emerald-700 dark:text-emerald-400 mb-1" />
            <p className="text-lg font-bold tabular-nums">{formatFollowerCount(channel.followerCount)}</p>
            <p className="text-[10px] text-slate-500">{isUr ? 'فالوورز' : 'Followers'}</p>
          </div>
          <div className="p-3 rounded-2xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800">
            <MessageSquareText className="w-4 h-4 text-sky-600 mb-1" />
            <p className="text-lg font-bold tabular-nums">{channel.postCount}</p>
            <p className="text-[10px] text-slate-500">{isUr ? 'کل پوسٹس' : 'Total Posts'}</p>
          </div>
          <div className="p-3 rounded-2xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800">
            <Heart className="w-4 h-4 text-rose-500 mb-1" />
            <p className="text-lg font-bold tabular-nums">{channel.totalReactions}</p>
            <p className="text-[10px] text-slate-500">{isUr ? 'ری ایکشنز' : 'Reactions'}</p>
          </div>
          <div className="p-3 rounded-2xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200 dark:border-slate-800">
            <BarChart3 className="w-4 h-4 text-amber-600 mb-1" />
            <p className="text-lg font-bold tabular-nums">{channel.totalPollVotes}</p>
            <p className="text-[10px] text-slate-500">{isUr ? 'پول ووٹس' : 'Poll Votes'}</p>
          </div>
        </div>

        {/* Quick Actions */}
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={onOpenShare}
            className="py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5"
          >
            <QrCode className="w-4 h-4" />
            <span>{isUr ? 'لنک اور QR شیئر کریں' : 'Share Link & QR'}</span>
          </button>
          {isOwner && (
            <button
              type="button"
              onClick={onOpenEdit}
              className="py-2.5 px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <Edit3 className="w-4 h-4" />
              <span>{isUr ? 'چینل میں ترمیم کریں' : 'Edit Channel'}</span>
            </button>
          )}
        </div>

        {/* Activity & Top Posts */}
        <div className="space-y-2">
          <h4 className="text-xs font-bold text-slate-800 dark:text-slate-200">
            {isUr ? 'سرگرمی کا خلاصہ' : 'Recent Activity Insights'}
          </h4>
          {topPosts.length === 0 ? (
            <p className="text-xs text-slate-500 p-3 rounded-xl bg-slate-50 dark:bg-[#0B141A]">
              {isUr ? 'ابھی تک کوئی پوسٹ شائع نہیں ہوئی۔' : 'No posts published yet.'}
            </p>
          ) : (
            <div className="space-y-1.5">
              {topPosts.map((p) => (
                <div
                  key={p.postId}
                  className="p-2.5 rounded-xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200/70 dark:border-slate-800 flex items-center justify-between gap-2 text-xs"
                >
                  <span className="truncate flex-1">
                    {p.type === 'poll' ? `📊 ${p.pollQuestion}` : p.text || p.type}
                  </span>
                  <span className="text-[11px] text-slate-500 shrink-0 tabular-nums">
                    {p.totalReactions} ❤ · {p.totalVotes} 🗳
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Poll Results */}
        {pollPosts.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-xs font-bold text-slate-800 dark:text-slate-200">
              {isUr ? 'پول کے نتائج' : 'Poll Results'}
            </h4>
            <div className="space-y-2">
              {pollPosts.map((poll) => {
                const pcts = computePollPercentages(poll.pollCounts, poll.totalVotes);
                return (
                  <div
                    key={poll.postId}
                    className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B141A] space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                      <span className="truncate">{poll.pollQuestion}</span>
                      <span className="text-[11px] text-slate-500 shrink-0 tabular-nums">
                        {poll.totalVotes} {isUr ? 'ووٹ' : 'votes'}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {poll.pollOptions.map((opt, idx) => (
                        <div key={`${poll.postId}-${idx}`} className="space-y-0.5">
                          <div className="flex justify-between text-[11px]">
                            <span className="truncate">{opt}</span>
                            <span className="tabular-nums font-medium">{pcts[idx] || 0}%</span>
                          </div>
                          <div className="h-1.5 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-[#00A884]"
                              style={{ width: `${pcts[idx] || 0}%` }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Administrator Management */}
        <div className="space-y-2">
          <h4 className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4 text-[#00A884]" />
            <span>{isUr ? 'ایڈمنسٹریٹرز کا انتظام' : 'Administrators'}</span>
          </h4>
          {isOwner && (
            <form onSubmit={handleAddAdmin} className="flex gap-2">
              <input
                type="text"
                value={adminInput}
                onChange={(e) => setAdminInput(e.target.value)}
                placeholder={isUr ? '@username یا WAQAS ID' : '@username or WC-XXXXXX'}
                className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B141A] text-xs"
              />
              <button
                type="submit"
                disabled={adminBusy}
                className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1 shrink-0 disabled:opacity-60"
              >
                {adminBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UserPlus className="w-3.5 h-3.5" />}
                <span>{isUr ? 'شامل کریں' : 'Add'}</span>
              </button>
            </form>
          )}
          {adminMsg && (
            <p className="text-[11px] text-emerald-700 dark:text-emerald-400">{adminMsg}</p>
          )}
          {loadingAdmins ? (
            <div className="py-3 text-center text-xs text-slate-400">
              {isUr ? 'لوڈ ہو رہا ہے...' : 'Loading admins...'}
            </div>
          ) : (
            <div className="space-y-1.5">
              {admins.map((a) => (
                <div
                  key={a.uid}
                  className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-8 h-8 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center overflow-hidden shrink-0">
                      {a.photoUrl ? (
                        <img
                          src={a.photoUrl}
                          alt={a.displayName}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        a.displayName.slice(0, 1).toUpperCase()
                      )}
                    </div>
                    <div className="min-w-0">
                      <p className="font-semibold truncate">{a.displayName}</p>
                      <p className="text-[10px] text-slate-500 uppercase">{a.role}</p>
                    </div>
                  </div>
                  {isOwner && a.role !== 'owner' && (
                    <button
                      type="button"
                      onClick={() => handleRemoveAdmin(a.uid)}
                      disabled={adminBusy}
                      className="p-1.5 rounded-lg text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                      title={isUr ? 'ایڈمن ہٹائیں' : 'Remove admin'}
                    >
                      <UserMinus className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Owner Privacy Note */}
        <p className="text-[11px] text-slate-500 p-2.5 rounded-xl bg-slate-50 dark:bg-[#0B141A] border border-slate-200/70 dark:border-slate-800">
          {isUr
            ? 'رازداری کی حفاظت: فالوورز کے فون نمبر اور ای میل ایڈریسز نہ تو دوسرے فالوورز کو نظر آتے ہیں اور نہ چینل ڈیش بورڈ میں دکھائے جاتے ہیں۔'
            : 'Privacy protected: follower phone numbers and Gmail addresses are never exposed in channels.'}
        </p>

        {error && (
          <p className="p-2.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 text-xs">
            {error}
          </p>
        )}

        {/* Delete Channel with confirmation */}
        {isOwner && (
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="w-full py-2.5 rounded-xl border border-rose-300 dark:border-rose-800 text-rose-600 dark:text-rose-400 text-xs font-semibold flex items-center justify-center gap-1.5 hover:bg-rose-50 dark:hover:bg-rose-950/30"
              >
                <Trash2 className="w-4 h-4" />
                <span>{isUr ? 'چینل حذف کریں' : 'Delete Channel'}</span>
              </button>
            ) : (
              <div className="p-3 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-300 dark:border-rose-800 space-y-2.5">
                <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">
                  {isUr
                    ? `تصدیق کے لیے چینل کا نام "${channel.name}" لکھیں:`
                    : `Type "${channel.name}" to permanently delete this channel and all its updates:`}
                </p>
                <input
                  type="text"
                  value={deleteTyped}
                  onChange={(e) => setDeleteTyped(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-rose-300 dark:border-rose-800 bg-white dark:bg-[#0B141A] text-xs"
                  placeholder={channel.name}
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDelete(false);
                      setDeleteTyped('');
                    }}
                    className="flex-1 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-semibold"
                  >
                    {isUr ? 'منسوخ' : 'Cancel'}
                  </button>
                  <button
                    type="button"
                    disabled={deleting || deleteTyped.trim() !== channel.name.trim()}
                    onClick={handleDeleteChannel}
                    className="flex-1 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-50"
                  >
                    {deleting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    <span>{isUr ? 'ہمیشہ کے لیے حذف کریں' : 'Confirm Delete'}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
