import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  Auth,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  getAuth,
  initializeAuth,
  inMemoryPersistence,
  setPersistence,
  User,
} from 'firebase/auth';
import {
  AuthRetryOptions,
  isAuthDbTimeoutError,
  migrateLegacyIndexedDbAuthUserIfNeeded,
  runAuthWithRetryAndRecovery,
} from './authResilience';
import { Database, getDatabase } from 'firebase/database';
import {
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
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

const resolvedFirebaseOptions = resolvedDatabaseUrl
  ? { ...firebaseConfig, databaseURL: resolvedDatabaseUrl }
  : firebaseConfig;

export const app = getApps().length ? getApp() : initializeApp(resolvedFirebaseOptions);

export const authDiagnostics: {
  projectId: string;
  authDomain: string;
  storageEngine: 'localStorage' | 'sessionStorage' | 'memory' | 'default';
  migratedFromIndexedDb: boolean;
  lastRecoveryReason: string | null;
} = {
  projectId: firebaseConfig.projectId,
  authDomain: firebaseConfig.authDomain,
  storageEngine: 'default',
  migratedFromIndexedDb: false,
  lastRecoveryReason: null,
};

/**
 * Initialize Auth BEFORE Firestore/Storage/RTDB so dependent SDKs never trigger
 * `auth/dependent-sdk-initialized-before-auth`.
 *
 * Root-cause fix for Firebase JS SDK v13.5.0 `DB_TIMEOUT (auth/internal-error)`:
 * Firebase v13 enforces a strict 2500ms non-retryable abort timer on `indexedDBLocalPersistence`.
 * Under Android Chrome, installed PWA, multi-tab leases, and concurrent Firestore persistent cache
 * I/O, `firebaseLocalStorageDb` transactions time out and throw `DB_TIMEOUT (auth/internal-error)`.
 * Preferring `browserLocalPersistence` (synchronous localStorage, <1ms) eliminates DB_TIMEOUT
 * permanently while keeping sessions persisted across refreshes, tabs, browser restarts, and PWAs.
 */
export const auth: Auth = (() => {
  if (typeof window === 'undefined') {
    return getAuth(app);
  }
  try {
    const instance = initializeAuth(app, {
      popupRedirectResolver: browserPopupRedirectResolver,
      persistence: [
        browserLocalPersistence,
        browserSessionPersistence,
        inMemoryPersistence,
      ],
    });
    authDiagnostics.storageEngine = 'localStorage';
    return instance;
  } catch {
    return getAuth(app);
  }
})();

let persistenceFallbackPromise: Promise<void> | null = null;

/**
 * Idempotently switches Firebase Auth away from IndexedDB if any runtime path
 * ever hits `DB_TIMEOUT` or `auth/internal-error` storage contention.
 */
export async function ensureBrowserLocalAuthPersistence(reason = 'manual'): Promise<void> {
  if (typeof window === 'undefined') return;
  if (persistenceFallbackPromise) return persistenceFallbackPromise;
  persistenceFallbackPromise = (async () => {
    authDiagnostics.lastRecoveryReason = reason;
    try {
      await setPersistence(auth, browserLocalPersistence);
      authDiagnostics.storageEngine = 'localStorage';
      return;
    } catch {
      // Fallback to sessionStorage if localStorage is blocked/full
    }
    try {
      await setPersistence(auth, browserSessionPersistence);
      authDiagnostics.storageEngine = 'sessionStorage';
      return;
    } catch {
      // Final safe fallback so sign-in still succeeds in strict private browsers
    }
    try {
      await setPersistence(auth, inMemoryPersistence);
      authDiagnostics.storageEngine = 'memory';
    } catch (err) {
      console.warn('[WAQAS AUTH] All persistence modes failed; using SDK default:', err);
    }
  })().finally(() => {
    persistenceFallbackPromise = null;
  });
  return persistenceFallbackPromise;
}

export const authPersistenceReady: Promise<void> = (async () => {
  if (typeof window === 'undefined') return;
  try {
    // Preserve any existing signed-in session previously stored in legacy IndexedDB
    // without deleting IndexedDB data and without blocking startup on hung IDB handles.
    const migration = await migrateLegacyIndexedDbAuthUserIfNeeded({
      apiKey: firebaseConfig.apiKey,
      appName: app.name,
      storage: (() => {
        try {
          return window.localStorage;
        } catch {
          return null;
        }
      })(),
      indexedDBRef: typeof window.indexedDB !== 'undefined' ? window.indexedDB : null,
      timeoutMs: 1500,
    });
    if (migration.migrated) {
      authDiagnostics.migratedFromIndexedDb = true;
      const internalAuth = auth as Auth & { _onStorageEvent?: () => Promise<void> };
      if (typeof internalAuth._onStorageEvent === 'function') {
        await internalAuth._onStorageEvent().catch(() => {});
      }
    }
  } catch (err) {
    console.warn('[WAQAS AUTH] Legacy IndexedDB migration check skipped:', err);
  }
  await ensureBrowserLocalAuthPersistence('startup').catch(() => {});
  if (typeof (auth as Auth & { authStateReady?: () => Promise<void> }).authStateReady === 'function') {
    await withTimeout(
      auth.authStateReady(),
      4000,
      'Auth state restore timed out.'
    ).catch(() => {});
  }
})();

export async function runAuthOperation<T>(
  operation: () => Promise<T>,
  options: Omit<AuthRetryOptions, 'onDbTimeoutRecovery'> = {}
): Promise<T> {
  await authPersistenceReady;
  return runAuthWithRetryAndRecovery(operation, {
    ...options,
    onDbTimeoutRecovery: async (err) => {
      console.warn('[WAQAS AUTH] Recovering from DB_TIMEOUT via localStorage persistence:', {
        projectId: firebaseConfig.projectId,
        authDomain: firebaseConfig.authDomain,
        isDbTimeout: isAuthDbTimeoutError(err),
      });
      await ensureBrowserLocalAuthPersistence('db_timeout_recovery');
    },
    onRetry: (info) => {
      console.warn('[WAQAS AUTH] Retrying auth operation:', {
        attempt: info.attempt,
        delayMs: info.delayMs,
        reason: info.reason,
        projectId: firebaseConfig.projectId,
      });
      options.onRetry?.(info);
    },
  });
}

/**
 * Force short-lived long-polling in browser environments so Firestore does not stall
 * for 10s on buffered WebChannel streaming responses inside embedded iframes,
 * Android WebViews, mobile carrier NATs, or strict proxies (`[code=unavailable]`).
 * Mutually exclusive with `experimentalAutoDetectLongPolling` and disallowed in Node.
 */
const firestoreTransportSettings =
  typeof window !== 'undefined'
    ? {
        experimentalForceLongPolling: true,
        experimentalLongPollingOptions: {
          timeoutSeconds: 20,
        },
      }
    : {};

export const db = (() => {
  try {
    return initializeFirestore(
      app,
      {
        ...firestoreTransportSettings,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    try {
      return initializeFirestore(
        app,
        {
          ...firestoreTransportSettings,
          localCache: persistentLocalCache(),
        },
        firebaseConfig.firestoreDatabaseId
      );
    } catch {
      try {
        return initializeFirestore(
          app,
          {
            ...firestoreTransportSettings,
            localCache: memoryLocalCache(),
          },
          firebaseConfig.firestoreDatabaseId
        );
      } catch {
        return getFirestore(app, firebaseConfig.firestoreDatabaseId);
      }
    }
  }
})();
export const storage: FirebaseStorage | null = (() => {
  try {
    return firebaseConfig.storageBucket
      ? getStorage(app, `gs://${firebaseConfig.storageBucket}`)
      : getStorage(app);
  } catch (err) {
    console.warn('Firebase Storage initialization unavailable:', err);
    return null;
  }
})();
export const rtdb: Database | null = resolvedDatabaseUrl
  ? getDatabase(app, resolvedDatabaseUrl)
  : null;
export const hasRtdbConfigured = Boolean(rtdb);
export const activeFirebaseProjectId = firebaseConfig.projectId;
export const activeFirestoreDatabaseId = firebaseConfig.firestoreDatabaseId;

export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage = 'Network request timed out.'
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise.finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => {
        const err = new Error(timeoutMessage);
        err.name = 'NetworkTimeoutError';
        reject(err);
      }, timeoutMs);
    }),
  ]);
}

