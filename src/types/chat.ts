export type Language = 'en' | 'ur';
export type ThemeMode = 'light' | 'dark';
export type MainTab = 'chats' | 'online' | 'nearby' | 'share' | 'updates' | 'channels' | 'calls' | 'contacts' | 'videos' | 'youtube' | 'downloader' | 'photos' | 'audio' | 'music' | 'settings';
export type PrivacyScope = 'everyone' | 'contacts' | 'nobody';
export type StatusPrivacyMode = 'contacts' | 'except' | 'only' | 'close_friends' | 'everyone';
export type PresenceConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'reconnecting'
  | 'connected'
  | 'unavailable'
  | 'auth_error';
export type UserPresenceActivity = 'active' | 'online' | 'connecting' | 'offline';

export interface UserPresenceSnapshot {
  uid: string;
  online: boolean;
  activity: UserPresenceActivity;
  lastSeenMs: number | null;
  sessionCount: number;
  source: 'rtdb' | 'ws' | 'firestore';
  updatedAtMs: number;
}

export interface UserProfile {
  uid: string;
  waqasId: string;
  fullName: string;
  username: string;
  usernameLower: string;
  about: string;
  photoUrl: string;
  publicKeyJwk?: string;
  isOnline: boolean;
  lastSeen?: unknown;
  privacyProfilePhoto: PrivacyScope;
  privacyAbout: PrivacyScope;
  privacyLastSeen: PrivacyScope;
  privacyOnline: PrivacyScope;
  privacyReadReceipts: boolean;
  privacyStatus: 'contacts' | 'everyone';
  statusPrivacyMode?: StatusPrivacyMode;
  statusExcludedUids?: string[];
  statusIncludedUids?: string[];
  statusCloseFriendsUids?: string[];
  statusAllowSharing?: boolean;
  allowEmailLookup: boolean;
  allowPhoneLookup: boolean;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface UserPrivateInfo {
  uid: string;
  email?: string;
  emailLower?: string;
  phoneNumber?: string;
  authMethod: 'email' | 'phone' | 'google';
  pinHash?: string;
  biometricEnabled?: boolean;
  biometricCredentialId?: string;
  autoLockTimeoutMs?: number;
  notifyMessages: boolean;
  notifyCalls: boolean;
  notifyGroups: boolean;
  notifyStatus: boolean;
  notifySound?: boolean;
  notifyVibrate?: boolean;
  hideLockedPreviews?: boolean;
  fcmToken?: string;
  fcmUpdatedAtMs?: number;
  language: Language;
  theme: ThemeMode;
  updatedAt: unknown;
}

export interface ContactRecord {
  contactUid: string;
  displayName: string;
  blocked: boolean;
  createdAt: unknown;
}

export interface BlockedPeerRecord {
  blockedUid: string;
  blocked: boolean;
  updatedAt: unknown;
}

export interface InboxEntry {
  convId: string;
  type: 'direct' | 'group';
  peerUid?: string;
  title: string;
  photoUrl: string;
  lastMessagePreview: string;
  lastMessageSenderId: string;
  lastMessageAt: unknown;
  unreadCount: number;
  pinned: boolean;
  archived: boolean;
  locked?: boolean;
  clearedBeforeMs?: number;
  mutedUntil: number;
  updatedAt: unknown;
}

export interface Conversation {
  convId: string;
  type: 'direct' | 'group';
  title: string;
  description: string;
  photoUrl: string;
  inviteCode?: string;
  inviteEnabled: boolean;
  onlyAdminsPost: boolean;
  createdBy: string;
  memberCount: number;
  lastMessagePreview: string;
  lastMessageSenderId: string;
  lastMessageAt: unknown;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface ConversationMember {
  uid: string;
  role: 'admin' | 'member';
  addedBy: string;
  canSend: boolean;
  joinedAt: unknown;
}

export type MessageType = 'text' | 'image' | 'video' | 'voice' | 'audio' | 'file';

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  type: MessageType;
  text: string;
  ciphertext?: string;
  iv?: string;
  senderPublicKeyJwk?: string;
  isEncrypted: boolean;
  mediaUrl?: string;
  mediaName?: string;
  mediaSize?: number;
  mediaMime?: string;
  audioDuration?: number;
  viewOnce?: boolean;
  viewOnceConsumed?: boolean;
  viewOnceOpenedAt?: unknown;
  viewOnceOpenedByUid?: string;
  replyToId?: string;
  replyPreview?: string;
  forwarded: boolean;
  edited: boolean;
  deletedForEveryone: boolean;
  deletedForIds: string[];
  deliveredByIds: string[];
  readByIds: string[];
  reactionEntries: string[];
  createdAt: unknown;
  updatedAt: unknown;
  pendingSync?: boolean;
}

export interface FriendRequestRecord {
  requestId: string;
  fromUid: string;
  toUid: string;
  participantIds: [string, string];
  status: 'pending' | 'accepted' | 'rejected' | 'cancelled';
  senderName: string;
  senderUsername: string;
  senderPhoto: string;
  recipientName: string;
  recipientUsername: string;
  recipientPhoto: string;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface FriendRecord {
  friendUid: string;
  requestId: string;
  displayName: string;
  username: string;
  photoUrl: string;
  isCloseFriend: boolean;
  createdAt: unknown;
  updatedAt: unknown;
}

export interface StatusUpdate {
  id: string;
  uid: string;
  authorName: string;
  authorPhoto: string;
  type: 'text' | 'image' | 'video';
  text: string;
  bgColor: string;
  fontStyle?: 'sans' | 'serif' | 'mono';
  mediaUrl: string;
  caption: string;
  privacy: 'contacts' | 'everyone';
  privacyMode?: StatusPrivacyMode;
  excludedUids?: string[];
  includedUids?: string[];
  /** Uids allowed to read this status (enforced by Firestore rules). */
  visibleTo?: string[];
  /** Whether viewers can reshare or forward this status in-app. */
  allowSharing?: boolean;
  /** Present only on public "everyone" statuses; equals expiresAtMs. */
  everyoneExpiresAtMs?: number;
  createdAt: unknown;
  expiresAtMs: number;
}

export interface StatusViewer {
  viewerUid: string;
  viewerName: string;
  viewedAt: unknown;
}

export interface LinkedDeviceRecord {
  deviceId: string;
  deviceName: string;
  osType: 'Android' | 'iPhone' | 'Web';
  browserName: string;
  status: 'active' | 'revoked';
  isPrimary?: boolean;
  linkedAt: unknown;
  lastActiveAt: unknown;
}

export interface CallRecord {
  callId: string;
  callerId: string;
  callerName: string;
  callerPhoto: string;
  calleeId: string;
  calleeName: string;
  calleePhoto: string;
  participantIds: [string, string];
  type: 'voice' | 'video';
  status: 'ringing' | 'active' | 'ended' | 'missed' | 'rejected';
  durationSec: number;
  startedAt: unknown;
  updatedAt: unknown;
}
