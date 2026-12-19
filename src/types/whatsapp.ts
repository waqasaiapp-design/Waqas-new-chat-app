export type WhatsAppMessageDirection = 'incoming' | 'outgoing';

export type WhatsAppMessageType =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'document'
  | 'template'
  | 'interactive'
  | 'unknown';

export type WhatsAppDeliveryStatus =
  | 'pending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed';

export interface WhatsAppBusinessProfile {
  verifiedName?: string;
  displayPhoneNumber?: string;
  qualityRating?: string;
}

export interface WhatsAppGatewayRegistration {
  uid: string;
  routingCode: string;
  displayLabel: string;
  ownWhatsAppPhone?: string;
  gatewayNumber?: string;
  inviteLink: string | null;
  updatedAtMs: number;
}

export interface WhatsAppLinkedContact {
  waId: string;
  phoneNumber: string;
  displayName: string;
  ownerUid: string;
  createdAtMs: number;
}

export interface WhatsAppConfigStatus {
  configured: boolean;
  missingVars: string[];
  accessTokenConfigured: boolean;
  phoneNumberIdConfigured: boolean;
  businessAccountIdConfigured: boolean;
  webhookVerifyConfigured: boolean;
  webhookSecretConfigured: boolean;
  gatewayNumber: string | null;
  apiVersion: string;
  webhookCallbackPath: string;
  ownerBound: boolean;
  ownerSource: 'env' | 'claimed' | 'none';
  isAuthorizedOwner: boolean;
  connected: boolean;
  businessProfile?: WhatsAppBusinessProfile;
  unroutedCount: number;
  storageNotice: string;
}

export interface WhatsAppConversation {
  waId: string;
  phoneNumber: string;
  displayName: string;
  ownerUid: string | null;
  routingSource?: 'code' | 'contact' | 'admin' | 'manual' | 'unrouted';
  lastMessagePreview: string;
  lastMessageDirection: WhatsAppMessageDirection;
  lastMessageAtMs: number;
  lastIncomingAtMs: number | null;
  unreadCount: number;
  windowOpen: boolean;
  source: 'whatsapp';
}

export interface WhatsAppMessage {
  id: string;
  waId: string;
  ownerUid?: string | null;
  direction: WhatsAppMessageDirection;
  type: WhatsAppMessageType;
  text: string;
  mediaId?: string;
  mediaMime?: string;
  mediaName?: string;
  mediaCaption?: string;
  templateName?: string;
  templateLanguage?: string;
  timestampMs: number;
  status: WhatsAppDeliveryStatus;
  errorMessage?: string;
}

export interface WhatsAppTemplateSummary {
  name: string;
  language: string;
  category: string;
  status: string;
  bodyText?: string;
}

export interface WhatsAppRecentRecipient {
  digits: string;
  displayName: string;
  lastUsedAtMs: number;
}

export interface WhatsAppContactPick {
  name: string;
  tel: string;
  digits: string;
}

export interface WhatsAppSendResult {
  ok: boolean;
  message?: WhatsAppMessage;
  error?: string;
  code?: string;
}
