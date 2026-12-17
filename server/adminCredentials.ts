// Loads the Firebase service-account key used ONLY by the expired-status cleanup job.
// The key comes from the FIREBASE_SERVICE_ACCOUNT_JSON environment variable (raw JSON or base64 of it).
// Nothing in this file ever logs, returns or throws the key material: failures are reported as fixed reason codes.

export type CredentialFailure = 'missing' | 'unreadable' | 'incomplete' | 'wrong_project';

export interface ServiceAccountInfo {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export type CredentialResult =
  | { ok: true; account: ServiceAccountInfo }
  | { ok: false; reason: CredentialFailure };

export const CREDENTIAL_FAILURE_MESSAGE: Record<CredentialFailure, string> = {
  missing: 'FIREBASE_SERVICE_ACCOUNT_JSON is not set',
  unreadable: 'FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON (or base64 JSON)',
  incomplete: 'FIREBASE_SERVICE_ACCOUNT_JSON is not a service-account key (missing project_id, client_email or private_key)',
  wrong_project: 'FIREBASE_SERVICE_ACCOUNT_JSON belongs to a different Firebase project than this app',
};

function decode(raw: string): unknown {
  const text = raw.trim();
  try {
    return JSON.parse(text);
  } catch {
    // maybe base64
  }
  try {
    return JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

export function parseServiceAccount(raw: string | undefined, expectedProjectId?: string): CredentialResult {
  if (!raw || !raw.trim()) return { ok: false, reason: 'missing' };
  const data = decode(raw) as Record<string, unknown> | undefined;
  if (!data || typeof data !== 'object') return { ok: false, reason: 'unreadable' };
  const projectId = typeof data.project_id === 'string' ? data.project_id : '';
  const clientEmail = typeof data.client_email === 'string' ? data.client_email : '';
  // Railway/dashboards sometimes store the key with literal "\n" sequences
  const privateKey = typeof data.private_key === 'string' ? data.private_key.replace(/\\n/g, '\n') : '';
  if (
    data.type !== 'service_account' ||
    !projectId ||
    !/^[^\s@]+@[^\s@]+$/.test(clientEmail) ||
    !/-----BEGIN (RSA )?PRIVATE KEY-----/.test(privateKey)
  ) {
    return { ok: false, reason: 'incomplete' };
  }
  if (expectedProjectId && projectId !== expectedProjectId) return { ok: false, reason: 'wrong_project' };
  return { ok: true, account: { projectId, clientEmail, privateKey } };
}

export interface CleanupDbDeps<Db> {
  /** Creates an isolated Admin app + Firestore handle from the account. Must not touch the default app. */
  createDb(account: ServiceAccountInfo): Db;
}

export type CleanupDbResult<Db> = { enabled: true; db: Db } | { enabled: false; message: string };

/** Never throws and never includes key material in the returned message. */
export function initCleanupDb<Db>(
  raw: string | undefined,
  expectedProjectId: string | undefined,
  deps: CleanupDbDeps<Db>
): CleanupDbResult<Db> {
  const parsed = parseServiceAccount(raw, expectedProjectId);
  if (!parsed.ok) {
    return { enabled: false, message: `Status cleanup disabled: ${CREDENTIAL_FAILURE_MESSAGE[parsed.reason]}.` };
  }
  try {
    return { enabled: true, db: deps.createDb(parsed.account) };
  } catch {
    return { enabled: false, message: 'Status cleanup disabled: Firebase Admin could not be initialised with the provided key.' };
  }
}
