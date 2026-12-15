import { initializeApp } from 'firebase/app';
import { getAuth, User } from 'firebase/auth';
import { Database, getDatabase } from 'firebase/database';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
} from 'firebase/firestore';
import { FirebaseStorage, getStorage } from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';

const resolvedDatabaseUrl =
  (firebaseConfig as { databaseURL?: string }).databaseURL ||
  (import.meta.env.VITE_FIREBASE_DATABASE_URL as string | undefined) ||
  '';

export const hasValidFirebaseConfig = Boolean(
  firebaseConfig?.projectId &&
    firebaseConfig.projectId !== 'remixed-project-id' &&
    firebaseConfig?.apiKey &&
    firebaseConfig?.authDomain &&
    firebaseConfig?.appId &&
    firebaseConfig?.firestoreDatabaseId
);

if (!hasValidFirebaseConfig && typeof console !== 'undefined') {
  console.error('Firebase client configuration in firebase-applet-config.json is incomplete.');
}

export const app = initializeApp(
  resolvedDatabaseUrl ? { ...firebaseConfig, databaseURL: resolvedDatabaseUrl } : firebaseConfig
);
export const db = (() => {
  try {
    return initializeFirestore(
      app,
      { experimentalForceLongPolling: true },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
})();
export const auth = getAuth(app);
export const storage: FirebaseStorage | null = firebaseConfig.storageBucket
  ? getStorage(app, `gs://${firebaseConfig.storageBucket}`)
  : getStorage(app);
export const rtdb: Database | null = resolvedDatabaseUrl
  ? getDatabase(app, resolvedDatabaseUrl)
  : null;
export const hasRtdbConfigured = Boolean(rtdb);
export const activeFirebaseProjectId = firebaseConfig.projectId;
export const activeFirestoreDatabaseId = firebaseConfig.firestoreDatabaseId;

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function isUserIdentityVerified(user: User | null): boolean {
  if (!user) return false;
  return Boolean(
    user.emailVerified ||
    user.providerData.some((provider) => provider.providerId === 'phone')
  );
}

/**
 * Ensures the Firebase ID token JWT claims reflect a newly verified email
 * (user.reload() updates local metadata, but Firestore rules read token claims).
 */
export async function ensureFreshVerifiedToken(user: User): Promise<void> {
  if (!user.emailVerified) return;
  try {
    const tokenResult = await user.getIdTokenResult();
    if (tokenResult.claims.email_verified !== true) {
      await user.getIdToken(true);
    }
  } catch {
    // Fallback to forced refresh if reading claims failed
    await user.getIdToken(true).catch(() => {});
  }
}

export function formatAppError(
  error: unknown,
  fallbackSource?: 'firestore' | 'storage' | 'auth'
): string {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const errCode =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : '';
  const errName = error instanceof Error ? error.name : '';

  // 1. Structured FirestoreErrorInfo JSON thrown by handleFirestoreError
  if (rawMessage.startsWith('{') && rawMessage.includes('"operationType"')) {
    try {
      const parsed = JSON.parse(rawMessage) as Partial<FirestoreErrorInfo>;
      const op = parsed.operationType || 'operation';
      const targetPath = parsed.path || 'unknown path';
      const innerMsg = parsed.error || 'Unknown Firestore error';
      if (
        innerMsg.toLowerCase().includes('missing or insufficient permissions') ||
        innerMsg.toLowerCase().includes('permission-denied')
      ) {
        return `Cloud Firestore permission denied during ${op} on "${targetPath}": Missing or insufficient permissions.`;
      }
      return `Cloud Firestore error during ${op} on "${targetPath}": ${innerMsg}`;
    } catch {
      // fall through
    }
  }

  // 2. Firebase Storage / Media upload errors
  if (errName === 'MediaStorageError' || errCode.startsWith('storage/')) {
    if (errCode === 'storage/unauthorized') {
      return 'Firebase Storage permission denied: You can only upload or update your own profile photo (max 5 MB, image files only).';
    }
    if (errCode === 'storage/canceled') {
      return 'Firebase Storage upload was canceled.';
    }
    if (errCode === 'storage/quota-exceeded') {
      return 'Firebase Storage quota exceeded.';
    }
    return rawMessage.startsWith('Firebase Storage') || rawMessage.startsWith('Media Storage')
      ? rawMessage
      : `Firebase Storage error: ${rawMessage}`;
  }

  // 3. Direct Firebase Firestore SDK error
  if (
    errCode === 'permission-denied' ||
    rawMessage.toLowerCase().includes('missing or insufficient permissions')
  ) {
    return `Cloud Firestore permission denied: ${rawMessage}`;
  }

  if (fallbackSource === 'firestore') {
    return `Cloud Firestore error: ${rawMessage}`;
  }
  if (fallbackSource === 'storage') {
    return `Firebase Storage error: ${rawMessage}`;
  }

  return rawMessage;
}

export async function testConnection(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return false;
  }
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
    return false;
  }
}

testConnection();

