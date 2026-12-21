import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  WhatsAppBusinessProfile,
  WhatsAppConfigStatus,
  WhatsAppConversation,
  WhatsAppDeliveryStatus,
  WhatsAppGatewayRegistration,
  WhatsAppLinkedContact,
  WhatsAppMessage,
  WhatsAppMessageType,
  WhatsAppTemplateSummary,
} from '../src/types/whatsapp';
import {
  buildGatewayInviteUrl,
  isInside24hWindow,
  normalizeRoutingCode,
  normalizeWhatsAppPhone,
  parseRoutingCommandFromText,
  validateWhatsAppTemplateInput,
} from '../src/lib/whatsappUtils';

const MAX_PROCESSED_EVENTS = 1500;
const MAX_MESSAGES_PER_CONV = 400;

interface WhatsAppEnvConfig {
  accessToken: string;
  phoneNumberId: string;
  businessAccountId: string;
  verifyToken: string;
  appSecret: string;
  gatewayNumber: string;
  apiVersion: string;
  envOwnerUid: string;
}

interface StoredConversation {
  waId: string;
  phoneNumber: string;
  displayName: string;
  ownerUid: string | null;
  routingSource: 'code' | 'contact' | 'admin' | 'manual' | 'unrouted';
  lastMessagePreview: string;
  lastMessageDirection: 'incoming' | 'outgoing';
  lastMessageAtMs: number;
  lastIncomingAtMs: number | null;
  unreadCount: number;
}

interface StoredUserRegistration {
  uid: string;
  routingCode: string;
  displayLabel: string;
  ownWhatsAppPhone?: string;
  updatedAtMs: number;
}

interface WhatsAppStoreState {
  version: 2;
  claimedOwnerUid: string | null;
  connected: boolean;
  businessProfile?: WhatsAppBusinessProfile;
  registrationsByUid: Record<string, StoredUserRegistration>;
  linkedContactsByWaId: Record<string, WhatsAppLinkedContact>;
  conversations: Record<string, StoredConversation>;
  messages: Record<string, WhatsAppMessage[]>;
  processedEventKeys: string[];
}

export interface WebhookIncomingEvent {
  ownerUid: string | null;
  waId: string;
  displayName: string;
  preview: string;
  messageId: string;
  timestampMs: number;
  routingSource: StoredConversation['routingSource'];
}

export interface WebhookStatusEvent {
  ownerUid: string | null;
  waId: string;
  messageId: string;
  status: WhatsAppDeliveryStatus;
  errorMessage?: string;
}

export function readWhatsAppEnv(env: NodeJS.ProcessEnv = process.env): WhatsAppEnvConfig {
  const rawVersion = (env.WHATSAPP_API_VERSION || 'v21.0').trim();
  const apiVersion = /^v\d+\.\d+$/.test(rawVersion) ? rawVersion : 'v21.0';
  const rawGateway = (env.WHATSAPP_GATEWAY_NUMBER || '').trim();
  const normalizedGateway = rawGateway ? normalizeWhatsAppPhone(rawGateway) : null;
  return {
    accessToken: (env.WHATSAPP_ACCESS_TOKEN || '').trim(),
    phoneNumberId: (env.WHATSAPP_PHONE_NUMBER_ID || '').trim(),
    businessAccountId: (env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim(),
    verifyToken: (env.WHATSAPP_VERIFY_TOKEN || env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim(),
    appSecret: (env.WHATSAPP_APP_SECRET || '').trim(),
    gatewayNumber: normalizedGateway?.valid ? normalizedGateway.digits : '',
    apiVersion,
    envOwnerUid: (env.WHATSAPP_OWNER_UID || '').trim(),
  };
}

export function getMissingWhatsAppEnvVars(cfg: WhatsAppEnvConfig): string[] {
  const missing: string[] = [];
  if (!cfg.accessToken) missing.push('WHATSAPP_ACCESS_TOKEN');
  if (!cfg.phoneNumberId) missing.push('WHATSAPP_PHONE_NUMBER_ID');
  if (!cfg.businessAccountId) missing.push('WHATSAPP_BUSINESS_ACCOUNT_ID');
  if (!cfg.verifyToken) missing.push('WHATSAPP_VERIFY_TOKEN');
  if (!cfg.appSecret) missing.push('WHATSAPP_APP_SECRET');
  return missing;
}

function getStorePath(): string {
  const baseDir = process.env.WA_DATA_DIR?.trim()
    ? path.resolve(process.env.WA_DATA_DIR.trim())
    : path.resolve(process.cwd(), 'data');
  return path.join(baseDir, 'whatsapp-store.json');
}

function emptyState(): WhatsAppStoreState {
  return {
    version: 2,
    claimedOwnerUid: null,
    connected: false,
    registrationsByUid: {},
    linkedContactsByWaId: {},
    conversations: {},
    messages: {},
    processedEventKeys: [],
  };
}

function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const STATUS_RANK: Record<WhatsAppDeliveryStatus, number> = {
  failed: 0,
  pending: 1,
  sent: 2,
  delivered: 3,
  read: 4,
};

function isAllowedMetaMediaHost(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'lookaside.fbsbx.com' ||
      host.endsWith('.fbsbx.com') ||
      host.endsWith('.fbcdn.net') ||
      host === 'graph.facebook.com' ||
      host.endsWith('.whatsapp.net')
    );
  } catch {
    return false;
  }
}

function generateDefaultRoutingCode(uid: string): string {
  const digest = crypto.createHash('sha256').update(uid).digest('hex').slice(0, 6).toUpperCase();
  return `WC-${digest}`;
}

export class WhatsAppBridgeService {
  private state: WhatsAppStoreState;
  private storePath: string;
  private persistEnabled: boolean;

  constructor(options?: { storePath?: string; persist?: boolean }) {
    this.storePath = options?.storePath || getStorePath();
    this.persistEnabled = options?.persist !== false;
    this.state = this.loadState();
  }