export function isConnectivityOrOfflineError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true;
  const name = err instanceof Error ? err.name : '';
  if (name === 'NetworkTimeoutError') return true;
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '').toLowerCase()
      : '';
  if (
    code === 'unavailable' ||
    code === 'deadline-exceeded' ||
    code === 'auth/network-request-failed'
  ) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    msg.includes('unavailable') ||
    msg.includes('client is offline') ||
    msg.includes('could not reach cloud firestore') ||
    msg.includes("backend didn't respond") ||
    msg.includes('failed to get document because the client is offline') ||
    msg.includes('network request failed') ||
    msg.includes('networkerror') ||
    msg.includes('failed to fetch') ||
    msg.includes('timed out')
  );
}

/**
 * Matches recoverable Firestore Watch stream target-ID collisions
 * (e.g. "Target ID already exists: 1012") caused by reconnect races or
 * stale IndexedDB tab leases. Never matches permission-denied or rule errors.
 */
export function isTransientFirestoreStreamError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '').toLowerCase()
      : '';
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  if (code === 'permission-denied' || msg.includes('missing or insufficient permissions')) {
    return false;
  }
  return msg.includes('target id already exists');
}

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
 * Checks whether a Firebase Auth user + decoded ID token claims represent a verified identity:
 * - Verified email (`emailVerified` or `claims.email_verified === true`)
 * - Verified phone auth provider
 * - Server-signed linked-device custom token (`sign_in_provider === 'custom'`,
 *   `linkedDeviceVerified === true`, and non-empty `linkedDeviceId`)
 */
