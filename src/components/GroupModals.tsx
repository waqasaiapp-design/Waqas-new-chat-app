import React, { useEffect, useState } from 'react';
import {
  Ban,
  Copy,
  Link2,
  Lock,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Unlock,
  UserMinus,
  UserPlus,
  X,
} from 'lucide-react';
import {
  addMemberToGroup,
  createGroupConversation,
  getMyProfile,
  joinGroupByInviteCode,
  removeOrLeaveGroup,
  submitAbuseReport,
  updateGroupSettings,
  updateMemberRole,
} from '../lib/chatService';
import { ContactRecord, Conversation, ConversationMember, UserProfile } from '../types/chat';

interface NewGroupModalProps {
  myProfile: UserProfile;
  contacts: ContactRecord[];
  onClose: () => void;
  onCreated: (convId: string) => void;
}

export const NewGroupModal: React.FC<NewGroupModalProps> = ({
  myProfile,
  contacts,
  onClose,
  onCreated,
}) => {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [contactProfiles, setContactProfiles] = useState<UserProfile[]>([]);
  const [selectedUids, setSelectedUids] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    Promise.all(
      contacts.filter((c) => !c.blocked).map((c) => getMyProfile(c.contactUid))
    ).then((list) => setContactProfiles(list.filter((p): p is UserProfile => Boolean(p))));
  }, [contacts]);

  const toggleMember = (uid: string) => {
    setSelectedUids((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setCreating(true);
    try {
      const members = contactProfiles.filter((p) => selectedUids.has(p.uid));
      const convId = await createGroupConversation({
        myProfile,
        title,
        description,
        photoUrl: '',
        members,
      });
      onCreated(convId);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <form
        onSubmit={handleSubmit}
        className="max-w-md w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-6 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-display font-bold text-base">Create New Group</h3>
          <button type="button" onClick={onClose}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <input
          type="text"
          required
          maxLength={100}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Group name"
          className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
        />

        <input
          type="text"
          maxLength={400}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Group description (optional)"
          className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm"
        />

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-slate-500">Add Members from Contacts</p>
          <div className="max-h-48 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-xl divide-y divide-slate-100 dark:divide-slate-800">
            {contactProfiles.length === 0 ? (
              <p className="p-3 text-xs text-slate-400">No contacts saved yet. You can add members later or share the group invite code.</p>
            ) : (
              contactProfiles.map((p) => (
                <label key={p.uid} className="p-2.5 flex items-center justify-between text-xs cursor-pointer">
                  <span>{p.fullName} (@{p.username})</span>
                  <input
                    type="checkbox"
                    checked={selectedUids.has(p.uid)}
                    onChange={() => toggleMember(p.uid)}
                  />
                </label>
              ))
            )}
          </div>
        </div>

        <button
          type="submit"
          disabled={creating}
          className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold"
        >
          {creating ? 'Creating Group...' : 'Create Group'}
        </button>
      </form>
    </div>
  );
};

interface JoinGroupModalProps {
  myProfile: UserProfile;
  onClose: () => void;
  onJoined: (convId: string) => void;
}

export const JoinGroupModal: React.FC<JoinGroupModalProps> = ({
  myProfile,
  onClose,
  onJoined,
}) => {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [joining, setJoining] = useState(false);

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setJoining(true);
    try {
      const convId = await joinGroupByInviteCode(myProfile, code);
      onJoined(convId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid invite code.');
    } finally {
      setJoining(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <form
        onSubmit={handleJoin}
        className="max-w-sm w-full rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-6 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-display font-bold text-base">Join Group via Invite Code</h3>
          <button type="button" onClick={onClose}>
            <X className="w-4 h-4" />
          </button>
        </div>
        {error && <p className="text-xs text-rose-600">{error}</p>}
        <input
          type="text"
          required
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="WCINV-XXXXXXXXXX"
          className="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B141A] text-sm font-mono"
        />
        <button
          type="submit"
          disabled={joining}
          className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-semibold"
        >
          {joining ? 'Joining...' : 'Join Group'}
        </button>
      </form>
    </div>
  );
};

interface ConversationInfoModalProps {
  myProfile: UserProfile;
  conversation: Conversation;
  members: ConversationMember[];
  contacts: ContactRecord[];
  isBlocked?: boolean;
  isLocked?: boolean;
  onToggleBlockPeer?: (peer: UserProfile) => Promise<void> | void;
  onToggleLockChat?: () => Promise<void> | void;
  onClose: () => void;
  onLeftGroup: () => void;
}

export const ConversationInfoModal: React.FC<ConversationInfoModalProps> = ({
  myProfile,
  conversation,
  members,
  contacts,
  isBlocked,
  isLocked,
  onToggleBlockPeer,
  onToggleLockChat,
  onClose,
  onLeftGroup,
}) => {
  const [memberProfiles, setMemberProfiles] = useState<Record<string, UserProfile>>({});
  const [contactProfiles, setContactProfiles] = useState<UserProfile[]>([]);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    Promise.all(members.map((m) => getMyProfile(m.uid))).then((list) => {
      const map: Record<string, UserProfile> = {};
      list.forEach((p) => {
        if (p) map[p.uid] = p;
      });
      setMemberProfiles(map);
    });
    Promise.all(contacts.map((c) => getMyProfile(c.contactUid))).then((list) => {
      setContactProfiles(list.filter((p): p is UserProfile => Boolean(p)));
    });
  }, [members, contacts]);

  const isAdmin = members.find((m) => m.uid === myProfile.uid)?.role === 'admin';
  const existingUids = new Set(members.map((m) => m.uid));
  const addableContacts = contactProfiles.filter((p) => !existingUids.has(p.uid));

  const peerMember = conversation.type === 'direct'
    ? members.find((m) => m.uid !== myProfile.uid)
    : undefined;
  const directPeerProfile = peerMember ? memberProfiles[peerMember.uid] : undefined;
  const directContactBlocked =
    typeof isBlocked === 'boolean'
      ? isBlocked
      : Boolean(peerMember && contacts.find((c) => c.contactUid === peerMember.uid)?.blocked);

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="max-w-md w-full max-h-[85vh] overflow-y-auto rounded-2xl bg-white dark:bg-[#111B21] border border-slate-200 dark:border-slate-800 p-6 space-y-5">
        <div className="flex items-center justify-between">
          <h3 className="font-display font-bold text-base">
            {conversation.type === 'group' ? 'Group Details' : 'Contact Info'}
          </h3>
          <button type="button" onClick={onClose}>
            <X className="w-4 h-4" />
          </button>
        </div>

        {notice && (
          <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
            {notice}
          </div>
        )}

        {conversation.type === 'direct' ? (
          <div className="space-y-4">
            <div className="flex flex-col items-center text-center space-y-2">
              <div className="w-20 h-20 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-bold text-2xl flex items-center justify-center overflow-hidden">
                {directPeerProfile?.photoUrl ? (
                  <img
                    src={directPeerProfile.photoUrl}
                    alt={directPeerProfile.fullName}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  (directPeerProfile?.fullName || conversation.title).slice(0, 1).toUpperCase()
                )}
              </div>
              <div>
                <h4 className="text-lg font-bold">
                  {directPeerProfile?.fullName || conversation.title}
                </h4>
                {directPeerProfile?.username && (
                  <p className="text-xs text-slate-500">@{directPeerProfile.username}</p>
                )}
                {directPeerProfile?.waqasId && (
                  <p className="text-[11px] font-mono text-emerald-600 dark:text-emerald-400">
                    ID: {directPeerProfile.waqasId}
                  </p>
                )}
              </div>
            </div>

            {directPeerProfile?.about && (
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-[#0B141A] text-xs text-slate-600 dark:text-slate-300">
                <span className="block text-[10px] uppercase tracking-wide text-slate-400 mb-0.5">
                  About
                </span>
                {directPeerProfile.about}
              </div>
            )}

            <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              {onToggleLockChat && (
                <button
                  type="button"
                  onClick={() => onToggleLockChat()}
                  className="w-full py-2.5 px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center justify-center gap-2 hover:bg-emerald-50 dark:hover:bg-slate-800"
                >
                  {isLocked ? <Unlock className="w-4 h-4 text-emerald-600" /> : <Lock className="w-4 h-4 text-emerald-600" />}
                  <span>{isLocked ? 'Unlock Chat' : 'Lock Chat with PIN / Biometrics'}</span>
                </button>
              )}

              {directPeerProfile && onToggleBlockPeer && (
                <button
                  type="button"
                  onClick={async () => {
                    await onToggleBlockPeer(directPeerProfile);
                    setNotice(
                      directContactBlocked
                        ? `${directPeerProfile.fullName} unblocked.`
                        : `${directPeerProfile.fullName} blocked.`
                    );
                  }}
                  className={`w-full py-2.5 px-3 rounded-xl border text-xs font-semibold flex items-center justify-center gap-2 ${
                    directContactBlocked
                      ? 'border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-400'
                      : 'border-rose-200 dark:border-rose-900 text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {directContactBlocked ? <ShieldCheck className="w-4 h-4" /> : <Ban className="w-4 h-4" />}
                  <span>
                    {directContactBlocked
                      ? `Unblock ${directPeerProfile.fullName}`
                      : `Block ${directPeerProfile.fullName}`}
                  </span>
                </button>
              )}

              {peerMember && (
                <button
                  type="button"
                  onClick={async () => {
                    await submitAbuseReport({
                      reporterId: myProfile.uid,
                      targetType: 'user',
                      targetId: peerMember.uid,
                      reason: 'Abusive chat activity',
                      details: `Reported from conversation ${conversation.convId}`,
                    });
                    setNotice('User reported.');
                  }}
                  className="w-full py-2 px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-rose-600 dark:text-rose-400 text-xs font-medium flex items-center justify-center gap-2"
                >
                  <ShieldAlert className="w-4 h-4" />
                  <span>Report Contact</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className="space-y-1">
              <h4 className="text-lg font-bold">{conversation.title}</h4>
              {conversation.description && (
                <p className="text-xs text-slate-500">{conversation.description}</p>
              )}
            </div>

            {onToggleLockChat && (
              <button
                type="button"
                onClick={() => onToggleLockChat()}
                className="w-full py-2.5 px-3 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center justify-center gap-2 hover:bg-emerald-50 dark:hover:bg-slate-800"
              >
                {isLocked ? <Unlock className="w-4 h-4 text-emerald-600" /> : <Lock className="w-4 h-4 text-emerald-600" />}
                <span>{isLocked ? 'Unlock Group Chat' : 'Lock Group Chat with PIN / Biometrics'}</span>
              </button>
            )}

            {conversation.inviteCode && (
              <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold flex items-center gap-1.5">
                    <Link2 className="w-3.5 h-3.5 text-emerald-600" /> Invite Code
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(conversation.inviteCode!);
                      setNotice('Invite code copied.');
                    }}
                    className="text-emerald-700 dark:text-emerald-400 flex items-center gap-1"
                  >
                    <Copy className="w-3.5 h-3.5" /> Copy
                  </button>
                </div>
                <p className="font-mono text-slate-700 dark:text-slate-300">{conversation.inviteCode}</p>
                {isAdmin && (
                  <label className="flex items-center justify-between pt-1 cursor-pointer">
                    <span>Invite Link Enabled</span>
                    <input
                      type="checkbox"
                      checked={conversation.inviteEnabled}
                      onChange={(e) =>
                        updateGroupSettings(conversation.convId, { inviteEnabled: e.target.checked })
                      }
                    />
                  </label>
                )}
              </div>
            )}

            {isAdmin && (
              <label className="flex items-center justify-between text-xs cursor-pointer p-3 rounded-xl border border-slate-200 dark:border-slate-800">
                <span>Only Admins Can Send Messages</span>
                <input
                  type="checkbox"
                  checked={conversation.onlyAdminsPost}
                  onChange={(e) =>
                    updateGroupSettings(conversation.convId, { onlyAdminsPost: e.target.checked })
                  }
                />
              </label>
            )}

            <div className="space-y-2">
              <p className="text-xs font-semibold text-slate-500">Members ({members.length})</p>
              <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl">
                {members.map((m) => {
                  const prof = memberProfiles[m.uid];
                  return (
                    <div key={m.uid} className="p-2.5 flex items-center justify-between text-xs">
                      <div>
                        <p className="font-medium">{prof?.fullName || m.uid}</p>
                        <p className="text-[11px] text-emerald-600">{m.role}</p>
                      </div>
                      {isAdmin && m.uid !== myProfile.uid && (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() =>
                              updateMemberRole(
                                conversation.convId,
                                m.uid,
                                m.role === 'admin' ? 'member' : 'admin'
                              )
                            }
                            className="p-1.5 rounded hover:bg-emerald-50 dark:hover:bg-slate-800"
                            title="Toggle admin"
                          >
                            <Shield className="w-3.5 h-3.5 text-emerald-600" />
                          </button>
                          <button
                            type="button"
                            onClick={() => removeOrLeaveGroup(conversation.convId, m.uid, false)}
                            className="p-1.5 rounded hover:bg-rose-50 dark:hover:bg-rose-950/30 text-rose-500"
                            title="Remove member"
                          >
                            <UserMinus className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {isAdmin && addableContacts.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-semibold text-slate-500">Add Contact to Group</p>
                {addableContacts.map((c) => (
                  <button
                    key={c.uid}
                    type="button"
                    onClick={() =>
                      addMemberToGroup(
                        conversation.convId,
                        myProfile.uid,
                        c,
                        conversation.title,
                        conversation.photoUrl
                      )
                    }
                    className="w-full p-2 rounded-xl border border-slate-200 dark:border-slate-800 text-xs flex items-center justify-between hover:bg-emerald-50 dark:hover:bg-slate-800"
                  >
                    <span>{c.fullName}</span>
                    <UserPlus className="w-3.5 h-3.5 text-emerald-600" />
                  </button>
                ))}
              </div>
            )}

            <div className="flex gap-2 pt-2">
              <button
                type="button"
                onClick={async () => {
                  await removeOrLeaveGroup(conversation.convId, myProfile.uid, true);
                  onLeftGroup();
                }}
                className="flex-1 py-2 rounded-xl border border-rose-200 text-rose-600 text-xs font-semibold"
              >
                Leave Group
              </button>
              <button
                type="button"
                onClick={async () => {
                  await submitAbuseReport({
                    reporterId: myProfile.uid,
                    targetType: 'group',
                    targetId: conversation.convId,
                    reason: 'Abusive group content',
                    details: `Group ${conversation.title}`,
                  });
                  setNotice('Group reported.');
                }}
                className="flex-1 py-2 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium"
              >
                Report Group
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