  private loadState(): WhatsAppStoreState {
    if (!this.persistEnabled) return emptyState();
    try {
      if (!fs.existsSync(this.storePath)) return emptyState();
      const raw = fs.readFileSync(this.storePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<WhatsAppStoreState> & {
        conversations?: Record<string, Partial<StoredConversation>>;
      };
      const defaultOwner =
        typeof parsed.claimedOwnerUid === 'string' ? parsed.claimedOwnerUid : null;
      const migratedConvs: Record<string, StoredConversation> = {};
      if (parsed.conversations && typeof parsed.conversations === 'object') {
        for (const [waId, c] of Object.entries(parsed.conversations)) {
          if (!c || typeof c !== 'object') continue;
          const ownerUid =
            typeof c.ownerUid === 'string'
              ? c.ownerUid
              : c.ownerUid === null
                ? null
                : defaultOwner;
          migratedConvs[waId] = {
            waId: c.waId || waId,
            phoneNumber: c.phoneNumber || `+${waId}`,
            displayName: c.displayName || `+${waId}`,
            ownerUid,
            routingSource: c.routingSource || (ownerUid ? 'admin' : 'unrouted'),
            lastMessagePreview: c.lastMessagePreview || '',
            lastMessageDirection: c.lastMessageDirection || 'incoming',
            lastMessageAtMs: typeof c.lastMessageAtMs === 'number' ? c.lastMessageAtMs : Date.now(),
            lastIncomingAtMs: typeof c.lastIncomingAtMs === 'number' ? c.lastIncomingAtMs : null,
            unreadCount: typeof c.unreadCount === 'number' ? c.unreadCount : 0,
          };
        }
      }
      return {
        version: 2,
        claimedOwnerUid: defaultOwner,
        connected: Boolean(parsed.connected),
        businessProfile: parsed.businessProfile,
        registrationsByUid:
          parsed.registrationsByUid && typeof parsed.registrationsByUid === 'object'
            ? parsed.registrationsByUid
            : {},
        linkedContactsByWaId:
          parsed.linkedContactsByWaId && typeof parsed.linkedContactsByWaId === 'object'
            ? parsed.linkedContactsByWaId
            : {},
        conversations: migratedConvs,
        messages: parsed.messages && typeof parsed.messages === 'object' ? parsed.messages : {},
        processedEventKeys: Array.isArray(parsed.processedEventKeys)
          ? parsed.processedEventKeys.slice(-MAX_PROCESSED_EVENTS)
          : [],
      };
    } catch {
      return emptyState();
    }
  }

  private saveState(): void {
    if (!this.persistEnabled) return;
    try {
      const dir = path.dirname(this.storePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tmpPath = `${this.storePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.storePath);
    } catch {
      // Non-fatal: keep in-memory state active for this session
    }
  }

  private getEffectiveOwner(cfg: WhatsAppEnvConfig): {
    ownerUid: string | null;
    source: 'env' | 'claimed' | 'none';
  } {
    if (cfg.envOwnerUid) return { ownerUid: cfg.envOwnerUid, source: 'env' };
    if (this.state.claimedOwnerUid) return { ownerUid: this.state.claimedOwnerUid, source: 'claimed' };
    return { ownerUid: null, source: 'none' };
  }

  public isAuthorizedOwner(uid: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
    if (!uid) return false;
    const cfg = readWhatsAppEnv(env);
    const { ownerUid } = this.getEffectiveOwner(cfg);
    if (!ownerUid) return false;
    return safeCompareStrings(uid, ownerUid);
  }

  public getEffectiveGatewayNumber(env: NodeJS.ProcessEnv = process.env): string {
    const cfg = readWhatsAppEnv(env);
    if (cfg.gatewayNumber) return cfg.gatewayNumber;
    const fromProfile = this.state.businessProfile?.displayPhoneNumber;
    if (fromProfile) {
      const norm = normalizeWhatsAppPhone(fromProfile);
      if (norm.valid) return norm.digits;
    }
    return '';
  }

  public getConfigStatus(uid: string | undefined, env: NodeJS.ProcessEnv = process.env): WhatsAppConfigStatus {
    const cfg = readWhatsAppEnv(env);
    const missingVars = getMissingWhatsAppEnvVars(cfg);
    const configured = Boolean(cfg.accessToken && cfg.phoneNumberId);
    const { ownerUid, source } = this.getEffectiveOwner(cfg);
    const isOwner = Boolean(uid && ownerUid && safeCompareStrings(uid, ownerUid));
    const gatewayDigits = this.getEffectiveGatewayNumber(env);
    const unroutedCount = isOwner
      ? Object.values(this.state.conversations).filter((c) => !c.ownerUid).length
      : 0;

    return {
      configured,
      missingVars,
      accessTokenConfigured: Boolean(cfg.accessToken),
      phoneNumberIdConfigured: Boolean(cfg.phoneNumberId),
      businessAccountIdConfigured: Boolean(cfg.businessAccountId),
      webhookVerifyConfigured: Boolean(cfg.verifyToken),
      webhookSecretConfigured: Boolean(cfg.appSecret),
      gatewayNumber: gatewayDigits ? `+${gatewayDigits}` : null,
      apiVersion: cfg.apiVersion,
      webhookCallbackPath: '/api/whatsapp/webhook',
      ownerBound: Boolean(ownerUid),
      ownerSource: source,
      isAuthorizedOwner: isOwner,
      connected: Boolean(configured && this.state.connected),
      businessProfile: this.state.connected ? this.state.businessProfile : undefined,
      unroutedCount,
      storageNotice:
        'Gateway routing & message history are stored on server disk (WA_DATA_DIR/data). Mount a persistent volume on Railway so routing codes and chat history survive redeploys.',
    };
  }

  // --- Multi-User Gateway Registration (No Private Phone Exposure) ---

  public getOrCreateUserRegistration(
    uid: string,
    defaultLabel = 'WAQAS CHAT User',
    env: NodeJS.ProcessEnv = process.env
  ): WhatsAppGatewayRegistration {
    let reg = this.state.registrationsByUid[uid];
    if (!reg) {
      let code = generateDefaultRoutingCode(uid);
      const taken = new Set(
        Object.values(this.state.registrationsByUid).map((r) => r.routingCode.toUpperCase())
      );
      if (taken.has(code)) {
        code = `WC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      }
      reg = {
        uid,
        routingCode: code,
        displayLabel: (defaultLabel || 'WAQAS CHAT User').trim().slice(0, 64),
        updatedAtMs: Date.now(),
      };
      this.state.registrationsByUid[uid] = reg;
      this.saveState();
    }
    const gatewayDigits = this.getEffectiveGatewayNumber(env);
    return {
      uid: reg.uid,
      routingCode: reg.routingCode,
      displayLabel: reg.displayLabel,
      ownWhatsAppPhone: reg.ownWhatsAppPhone,
      gatewayNumber: gatewayDigits ? `+${gatewayDigits}` : undefined,
      inviteLink: buildGatewayInviteUrl(gatewayDigits, reg.routingCode),
      updatedAtMs: reg.updatedAtMs,
    };
  }

  public updateUserRegistration(
    uid: string,
    input: {
      routingCode?: string;
      displayLabel?: string;
      ownWhatsAppPhone?: string;
    },
    env: NodeJS.ProcessEnv = process.env
  ): { ok: boolean; statusCode: number; registration?: WhatsAppGatewayRegistration; error?: string } {
    const existing = this.getOrCreateUserRegistration(uid, input.displayLabel, env);
    let nextCode = existing.routingCode;
    if (typeof input.routingCode === 'string' && input.routingCode.trim()) {
      const check = normalizeRoutingCode(input.routingCode);
      if (!check.valid) {
        return { ok: false, statusCode: 400, error: check.error };
      }
      const conflict = Object.values(this.state.registrationsByUid).find(
        (r) => r.uid !== uid && r.routingCode.toUpperCase() === check.code
      );
      if (conflict) {
        return {
          ok: false,
          statusCode: 409,
          error: 'This routing code is already registered to another WAQAS CHAT user. Choose a different code.',
        };
      }
      nextCode = check.code;
    }

    let nextOwnPhone = existing.ownWhatsAppPhone;
    if (typeof input.ownWhatsAppPhone === 'string') {
      const trimmed = input.ownWhatsAppPhone.trim();
      if (!trimmed) {
        nextOwnPhone = undefined;
      } else {
        const norm = normalizeWhatsAppPhone(trimmed);
        if (!norm.valid) {
          return { ok: false, statusCode: 400, error: norm.error };
        }
        const phoneConflict = Object.values(this.state.registrationsByUid).find(
          (r) => r.uid !== uid && r.ownWhatsAppPhone === norm.e164
        );
        if (phoneConflict) {
          return {
            ok: false,
            statusCode: 409,
            error: 'This WhatsApp number is already linked to another WAQAS CHAT account.',
          };
        }
        nextOwnPhone = norm.e164;
      }
    }

    const nextLabel =
      typeof input.displayLabel === 'string' && input.displayLabel.trim()
        ? input.displayLabel.trim().slice(0, 64)
        : existing.displayLabel;

    this.state.registrationsByUid[uid] = {
      uid,
      routingCode: nextCode,
      displayLabel: nextLabel,
      ownWhatsAppPhone: nextOwnPhone,
      updatedAtMs: Date.now(),
    };
    this.saveState();
    return {
      ok: true,
      statusCode: 200,
      registration: this.getOrCreateUserRegistration(uid, nextLabel, env),
    };
  }

  public linkExternalContact(
    uid: string,
    input: { phone: string; displayName?: string }
  ): {
    ok: boolean;
    statusCode: number;
    contact?: WhatsAppLinkedContact;
    conversation?: WhatsAppConversation;
    error?: string;
  } {
    const phone = normalizeWhatsAppPhone(input.phone);
    if (!phone.valid) {
      return { ok: false, statusCode: 400, error: phone.error };
    }
    const existingContact = this.state.linkedContactsByWaId[phone.digits];
    if (existingContact && existingContact.ownerUid !== uid) {
      return {
        ok: false,
        statusCode: 409,
        error:
          'This WhatsApp number is already actively routed to another WAQAS CHAT user. To avoid misdelivery, ask them to message your START routing code instead.',
      };
    }
    const existingConv = this.state.conversations[phone.digits];
    if (existingConv?.ownerUid && existingConv.ownerUid !== uid) {
      return {
        ok: false,
        statusCode: 409,
        error:
          'An active conversation for this WhatsApp number belongs to another WAQAS CHAT user.',
      };
    }

    const cleanName = (input.displayName || '').trim().slice(0, 80) || existingConv?.displayName || phone.e164;
    const contact: WhatsAppLinkedContact = {
      waId: phone.digits,
      phoneNumber: phone.e164,
      displayName: cleanName,
      ownerUid: uid,
      createdAtMs: existingContact?.createdAtMs || Date.now(),
    };
    this.state.linkedContactsByWaId[phone.digits] = contact;

    if (!existingConv) {
      this.state.conversations[phone.digits] = {
        waId: phone.digits,
        phoneNumber: phone.e164,
        displayName: cleanName,
        ownerUid: uid,
        routingSource: 'contact',
        lastMessagePreview: 'Linked WhatsApp contact — send an approved template to start.',
        lastMessageDirection: 'outgoing',
        lastMessageAtMs: Date.now(),
        lastIncomingAtMs: null,
        unreadCount: 0,
      };
    } else {
      existingConv.displayName = cleanName;
      existingConv.ownerUid = uid;
      if (existingConv.routingSource === 'unrouted') {
        existingConv.routingSource = 'contact';
      }
    }
    this.saveState();
    const conv = this.state.conversations[phone.digits];
    return {
      ok: true,
      statusCode: 200,
      contact,
      conversation: {
        ...conv,
        windowOpen: isInside24hWindow(conv.lastIncomingAtMs),
        source: 'whatsapp',
      },
    };
  }

  public listLinkedContactsForUser(uid: string): WhatsAppLinkedContact[] {
    return Object.values(this.state.linkedContactsByWaId)
      .filter((c) => c.ownerUid === uid)
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  public unlinkExternalContact(uid: string, waIdInput: string): { ok: boolean; error?: string } {
    const waId = (waIdInput || '').replace(/\D/g, '');
    const existing = this.state.linkedContactsByWaId[waId];
    if (!existing || existing.ownerUid !== uid) {
      return { ok: false, error: 'Linked WhatsApp contact not found.' };
    }
    delete this.state.linkedContactsByWaId[waId];
    this.saveState();
    return { ok: true };
  }

  public findOwnerByRoutingCode(code: string): string | null {
    const upper = (code || '').trim().toUpperCase();
    if (!upper) return null;
    const match = Object.values(this.state.registrationsByUid).find(
      (r) => r.routingCode.toUpperCase() === upper
    );
    return match ? match.uid : null;
  }

  public canUserAccessConversation(
    uid: string | undefined,
    waIdInput: string,
    env: NodeJS.ProcessEnv = process.env
  ): boolean {
    if (!uid) return false;
    const waId = waIdInput.replace(/\D/g, '');
    const conv = this.state.conversations[waId];
    if (!conv) {
      const contact = this.state.linkedContactsByWaId[waId];
      if (contact) return safeCompareStrings(uid, contact.ownerUid);
      return this.isAuthorizedOwner(uid, env);
    }
    if (!conv.ownerUid) {
      return this.isAuthorizedOwner(uid, env);
    }
    return safeCompareStrings(uid, conv.ownerUid);
  }

  public canUserAccessMedia(
    uid: string | undefined,
    mediaId: string,
    env: NodeJS.ProcessEnv = process.env
  ): boolean {
    if (!uid) return false;
    const cleanId = (mediaId || '').trim();
    if (!cleanId) return false;
    for (const [waId, msgs] of Object.entries(this.state.messages)) {
      if (msgs.some((m) => m.mediaId === cleanId)) {
        return this.canUserAccessConversation(uid, waId, env);
      }
    }
    return this.isAuthorizedOwner(uid, env);
  }

  public assignUnroutedConversation(
    adminUid: string,
    waIdInput: string,
    targetRoutingCodeOrUid: string,
    env: NodeJS.ProcessEnv = process.env
  ): { ok: boolean; statusCode: number; conversation?: WhatsAppConversation; error?: string } {
    if (!this.isAuthorizedOwner(adminUid, env)) {
      return { ok: false, statusCode: 403, error: 'Only the gateway admin can assign unrouted conversations.' };
    }
    const waId = waIdInput.replace(/\D/g, '');
    const conv = this.state.conversations[waId];
    if (!conv) {
      return { ok: false, statusCode: 404, error: 'Conversation not found.' };
    }
    const rawTarget = (targetRoutingCodeOrUid || '').trim();
    const targetUid =
      this.findOwnerByRoutingCode(rawTarget) ||
      (this.state.registrationsByUid[rawTarget] ? rawTarget : null) ||
      (rawTarget === adminUid ? adminUid : null);
    if (!targetUid) {
      return { ok: false, statusCode: 404, error: 'No WAQAS CHAT user found for that routing code.' };
    }
    conv.ownerUid = targetUid;
    conv.routingSource = 'manual';
    const msgs = this.state.messages[waId] || [];
    for (const m of msgs) {
      m.ownerUid = targetUid;
    }
    this.saveState();
    return {
      ok: true,
      statusCode: 200,
      conversation: {
        ...conv,
        windowOpen: isInside24hWindow(conv.lastIncomingAtMs),
        source: 'whatsapp',
      },
    };
  }

  /**
   * Binds the authenticated owner account as gateway admin (when WHATSAPP_OWNER_UID is unset)
   * and verifies real connectivity against Meta Graph API before marking connected.
   */
  public async connectAndVerify(
    uid: string,
    env: NodeJS.ProcessEnv = process.env
  ): Promise<{ ok: boolean; status?: WhatsAppConfigStatus; error?: string; code?: string }> {
    const cfg = readWhatsAppEnv(env);
    if (!cfg.accessToken || !cfg.phoneNumberId) {
      return {
        ok: false,
        code: 'missing_credentials',
        error:
          'Meta WhatsApp Business Cloud API credentials are not configured on the server yet. Add WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID first.',
      };
    }

    const { ownerUid, source } = this.getEffectiveOwner(cfg);
    if (ownerUid && !safeCompareStrings(uid, ownerUid)) {
      return {
        ok: false,
        code: 'forbidden_owner',
        error:
          source === 'env'
            ? 'This WhatsApp Business Cloud API gateway is locked to a different WHATSAPP_OWNER_UID.'
            : 'This WhatsApp Business Cloud API gateway is already connected by another admin account.',
      };
    }

    try {
      const url = `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(cfg.phoneNumberId)}?fields=verified_name,display_phone_number,quality_rating`;
      const resp = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${cfg.accessToken}`,
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '');
        return {
          ok: false,
          code: 'meta_auth_failed',
          error: `Meta Graph API verification failed (HTTP ${resp.status}). Check WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID.${errBody.includes('OAuthException') ? ' Token may be expired or invalid.' : ''}`,
        };
      }
      const data = (await resp.json()) as {
        verified_name?: string;
        display_phone_number?: string;
        quality_rating?: string;
      };
      if (!cfg.envOwnerUid && !this.state.claimedOwnerUid) {
        this.state.claimedOwnerUid = uid;
      }
      this.state.connected = true;
      this.state.businessProfile = {
        verifiedName: data.verified_name,
        displayPhoneNumber: data.display_phone_number,
        qualityRating: data.quality_rating,
      };
      this.saveState();
      return { ok: true, status: this.getConfigStatus(uid, env) };
    } catch {
      return {
        ok: false,
        code: 'network_error',
        error: 'Unable to reach Meta Graph API right now. Please check server internet access and retry.',
      };
    }
  }

  public disconnect(uid: string, env: NodeJS.ProcessEnv = process.env): { ok: boolean; error?: string } {
    if (!this.isAuthorizedOwner(uid, env)) {
      return { ok: false, error: 'Only the authorized WhatsApp gateway admin can disconnect.' };
    }
    this.state.connected = false;
    this.state.businessProfile = undefined;
    if (!readWhatsAppEnv(env).envOwnerUid) {
      this.state.claimedOwnerUid = null;
    }
    this.saveState();
    return { ok: true };
  }

  public verifyWebhookChallenge(
    mode: string | undefined,
    token: string | undefined,
    challenge: string | undefined,
    env: NodeJS.ProcessEnv = process.env
  ): { status: number; body: string } {
    const cfg = readWhatsAppEnv(env);
    if (!cfg.verifyToken) {
      return { status: 503, body: 'WHATSAPP_VERIFY_TOKEN is not configured' };
    }
    if (mode !== 'subscribe' || !token || !challenge) {
      return { status: 403, body: 'Forbidden' };
    }
    if (!safeCompareStrings(token, cfg.verifyToken)) {
      return { status: 403, body: 'Forbidden' };
    }
    return { status: 200, body: challenge };
  }

  public verifyWebhookSignature(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
    env: NodeJS.ProcessEnv = process.env
  ): { ok: boolean; status: number; error?: string } {
    const cfg = readWhatsAppEnv(env);
    if (!cfg.appSecret) {
      return { ok: false, status: 503, error: 'WHATSAPP_APP_SECRET is not configured.' };
    }
    if (!rawBody || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
      return { ok: false, status: 403, error: 'Missing webhook signature.' };
    }
    const providedHex = signatureHeader.slice('sha256='.length).trim().toLowerCase();
    const expectedHex = crypto.createHmac('sha256', cfg.appSecret).update(rawBody).digest('hex').toLowerCase();
    if (!safeCompareStrings(providedHex, expectedHex)) {
      return { ok: false, status: 403, error: 'Invalid webhook signature.' };
    }
    return { ok: true, status: 200 };
  }

  private markEventProcessed(key: string): boolean {
    if (this.state.processedEventKeys.includes(key)) return false;
    this.state.processedEventKeys.push(key);
    if (this.state.processedEventKeys.length > MAX_PROCESSED_EVENTS) {
      this.state.processedEventKeys = this.state.processedEventKeys.slice(-MAX_PROCESSED_EVENTS);
    }
    return true;
  }

  private resolveIncomingRoute(
    waId: string,
    rawText: string,
    env: NodeJS.ProcessEnv
  ): { ownerUid: string | null; routingSource: StoredConversation['routingSource']; cleanedText: string } {
    // 1. Explicit routing code command: `START WC-XXXXXX ...`, `TO WC-XXXXXX ...`, or `#WC-XXXXXX ...`
    const parsed = parseRoutingCommandFromText(rawText);
    if (parsed.routingCode) {
      const matchedUid = this.findOwnerByRoutingCode(parsed.routingCode);
      if (matchedUid) {
        return {
          ownerUid: matchedUid,
          routingSource: 'code',
          cleanedText: parsed.remainingText || rawText,
        };
      }
    }

    // 2. Existing active conversation owner stays locked to prevent cross-user misdelivery
    const existingConv = this.state.conversations[waId];
    if (existingConv?.ownerUid) {
      return {
        ownerUid: existingConv.ownerUid,
        routingSource: existingConv.routingSource,
        cleanedText: rawText,
      };
    }

    // 3. Unique external contact explicitly registered by a WAQAS CHAT user
    const linked = this.state.linkedContactsByWaId[waId];
    if (linked?.ownerUid) {
      return {
        ownerUid: linked.ownerUid,
        routingSource: 'contact',
        cleanedText: rawText,
      };
    }

    // 4. Optional fallback to configured gateway admin (never broadcasts to unrelated users!)
    const cfg = readWhatsAppEnv(env);
    const { ownerUid: adminOwner } = this.getEffectiveOwner(cfg);
    if (adminOwner) {
      return {
        ownerUid: adminOwner,
        routingSource: 'admin',
        cleanedText: rawText,
      };
    }

    // 5. Unrouted queue — strictly kept isolated until routed by code or admin
    return { ownerUid: null, routingSource: 'unrouted', cleanedText: rawText };
  }

  private upsertConversation(params: {
    waId: string;
    ownerUid: string | null;
    routingSource: StoredConversation['routingSource'];
    displayName?: string;
    preview: string;
    direction: 'incoming' | 'outgoing';
    timestampMs: number;
    incrementUnread: boolean;
  }): void {
    const existing = this.state.conversations[params.waId];
    const isNewer = !existing || params.timestampMs >= existing.lastMessageAtMs;
    const displayName =
      params.displayName?.trim() ||
      this.state.linkedContactsByWaId[params.waId]?.displayName ||
      existing?.displayName ||
      `+${params.waId}`;
    this.state.conversations[params.waId] = {
      waId: params.waId,
      phoneNumber: `+${params.waId}`,
      displayName,
      ownerUid: params.ownerUid !== undefined ? params.ownerUid : existing?.ownerUid ?? null,
      routingSource: params.routingSource || existing?.routingSource || 'unrouted',
      lastMessagePreview: isNewer ? params.preview.slice(0, 140) : existing.lastMessagePreview,
      lastMessageDirection: isNewer ? params.direction : existing.lastMessageDirection,
      lastMessageAtMs: isNewer ? params.timestampMs : existing.lastMessageAtMs,
      lastIncomingAtMs:
        params.direction === 'incoming'
          ? Math.max(existing?.lastIncomingAtMs || 0, params.timestampMs)
          : existing?.lastIncomingAtMs ?? null,
      unreadCount: (existing?.unreadCount || 0) + (params.incrementUnread ? 1 : 0),
    };
  }

  private appendMessage(msg: WhatsAppMessage): boolean {
    const list = this.state.messages[msg.waId] || [];
    if (list.some((m) => m.id === msg.id)) {
      return false;
    }
    list.push(msg);
    list.sort((a, b) => a.timestampMs - b.timestampMs);
    this.state.messages[msg.waId] = list.slice(-MAX_MESSAGES_PER_CONV);
    return true;
  }

  private updateMessageStatus(
    messageId: string,
    nextStatus: WhatsAppDeliveryStatus,
    errorMessage?: string
  ): { updated: boolean; ownerUid: string | null; waId: string } {
    for (const waId of Object.keys(this.state.messages)) {
      const list = this.state.messages[waId];
      const target = list.find((m) => m.id === messageId);
      if (target) {
        const ownerUid = target.ownerUid ?? this.state.conversations[waId]?.ownerUid ?? null;
        if (nextStatus === 'failed') {
          if (STATUS_RANK[target.status] >= STATUS_RANK.delivered) {
            return { updated: false, ownerUid, waId };
          }
          target.status = 'failed';
          if (errorMessage) target.errorMessage = errorMessage.slice(0, 240);
          return { updated: true, ownerUid, waId };
        }
        if (STATUS_RANK[nextStatus] > STATUS_RANK[target.status]) {
          target.status = nextStatus;
          if (errorMessage) target.errorMessage = undefined;
          return { updated: true, ownerUid, waId };
        }
        return { updated: false, ownerUid, waId };
      }
    }
    return { updated: false, ownerUid: null, waId: '' };
  }

  public processWebhookPayload(
    payload: unknown,
    env: NodeJS.ProcessEnv = process.env
  ): {
    processedMessages: number;
    processedStatuses: number;
    ignoredDuplicates: number;
    incomingEvents: WebhookIncomingEvent[];
    statusEvents: WebhookStatusEvent[];
  } {
    let processedMessages = 0;
    let processedStatuses = 0;
    let ignoredDuplicates = 0;
    const incomingEvents: WebhookIncomingEvent[] = [];
    const statusEvents: WebhookStatusEvent[] = [];

    if (!payload || typeof payload !== 'object') {
      return { processedMessages, processedStatuses, ignoredDuplicates, incomingEvents, statusEvents };
    }

    const entries = (payload as { entry?: unknown[] }).entry;
    if (!Array.isArray(entries)) {
      return { processedMessages, processedStatuses, ignoredDuplicates, incomingEvents, statusEvents };
    }

    let dirty = false;

    for (const entry of entries) {
      const changes = (entry as { changes?: unknown[] })?.changes;
      if (!Array.isArray(changes)) continue;

      for (const change of changes) {
        const value = (change as { value?: Record<string, unknown> })?.value;
        if (!value || typeof value !== 'object') continue;

        const contactsMap = new Map<string, string>();
        if (Array.isArray(value.contacts)) {
          for (const c of value.contacts) {
            const waId =
              typeof (c as { wa_id?: unknown }).wa_id === 'string'
                ? (c as { wa_id: string }).wa_id.replace(/\D/g, '')
                : '';
            const name = (c as { profile?: { name?: unknown } }).profile?.name;
            if (waId && typeof name === 'string' && name.trim()) {
              contactsMap.set(waId, name.trim().slice(0, 80));
            }
          }
        }

        if (Array.isArray(value.messages)) {
          for (const rawMsg of value.messages) {
            const m = rawMsg as Record<string, unknown>;
            const id = typeof m.id === 'string' ? m.id : '';
            const fromRaw = typeof m.from === 'string' ? m.from.replace(/\D/g, '') : '';
            if (!id || !fromRaw) continue;

            const dedupeKey = `msg:${id}`;
            if (!this.markEventProcessed(dedupeKey)) {
              ignoredDuplicates += 1;
              continue;
            }

            const tsSec = Number(m.timestamp);
            const timestampMs = Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : Date.now();
            const rawType = typeof m.type === 'string' ? m.type : 'unknown';

            let type: WhatsAppMessageType = 'unknown';
            let rawText = '';
            let mediaId: string | undefined;
            let mediaMime: string | undefined;
            let mediaName: string | undefined;
            let mediaCaption: string | undefined;

            if (rawType === 'text') {
              type = 'text';
              rawText =
                typeof (m.text as { body?: unknown })?.body === 'string'
                  ? (m.text as { body: string }).body
                  : '';
            } else if (
              rawType === 'image' ||
              rawType === 'video' ||
              rawType === 'audio' ||
              rawType === 'document'
            ) {
              type = rawType;
              const obj = m[rawType] as Record<string, unknown> | undefined;
              mediaId = typeof obj?.id === 'string' ? obj.id : undefined;
              mediaMime = typeof obj?.mime_type === 'string' ? obj.mime_type : undefined;
              mediaName = typeof obj?.filename === 'string' ? obj.filename : undefined;
              mediaCaption = typeof obj?.caption === 'string' ? obj.caption : undefined;
              rawText =
                mediaCaption ||
                (rawType === 'image'
                  ? 'Photo'
                  : rawType === 'video'
                    ? 'Video'
                    : rawType === 'audio'
                      ? 'Audio message'
                      : mediaName || 'Document');
            } else if (rawType === 'interactive') {
              type = 'interactive';
              const inter = m.interactive as Record<string, unknown> | undefined;
              const replyObj = (inter?.button_reply || inter?.list_reply) as { title?: unknown } | undefined;
              rawText = typeof replyObj?.title === 'string' ? replyObj.title : 'Interactive reply';
            } else if (rawType === 'button') {
              type = 'interactive';
              rawText =
                typeof (m.button as { text?: unknown })?.text === 'string'
                  ? (m.button as { text: string }).text
                  : 'Button reply';
            } else {
              type = 'unknown';
              rawText = `Unsupported WhatsApp message type (${rawType})`;
            }

            const route = this.resolveIncomingRoute(fromRaw, type === 'text' ? rawText : mediaCaption || '', env);
            const finalText = type === 'text' ? route.cleanedText : rawText;

            const added = this.appendMessage({
              id,
              waId: fromRaw,
              ownerUid: route.ownerUid,
              direction: 'incoming',
              type,
              text: finalText,
              mediaId,
              mediaMime,
              mediaName,
              mediaCaption,
              timestampMs,
              status: 'delivered',
            });

            if (added) {
              const displayName =
                contactsMap.get(fromRaw) ||
                this.state.linkedContactsByWaId[fromRaw]?.displayName ||
                this.state.conversations[fromRaw]?.displayName ||
                `+${fromRaw}`;
              this.upsertConversation({
                waId: fromRaw,
                ownerUid: route.ownerUid,
                routingSource: route.routingSource,
                displayName: contactsMap.get(fromRaw),
                preview: finalText,
                direction: 'incoming',
                timestampMs,
                incrementUnread: true,
              });
              processedMessages += 1;
              dirty = true;
              incomingEvents.push({
                ownerUid: route.ownerUid,
                waId: fromRaw,
                displayName,
                preview: finalText,
                messageId: id,
                timestampMs,
                routingSource: route.routingSource,
              });
            } else {
              ignoredDuplicates += 1;
            }
          }
        }

        if (Array.isArray(value.statuses)) {
          for (const rawSt of value.statuses) {
            const s = rawSt as Record<string, unknown>;
            const msgId = typeof s.id === 'string' ? s.id : '';
            const statusStr = typeof s.status === 'string' ? s.status : '';
            const tsStr = String(s.timestamp || '');
            if (!msgId || !['sent', 'delivered', 'read', 'failed'].includes(statusStr)) continue;

            const dedupeKey = `st:${msgId}:${statusStr}:${tsStr}`;
            if (!this.markEventProcessed(dedupeKey)) {
              ignoredDuplicates += 1;
              continue;
            }

            let errorMessage: string | undefined;
            if (statusStr === 'failed' && Array.isArray(s.errors) && s.errors[0]) {
              const firstErr = s.errors[0] as { title?: unknown; message?: unknown; code?: unknown };
              errorMessage = [
                firstErr.code ? `#${firstErr.code}` : '',
                firstErr.title || firstErr.message || 'Delivery failed',
              ]
                .filter(Boolean)
                .join(' ');
            }

            const result = this.updateMessageStatus(
              msgId,
              statusStr as WhatsAppDeliveryStatus,
              errorMessage
            );
            if (result.updated) {
              processedStatuses += 1;
              dirty = true;
              statusEvents.push({
                ownerUid: result.ownerUid,
                waId: result.waId,
                messageId: msgId,
                status: statusStr as WhatsAppDeliveryStatus,
                errorMessage,
              });
            }
          }
        }
      }
    }

    if (dirty) {
      this.saveState();
    }

    return { processedMessages, processedStatuses, ignoredDuplicates, incomingEvents, statusEvents };
  }

  public listConversationsForUser(
    uid: string,
    options?: { includeUnroutedForAdmin?: boolean; env?: NodeJS.ProcessEnv }
  ): WhatsAppConversation[] {
    const nowMs = Date.now();
    const isAdmin = this.isAuthorizedOwner(uid, options?.env);
    return Object.values(this.state.conversations)
      .filter((c) => {
        if (c.ownerUid && safeCompareStrings(c.ownerUid, uid)) return true;
        if (!c.ownerUid && isAdmin && options?.includeUnroutedForAdmin) return true;
        return false;
      })
      .map((c) => ({
        ...c,
        windowOpen: isInside24hWindow(c.lastIncomingAtMs, nowMs),
        source: 'whatsapp' as const,
      }))
      .sort((a, b) => b.lastMessageAtMs - a.lastMessageAtMs);
  }

  public listUnroutedConversationsForAdmin(
    uid: string,
    env: NodeJS.ProcessEnv = process.env
  ): WhatsAppConversation[] {
    if (!this.isAuthorizedOwner(uid, env)) return [];
    const nowMs = Date.now();
    return Object.values(this.state.conversations)
      .filter((c) => !c.ownerUid)
      .map((c) => ({
        ...c,
        windowOpen: isInside24hWindow(c.lastIncomingAtMs, nowMs),
        source: 'whatsapp' as const,
      }))
      .sort((a, b) => b.lastMessageAtMs - a.lastMessageAtMs);
  }

  public getMessagesForUser(
    uid: string,
    waIdInput: string,
    env: NodeJS.ProcessEnv = process.env
  ): { ok: boolean; statusCode: number; messages: WhatsAppMessage[]; error?: string } {
    if (!this.canUserAccessConversation(uid, waIdInput, env)) {
      return {
        ok: false,
        statusCode: 403,
        messages: [],
        error: 'You do not have permission to view this WhatsApp conversation.',
      };
    }
    const clean = waIdInput.replace(/\D/g, '');
    return { ok: true, statusCode: 200, messages: [...(this.state.messages[clean] || [])] };
  }

  public markConversationReadForUser(
    uid: string,
    waIdInput: string,
    env: NodeJS.ProcessEnv = process.env
  ): { ok: boolean; error?: string } {
    if (!this.canUserAccessConversation(uid, waIdInput, env)) {
      return { ok: false, error: 'Forbidden' };
    }
    const clean = waIdInput.replace(/\D/g, '');
    const conv = this.state.conversations[clean];
    if (conv && conv.unreadCount > 0) {
      conv.unreadCount = 0;
      this.saveState();
    }
    return { ok: true };
  }

  public async sendTextMessage(
    params: { senderUid: string; to: string; text: string; displayName?: string },
    env: NodeJS.ProcessEnv = process.env
  ): Promise<{ ok: boolean; statusCode: number; message?: WhatsAppMessage; error?: string; code?: string }> {
    const cfg = readWhatsAppEnv(env);
    if (!cfg.accessToken || !cfg.phoneNumberId) {
      return {
        ok: false,
        statusCode: 503,
        code: 'missing_credentials',
        error: 'Meta WhatsApp Business Cloud API credentials are not configured.',
      };
    }

    const phone = normalizeWhatsAppPhone(params.to);
    if (!phone.valid) {
      return { ok: false, statusCode: 400, code: 'invalid_phone', error: phone.error };
    }

    if (!this.canUserAccessConversation(params.senderUid, phone.digits, env)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_owner',
        error: 'This WhatsApp conversation belongs to another WAQAS CHAT user.',
      };
    }

    const text = (params.text || '').trim();
    if (!text || text.length > 4096) {
      return {
        ok: false,
        statusCode: 400,
        code: 'invalid_text',
        error: 'Message text must be between 1 and 4096 characters.',
      };
    }

    const conv = this.state.conversations[phone.digits];
    if (!isInside24hWindow(conv?.lastIncomingAtMs)) {
      return {
        ok: false,
        statusCode: 409,
        code: 'window_closed',
        error:
          'Meta requires an approved Message Template when starting a chat or after 24 hours since the customer last replied.',
      };
    }

    try {
      const url = `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(cfg.phoneNumberId)}/messages`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: phone.digits,
          type: 'text',
          text: { preview_url: false, body: text },
        }),
        signal: AbortSignal.timeout(15000),
      });