export function isVerifiedUserWithTokenClaims(
  user: User | null,
  claims?: Record<string, unknown> | null
): boolean {
  if (!user) return false;
  if (isUserIdentityVerified(user)) return true;
  if (!claims) return false;
  if (claims.email_verified === true) return true;
  const firebaseClaim = claims.firebase as { sign_in_provider?: unknown } | undefined;
  const provider = firebaseClaim?.sign_in_provider;
  if (provider === 'phone') return true;
  if (
    provider === 'custom' &&
    claims.linkedDeviceVerified === true &&
    typeof claims.linkedDeviceId === 'string' &&
    claims.linkedDeviceId.trim().length >= 6
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves full verified identity status asynchronously using Firebase ID token claims,
 * preserving security while allowing server-signed linked-device custom tokens.
 */
export async function resolveVerifiedUserSession(
  user: User | null,
  timeoutMs = 4500
): Promise<{ verified: boolean; claims: Record<string, unknown> | null; transientError: boolean }> {
  if (!user) return { verified: false, claims: null, transientError: false };
  if (isUserIdentityVerified(user)) {
    return { verified: true, claims: null, transientError: false };
  }
  try {
    let tokenResult = await withTimeout(
      user.getIdTokenResult(),
      timeoutMs,
      'Token verification timed out.'
    );
    let claims = (tokenResult.claims || {}) as Record<string, unknown>;
    let verified = isVerifiedUserWithTokenClaims(user, claims);
    // Right after custom-token linking or email verification, cached claims can lag once; refresh once online.
    if (
      !verified &&
      (typeof navigator === 'undefined' || navigator.onLine)
    ) {
      tokenResult = await withTimeout(
        user.getIdTokenResult(true),
        timeoutMs,
        'Token refresh timed out.'
      );
      claims = (tokenResult.claims || {}) as Record<string, unknown>;
      verified = isVerifiedUserWithTokenClaims(user, claims);
    }
    return {
      verified,
      claims,
      transientError: false,
    };
  } catch (err) {
    return {
      verified: false,
      claims: null,
      transientError: isConnectivityOrOfflineError(err),
    };
  }
}

/**
 * Ensures the Firebase ID token JWT claims reflect a newly verified email
 * without blocking startup when offline or on very slow connections.
 */
export async function ensureFreshVerifiedToken(user: User, timeoutMs = 4000): Promise<void> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  try {
    const tokenResult = await withTimeout(user.getIdTokenResult(), timeoutMs, 'Token check timed out.');
    const claims = (tokenResult.claims || {}) as Record<string, unknown>;
    if (user.emailVerified && claims.email_verified !== true) {
      await withTimeout(user.getIdToken(true), timeoutMs, 'Token refresh timed out.');
    }
  } catch {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    await withTimeout(user.getIdToken(true), timeoutMs, 'Token refresh timed out.').catch(() => {});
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
      return 'Firebase Storage permission denied: Signed-in account is required and only allowed media types/sizes may be uploaded.';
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

let activeConnectionCheck: Promise<boolean> | null = null;
let activeNetworkRecovery: Promise<boolean> | null = null;
let lastNetworkRecoveryMs = 0;
let lastConnectionCheckOk: boolean | null = null;
let lifecycleRecoveryBound = false;

const NETWORK_RECOVERY_COOLDOWN_MS = 2500;

/**
 * Nudges Firestore out of offline backoff after connectivity returns,
 * app foregrounds on mobile, or the user taps Retry.
 * Deduped and cooldown-throttled to avoid hammering the SDK.
 */
export async function recoverFirestoreNetwork(reason = 'manual'): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
  const now = Date.now();
  if (activeNetworkRecovery) {
    return activeNetworkRecovery;
  }
  if (now - lastNetworkRecoveryMs < NETWORK_RECOVERY_COOLDOWN_MS && reason !== 'manual-retry') {
    return false;
  }
  lastNetworkRecoveryMs = now;
  activeNetworkRecovery = withTimeout(
    enableNetwork(db),
    6000,
    'Firestore network recovery timed out.'
  )
    .then(() => true)
    .catch(() => false)
    .finally(() => {
      activeNetworkRecovery = null;
    });
  return activeNetworkRecovery;
}

export async function testConnection(options?: { forceReconnect?: boolean }): Promise<boolean> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return false;
  }
  if (activeConnectionCheck) {
    return activeConnectionCheck;
  }
  activeConnectionCheck = (async () => {
    try {
      if (options?.forceReconnect || lastConnectionCheckOk === false) {
        await recoverFirestoreNetwork(options?.forceReconnect ? 'manual-retry' : 'test-connection');
      }
      await withTimeout(
        getDocFromServer(doc(db, 'test', 'connection')),
        12000,
        'Firestore reachability check timed out.'
      );
      lastConnectionCheckOk = true;
      return true;
    } catch (error) {
      lastConnectionCheckOk = false;
      if (
        error instanceof Error &&
        !isConnectivityOrOfflineError(error) &&
        error.message.includes('the client is offline')
      ) {
        console.error('Please check your Firebase configuration.');
      }
      return false;
    } finally {
      activeConnectionCheck = null;
    }
  })();
  return activeConnectionCheck;
}

if (typeof window !== 'undefined' && !lifecycleRecoveryBound) {
  lifecycleRecoveryBound = true;
  const runInitialCheck = () => {
    if (!navigator.onLine || document.visibilityState === 'hidden') return;
    withTimeout(authPersistenceReady, 4500, 'Auth init timed out.')
      .catch(() => {})
      .finally(() => {
        if (navigator.onLine && document.visibilityState !== 'hidden') {
          testConnection().catch(() => {});
        }
      });
  };
  if (document.readyState === 'complete') {
    window.setTimeout(runInitialCheck, 300);
  } else {
    window.addEventListener('load', () => window.setTimeout(runInitialCheck, 300), { once: true });
  }

  window.addEventListener('online', () => {
    window.setTimeout(() => {
      if (!navigator.onLine) return;
      recoverFirestoreNetwork('online')
        .then(() => testConnection())
        .catch(() => {});
    }, 250);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && navigator.onLine && lastConnectionCheckOk !== true) {
      recoverFirestoreNetwork('visibilitychange')
        .then(() => testConnection())
        .catch(() => {});
    }
  });
}


