import { auth } from './firebase';
import type {
  WhatsAppConfigStatus,
  WhatsAppConversation,
  WhatsAppGatewayRegistration,
  WhatsAppLinkedContact,
  WhatsAppMessage,
  WhatsAppSendResult,
  WhatsAppTemplateSummary,
} from '../types/whatsapp';

async function getAuthHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Please sign in to access WhatsApp integration.');
  }
  const token = await user.getIdToken();
  return {
    Authorization: `Bearer ${token}`,
    ...(extra || {}),
  };
}

export async function fetchWhatsAppStatus(): Promise<WhatsAppConfigStatus> {
  const headers = await getAuthHeaders();
  const resp = await fetch('/api/whatsapp/status', { headers });
  if (!resp.ok) {
    throw new Error(`Could not check WhatsApp status (HTTP ${resp.status}).`);
  }
  return (await resp.json()) as WhatsAppConfigStatus;
}

export async function connectWhatsAppBusiness(): Promise<{
  ok: boolean;
  status?: WhatsAppConfigStatus;
  error?: string;
  code?: string;
}> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/whatsapp/connect', {
    method: 'POST',
    headers,
  });
  return (await resp.json().catch(() => ({
    ok: false,
    error: `HTTP ${resp.status}`,
  }))) as {
    ok: boolean;
    status?: WhatsAppConfigStatus;
    error?: string;
    code?: string;
  };
}

export async function disconnectWhatsAppBusiness(): Promise<{
  ok: boolean;
  status?: WhatsAppConfigStatus;
  error?: string;
}> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/whatsapp/disconnect', {
    method: 'POST',
    headers,
  });
  return (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as {
    ok: boolean;
    status?: WhatsAppConfigStatus;
    error?: string;
  };
}

export async function fetchGatewayRegistration(): Promise<WhatsAppGatewayRegistration> {
  const headers = await getAuthHeaders();
  const resp = await fetch('/api/whatsapp/registration', { headers });
  if (!resp.ok) {
    throw new Error(`Could not load gateway routing code (HTTP ${resp.status}).`);
  }
  const data = (await resp.json()) as { registration: WhatsAppGatewayRegistration };
  return data.registration;
}

export async function saveGatewayRegistration(input: {
  routingCode?: string;
  displayLabel?: string;
  ownWhatsAppPhone?: string;
}): Promise<{ ok: boolean; registration?: WhatsAppGatewayRegistration; error?: string }> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/whatsapp/registration', {
    method: 'PUT',
    headers,
    body: JSON.stringify(input),
  });
  return (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as {
    ok: boolean;
    registration?: WhatsAppGatewayRegistration;
    error?: string;
  };
}

export async function fetchLinkedWhatsAppContacts(): Promise<WhatsAppLinkedContact[]> {
  const headers = await getAuthHeaders();
  const resp = await fetch('/api/whatsapp/contacts', { headers });
  if (!resp.ok) return [];
  const data = (await resp.json()) as { contacts?: WhatsAppLinkedContact[] };
  return Array.isArray(data.contacts) ? data.contacts : [];
}

export async function linkExternalWhatsAppContact(input: {
  phone: string;
  displayName?: string;
}): Promise<{
  ok: boolean;
  contact?: WhatsAppLinkedContact;
  conversation?: WhatsAppConversation;
  error?: string;
}> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/whatsapp/contacts', {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  return (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as {
    ok: boolean;
    contact?: WhatsAppLinkedContact;
    conversation?: WhatsAppConversation;
    error?: string;
  };
}

export async function unlinkExternalWhatsAppContact(waId: string): Promise<{ ok: boolean; error?: string }> {
  const headers = await getAuthHeaders();
  const resp = await fetch(`/api/whatsapp/contacts/${encodeURIComponent(waId)}`, {
    method: 'DELETE',
    headers,
  });
  return (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as {
    ok: boolean;
    error?: string;
  };
}

export async function fetchUnroutedWhatsAppConversations(): Promise<WhatsAppConversation[]> {
  const headers = await getAuthHeaders();
  const resp = await fetch('/api/whatsapp/unrouted', { headers });
  if (!resp.ok) return [];
  const data = (await resp.json()) as { conversations?: WhatsAppConversation[] };
  return Array.isArray(data.conversations) ? data.conversations : [];
}

export async function assignUnroutedWhatsAppConversation(
  waId: string,
  targetRoutingCode: string
): Promise<{ ok: boolean; conversation?: WhatsAppConversation; error?: string }> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/whatsapp/unrouted/assign', {
    method: 'POST',
    headers,
    body: JSON.stringify({ waId, targetRoutingCode }),
  });
  return (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as {
    ok: boolean;
    conversation?: WhatsAppConversation;
    error?: string;
  };
}