      const body = (await resp.json().catch(() => ({}))) as {
        messages?: Array<{ id?: string }>;
        error?: { message?: string; code?: number };
      };

      if (!resp.ok) {
        const errMsg = (
          body.error?.message || `Meta Graph API rejected the message (HTTP ${resp.status}).`
        ).slice(0, 240);
        const failedMsg: WhatsAppMessage = {
          id: `failed-${crypto.randomUUID()}`,
          waId: phone.digits,
          ownerUid: params.senderUid,
          direction: 'outgoing',
          type: 'text',
          text,
          timestampMs: Date.now(),
          status: 'failed',
          errorMessage: errMsg,
        };
        this.appendMessage(failedMsg);
        this.upsertConversation({
          waId: phone.digits,
          ownerUid: conv?.ownerUid || params.senderUid,
          routingSource: conv?.routingSource || 'contact',
          displayName: params.displayName,
          preview: text,
          direction: 'outgoing',
          timestampMs: failedMsg.timestampMs,
          incrementUnread: false,
        });
        this.saveState();
        return {
          ok: false,
          statusCode: resp.status === 401 ? 502 : 400,
          code: 'meta_send_failed',
          message: failedMsg,
          error: errMsg,
        };
      }

      const msgId = body.messages?.[0]?.id || `local-${crypto.randomUUID()}`;
      const msg: WhatsAppMessage = {
        id: msgId,
        waId: phone.digits,
        ownerUid: params.senderUid,
        direction: 'outgoing',
        type: 'text',
        text,
        timestampMs: Date.now(),
        status: 'sent',
      };
      this.appendMessage(msg);
      this.upsertConversation({
        waId: phone.digits,
        ownerUid: conv?.ownerUid || params.senderUid,
        routingSource: conv?.routingSource || 'contact',
        displayName: params.displayName,
        preview: text,
        direction: 'outgoing',
        timestampMs: msg.timestampMs,
        incrementUnread: false,
      });
      this.saveState();
      return { ok: true, statusCode: 200, message: msg };
    } catch {
      const errMsg = 'Unable to reach Meta WhatsApp Cloud API right now.';
      const failedMsg: WhatsAppMessage = {
        id: `failed-${crypto.randomUUID()}`,
        waId: phone.digits,
        ownerUid: params.senderUid,
        direction: 'outgoing',
        type: 'text',
        text,
        timestampMs: Date.now(),
        status: 'failed',
        errorMessage: errMsg,
      };
      this.appendMessage(failedMsg);
      this.saveState();
      return {
        ok: false,
        statusCode: 502,
        code: 'network_error',
        message: failedMsg,
        error: errMsg,
      };
    }
  }

  public async sendTemplateMessage(
    params: {
      senderUid: string;
      to: string;
      templateName: string;
      languageCode: string;
      bodyParams?: string[];
      displayName?: string;
    },
    env: NodeJS.ProcessEnv = process.env
  ): Promise<{ ok: boolean; statusCode: number; message?: WhatsAppMessage; error?: string; code?: string }> {
    const cfg = readWhatsAppEnv(env);
    if (!cfg.accessToken || !cfg.phoneNumberId) {
      return {
        ok: false,
        statusCode: 503,
        code: 'missing_credentials',
        error: 'Meta WhatsApp Business Cloud API credentials are not configured.',
      };
    }

    const phone = normalizeWhatsAppPhone(params.to);
    if (!phone.valid) {
      return { ok: false, statusCode: 400, code: 'invalid_phone', error: phone.error };
    }

    const existingConv = this.state.conversations[phone.digits];
    const linkedContact = this.state.linkedContactsByWaId[phone.digits];
    if (
      (existingConv?.ownerUid && existingConv.ownerUid !== params.senderUid) ||
      (linkedContact?.ownerUid && linkedContact.ownerUid !== params.senderUid)
    ) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_owner',
        error: 'This WhatsApp number is already linked to another WAQAS CHAT user.',
      };
    }

    const tpl = validateWhatsAppTemplateInput(params.templateName, params.languageCode);
    if (!tpl.valid) {
      return { ok: false, statusCode: 400, code: 'invalid_template', error: tpl.error };
    }

    const cleanParams = Array.isArray(params.bodyParams)
      ? params.bodyParams.map((p) => String(p || '').trim()).filter(Boolean).slice(0, 10)
      : [];

    const templatePayload: Record<string, unknown> = {
      name: tpl.name,
      language: { code: tpl.language },
    };
    if (cleanParams.length > 0) {
      templatePayload.components = [
        {
          type: 'body',
          parameters: cleanParams.map((text) => ({ type: 'text', text })),
        },
      ];
    }

    try {
      const url = `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(cfg.phoneNumberId)}/messages`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: phone.digits,
          type: 'template',
          template: templatePayload,
        }),
        signal: AbortSignal.timeout(15000),
      });

      const body = (await resp.json().catch(() => ({}))) as {
        messages?: Array<{ id?: string }>;
        error?: { message?: string };
      };

      if (!resp.ok) {
        const errMsg = (
          body.error?.message || `Meta rejected the template message (HTTP ${resp.status}).`
        ).slice(0, 240);
        const preview = `Template: ${tpl.name}${cleanParams.length ? ` (${cleanParams.join(', ')})` : ''}`;
        const failedMsg: WhatsAppMessage = {
          id: `failed-${crypto.randomUUID()}`,
          waId: phone.digits,
          ownerUid: params.senderUid,
          direction: 'outgoing',
          type: 'template',
          text: preview,
          templateName: tpl.name,
          templateLanguage: tpl.language,
          timestampMs: Date.now(),
          status: 'failed',
          errorMessage: errMsg,
        };
        this.appendMessage(failedMsg);
        this.upsertConversation({
          waId: phone.digits,
          ownerUid: params.senderUid,
          routingSource: existingConv?.routingSource || 'contact',
          displayName: params.displayName,
          preview,
          direction: 'outgoing',
          timestampMs: failedMsg.timestampMs,
          incrementUnread: false,
        });
        this.saveState();
        return {
          ok: false,
          statusCode: resp.status === 401 ? 502 : 400,
          code: 'meta_template_failed',
          message: failedMsg,
          error: errMsg,
        };
      }

      const msgId = body.messages?.[0]?.id || `tpl-${crypto.randomUUID()}`;
      const preview = `Template: ${tpl.name}${cleanParams.length ? ` (${cleanParams.join(', ')})` : ''}`;
      const msg: WhatsAppMessage = {
        id: msgId,
        waId: phone.digits,
        ownerUid: params.senderUid,
        direction: 'outgoing',
        type: 'template',
        text: preview,
        templateName: tpl.name,
        templateLanguage: tpl.language,
        timestampMs: Date.now(),
        status: 'sent',
      };
      this.appendMessage(msg);
      this.upsertConversation({
        waId: phone.digits,
        ownerUid: params.senderUid,
        routingSource: existingConv?.routingSource || 'contact',
        displayName: params.displayName,
        preview,
        direction: 'outgoing',
        timestampMs: msg.timestampMs,
        incrementUnread: false,
      });
      this.saveState();
      return { ok: true, statusCode: 200, message: msg };
    } catch {
      const errMsg = 'Unable to reach Meta WhatsApp Cloud API right now.';
      const preview = `Template: ${tpl.name}${cleanParams.length ? ` (${cleanParams.join(', ')})` : ''}`;
      const failedMsg: WhatsAppMessage = {
        id: `failed-${crypto.randomUUID()}`,
        waId: phone.digits,
        ownerUid: params.senderUid,
        direction: 'outgoing',
        type: 'template',
        text: preview,
        templateName: tpl.name,
        templateLanguage: tpl.language,
        timestampMs: Date.now(),
        status: 'failed',
        errorMessage: errMsg,
      };
      this.appendMessage(failedMsg);
      this.saveState();
      return {
        ok: false,
        statusCode: 502,
        code: 'network_error',
        message: failedMsg,
        error: errMsg,
      };
    }
  }

  public async sendMediaMessage(
    params: {
      senderUid: string;
      to: string;
      filePath: string;
      mimeType: string;
      originalName: string;
      caption?: string;
      displayName?: string;
    },
    env: NodeJS.ProcessEnv = process.env
  ): Promise<{ ok: boolean; statusCode: number; message?: WhatsAppMessage; error?: string; code?: string }> {
    const cfg = readWhatsAppEnv(env);
    if (!cfg.accessToken || !cfg.phoneNumberId) {
      return {
        ok: false,
        statusCode: 503,
        code: 'missing_credentials',
        error: 'Meta WhatsApp Business Cloud API credentials are not configured.',
      };
    }

    const phone = normalizeWhatsAppPhone(params.to);
    if (!phone.valid) {
      return { ok: false, statusCode: 400, code: 'invalid_phone', error: phone.error };
    }

    if (!this.canUserAccessConversation(params.senderUid, phone.digits, env)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'forbidden_owner',
        error: 'This WhatsApp conversation belongs to another WAQAS CHAT user.',
      };
    }

    const conv = this.state.conversations[phone.digits];
    if (!isInside24hWindow(conv?.lastIncomingAtMs)) {
      return {
        ok: false,
        statusCode: 409,
        code: 'window_closed',
        error:
          'Meta requires an approved Message Template after 24 hours without an incoming customer reply.',
      };
    }

    const rawMime = (params.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const mimeAliases: Record<string, string> = {
      'image/jpg': 'image/jpeg',
      'audio/x-m4a': 'audio/mp4',
      'audio/m4a': 'audio/mp4',
      'audio/mp3': 'audio/mpeg',
    };
    const mime = mimeAliases[rawMime] || rawMime;
    const waType: 'image' | 'video' | 'audio' | 'document' = mime.startsWith('image/')
      ? 'image'
      : mime.startsWith('video/')
        ? 'video'
        : mime.startsWith('audio/')
          ? 'audio'
          : 'document';

    try {
      const fileBuf = fs.readFileSync(params.filePath);
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', mime);
      form.append('file', new Blob([fileBuf], { type: mime }), params.originalName || 'file');

      const uploadUrl = `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(cfg.phoneNumberId)}/media`;
      const uploadResp = await fetch(uploadUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.accessToken}` },
        body: form,
        signal: AbortSignal.timeout(45000),
      });
      const uploadBody = (await uploadResp.json().catch(() => ({}))) as {
        id?: string;
        error?: { message?: string };
      };
      if (!uploadResp.ok || !uploadBody.id) {
        return {
          ok: false,
          statusCode: 400,
          code: 'meta_media_upload_failed',
          error: uploadBody.error?.message || `Failed to upload media to Meta (HTTP ${uploadResp.status}).`,
        };
      }

      const mediaPayload: Record<string, unknown> = { id: uploadBody.id };
      const caption = (params.caption || '').trim().slice(0, 1024);
      if (caption && (waType === 'image' || waType === 'video' || waType === 'document')) {
        mediaPayload.caption = caption;
      }
      if (waType === 'document' && params.originalName) {
        mediaPayload.filename = params.originalName;
      }

      const sendUrl = `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(cfg.phoneNumberId)}/messages`;
      const sendResp = await fetch(sendUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: phone.digits,
          type: waType,
          [waType]: mediaPayload,
        }),
        signal: AbortSignal.timeout(20000),
      });
      const sendBody = (await sendResp.json().catch(() => ({}))) as {
        messages?: Array<{ id?: string }>;
        error?: { message?: string };
      };
      if (!sendResp.ok) {
        const errMsg = (
          sendBody.error?.message || `Failed to send WhatsApp media (HTTP ${sendResp.status}).`
        ).slice(0, 240);
        const label = (params.caption || '').trim().slice(0, 1024) || params.originalName || waType;
        const failedMsg: WhatsAppMessage = {
          id: `failed-${crypto.randomUUID()}`,
          waId: phone.digits,
          ownerUid: params.senderUid,
          direction: 'outgoing',
          type: waType,
          text: label,
          mediaId: uploadBody.id,
          mediaMime: mime,
          mediaName: params.originalName,
          mediaCaption: caption || undefined,
          timestampMs: Date.now(),
          status: 'failed',
          errorMessage: errMsg,
        };
        this.appendMessage(failedMsg);
        this.saveState();
        return {
          ok: false,
          statusCode: 400,
          code: 'meta_send_failed',
          message: failedMsg,
          error: errMsg,
        };
      }

      const msgId = sendBody.messages?.[0]?.id || `media-${crypto.randomUUID()}`;
      const label = caption || params.originalName || waType;
      const msg: WhatsAppMessage = {
        id: msgId,
        waId: phone.digits,
        ownerUid: params.senderUid,
        direction: 'outgoing',
        type: waType,
        text: label,
        mediaId: uploadBody.id,
        mediaMime: mime,
        mediaName: params.originalName,
        mediaCaption: caption || undefined,
        timestampMs: Date.now(),
        status: 'sent',
      };
      this.appendMessage(msg);
      this.upsertConversation({
        waId: phone.digits,
        ownerUid: conv?.ownerUid || params.senderUid,
        routingSource: conv?.routingSource || 'contact',
        displayName: params.displayName,
        preview: label,
        direction: 'outgoing',
        timestampMs: msg.timestampMs,
        incrementUnread: false,
      });
      this.saveState();
      return { ok: true, statusCode: 200, message: msg };
    } catch {
      return {
        ok: false,
        statusCode: 502,
        code: 'network_error',
        error: 'Unable to upload or send media via Meta WhatsApp Cloud API.',
      };
    }
  }

  public async fetchTemplates(env: NodeJS.ProcessEnv = process.env): Promise<{
    ok: boolean;
    templates: WhatsAppTemplateSummary[];
    error?: string;
  }> {
    const cfg = readWhatsAppEnv(env);
    if (!cfg.accessToken || !cfg.businessAccountId) {
      return {
        ok: false,
        templates: [],
        error: 'Set WHATSAPP_ACCESS_TOKEN and WHATSAPP_BUSINESS_ACCOUNT_ID to load approved templates.',
      };
    }
    try {
      const url = `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(cfg.businessAccountId)}/message_templates?status=APPROVED&limit=50&fields=name,language,category,status,components`;
      const resp = await fetch(url, {
        headers: { Authorization: `Bearer ${cfg.accessToken}` },
        signal: AbortSignal.timeout(12000),
      });
      if (!resp.ok) {
        return { ok: false, templates: [], error: `Meta returned HTTP ${resp.status} while loading templates.` };
      }
      const data = (await resp.json()) as {
        data?: Array<{
          name?: string;
          language?: string;
          category?: string;
          status?: string;
          components?: Array<{ type?: string; text?: string }>;
        }>;
      };
      const templates: WhatsAppTemplateSummary[] = (data.data || [])
        .filter((item) => item.name && item.language)
        .map((item) => {
          const bodyComp = item.components?.find((c) => c.type === 'BODY');
          return {
            name: String(item.name),
            language: String(item.language),
            category: String(item.category || 'UTILITY'),
            status: String(item.status || 'APPROVED'),
            bodyText: bodyComp?.text,
          };
        });
      return { ok: true, templates };
    } catch {
      return { ok: false, templates: [], error: 'Network error while fetching Meta message templates.' };
    }
  }

  public async fetchMediaBytes(
    mediaId: string,
    env: NodeJS.ProcessEnv = process.env
  ): Promise<{ ok: boolean; statusCode: number; buffer?: Buffer; mimeType?: string; error?: string }> {
    const cfg = readWhatsAppEnv(env);
    if (!cfg.accessToken) {
      return { ok: false, statusCode: 503, error: 'WHATSAPP_ACCESS_TOKEN is not configured.' };
    }
    const cleanId = (mediaId || '').trim();
    if (!/^[a-zA-Z0-9_-]{3,128}$/.test(cleanId)) {
      return { ok: false, statusCode: 400, error: 'Invalid media ID.' };
    }
    try {
      const metaUrl = `https://graph.facebook.com/${cfg.apiVersion}/${encodeURIComponent(cleanId)}`;
      const metaResp = await fetch(metaUrl, {
        headers: { Authorization: `Bearer ${cfg.accessToken}` },
        signal: AbortSignal.timeout(12000),
      });
      if (!metaResp.ok) {
        return { ok: false, statusCode: 404, error: 'Media item not found on Meta servers.' };
      }
      const metaJson = (await metaResp.json()) as { url?: string; mime_type?: string };
      if (!metaJson.url || !isAllowedMetaMediaHost(metaJson.url)) {
        return { ok: false, statusCode: 502, error: 'Untrusted media download host from Meta response.' };
      }
      const binResp = await fetch(metaJson.url, {
        headers: { Authorization: `Bearer ${cfg.accessToken}` },
        signal: AbortSignal.timeout(25000),
      });
      if (!binResp.ok) {
        return { ok: false, statusCode: 502, error: 'Failed to download media bytes from Meta.' };
      }
      const arr = await binResp.arrayBuffer();
      return {
        ok: true,
        statusCode: 200,
        buffer: Buffer.from(arr),
        mimeType: metaJson.mime_type || binResp.headers.get('content-type') || 'application/octet-stream',
      };
    } catch {
      return { ok: false, statusCode: 502, error: 'Network error while downloading WhatsApp media.' };
    }
  }
}

export const whatsappBridge = new WhatsAppBridgeService();