export async function fetchWhatsAppConversations(options?: {
  includeUnrouted?: boolean;
}): Promise<WhatsAppConversation[]> {
  const headers = await getAuthHeaders();
  const query = options?.includeUnrouted ? '?includeUnrouted=true' : '';
  const resp = await fetch(`/api/whatsapp/conversations${query}`, { headers });
  if (!resp.ok) {
    const body = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `Could not load WhatsApp conversations (HTTP ${resp.status}).`);
  }
  const data = (await resp.json()) as { conversations?: WhatsAppConversation[] };
  return Array.isArray(data.conversations) ? data.conversations : [];
}

export async function fetchWhatsAppMessages(waId: string): Promise<WhatsAppMessage[]> {
  const headers = await getAuthHeaders();
  const resp = await fetch(`/api/whatsapp/conversations/${encodeURIComponent(waId)}/messages`, {
    headers,
  });
  if (!resp.ok) {
    const body = (await resp.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `Could not load WhatsApp messages (HTTP ${resp.status}).`);
  }
  const data = (await resp.json()) as { messages?: WhatsAppMessage[] };
  return Array.isArray(data.messages) ? data.messages : [];
}

export async function markWhatsAppConversationRead(waId: string): Promise<void> {
  const headers = await getAuthHeaders();
  await fetch(`/api/whatsapp/conversations/${encodeURIComponent(waId)}/read`, {
    method: 'POST',
    headers,
  }).catch(() => {});
}

export async function fetchWhatsAppTemplates(): Promise<{
  ok: boolean;
  templates: WhatsAppTemplateSummary[];
  error?: string;
}> {
  const headers = await getAuthHeaders();
  const resp = await fetch('/api/whatsapp/templates', { headers });
  return (await resp.json().catch(() => ({
    ok: false,
    templates: [],
    error: `HTTP ${resp.status}`,
  }))) as {
    ok: boolean;
    templates: WhatsAppTemplateSummary[];
    error?: string;
  };
}

export async function sendWhatsAppBusinessText(params: {
  to: string;
  text: string;
  displayName?: string;
}): Promise<WhatsAppSendResult> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/whatsapp/messages/send', {
    method: 'POST',
    headers,
    body: JSON.stringify({ kind: 'text', ...params }),
  });
  return (await resp.json().catch(() => ({
    ok: false,
    error: `HTTP ${resp.status}`,
  }))) as WhatsAppSendResult;
}

export async function sendWhatsAppBusinessTemplate(params: {
  to: string;
  templateName: string;
  languageCode: string;
  bodyParams?: string[];
  displayName?: string;
}): Promise<WhatsAppSendResult> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/whatsapp/messages/send', {
    method: 'POST',
    headers,
    body: JSON.stringify({ kind: 'template', ...params }),
  });
  return (await resp.json().catch(() => ({
    ok: false,
    error: `HTTP ${resp.status}`,
  }))) as WhatsAppSendResult;
}

export async function sendWhatsAppBusinessMedia(params: {
  to: string;
  file: File;
  caption?: string;
  displayName?: string;
}): Promise<WhatsAppSendResult> {
  const headers = await getAuthHeaders();
  const form = new FormData();
  form.append('to', params.to);
  if (params.caption) form.append('caption', params.caption);
  if (params.displayName) form.append('displayName', params.displayName);
  form.append('file', params.file);
  const resp = await fetch('/api/whatsapp/messages/send-media', {
    method: 'POST',
    headers,
    body: form,
  });
  return (await resp.json().catch(() => ({
    ok: false,
    error: `HTTP ${resp.status}`,
  }))) as WhatsAppSendResult;
}

export async function fetchWhatsAppMediaBlobUrl(mediaId: string): Promise<string> {
  const headers = await getAuthHeaders();
  const resp = await fetch(`/api/whatsapp/media/${encodeURIComponent(mediaId)}`, { headers });
  if (!resp.ok) {
    throw new Error(`Could not load media (HTTP ${resp.status}).`);
  }
  const blob = await resp.blob();
  return URL.createObjectURL(blob);
}
