export interface AuthRetryOptions {
  /** Maximum execution time allowed per attempt before aborting/timing out. */
  timeoutMs?: number;
  /** Number of retries allowed after the initial attempt (for retryable failures). */
  maxRetries?: number;
  /** Base delay for exponential backoff (ms). */
  baseDelayMs?: number;
  /** Maximum delay between retries (ms). */
  maxDelayMs?: number;
  /** Optional caller abort signal to cancel pending retries on unmount/tab switch. */
  signal?: AbortSignal;
  /**
   * Whether to retry on generic network/timeout failures.
   * Set to false for non-idempotent flows (account creation, SMS OTP, password reset, interactive popups)
   * so retries never create duplicate accounts, emails, SMS messages, or popups.
   * Local IndexedDB DB_TIMEOUT recovery ALWAYS runs once safely even when this is false.
   */
  retryOnNetworkFailure?: boolean;
  /** Friendly message thrown when an attempt exceeds timeoutMs. */
  timeoutMessage?: string;
  /** Called once when a DB_TIMEOUT/IndexedDB persistence error is detected before retrying. */
  onDbTimeoutRecovery?: (error: unknown) => Promise<void> | void;
  /** Optional observer hook for logging/telemetry. */
  onRetry?: (info: { attempt: number; delayMs: number; reason: 'db_timeout' | 'transient'; error: unknown }) => void;
}

export function getAuthErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code?: unknown }).code || '').trim();
  }
  return '';
}

export function getAuthErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || '';
  return String(error || '');
}

export function isAbortError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'AuthCancelledError')) {
    return true;
  }
  const msg = getAuthErrorMessage(error).toLowerCase();
  return msg.includes('operation was aborted') || msg.includes('request cancelled');
}

/**
 * Detects Firebase Auth v13+ internal IndexedDB persistence timeouts (`DB_TIMEOUT (auth/internal-error)`)
 * as well as related IndexedDB locking/transaction failures on Android Chrome, PWAs, and multi-tab browsers.
 */
export function isAuthDbTimeoutError(error: unknown): boolean {
  if (!error) return false;
  const code = getAuthErrorCode(error).toLowerCase();
  const msg = getAuthErrorMessage(error).toLowerCase();
  const name = error instanceof Error ? error.name.toLowerCase() : '';

  if (msg.includes('db_timeout')) return true;
  if (name === 'databaseclosederror' || name === 'transactioninactiveerror') return true;
  if (code === 'auth/internal-error') {
    return (
      msg.includes('db_timeout') ||
      msg.includes('indexeddb') ||
      msg.includes('database') ||
      msg.includes('firebaselocalstorage') ||
      msg.includes('transaction') ||
      msg.includes('blocked') ||
      msg.includes('timeout') ||
      msg.includes('storage')
    );
  }
  if (
    msg.includes('firebaselocalstoragedb') ||
    (msg.includes('indexeddb') && (msg.includes('timeout') || msg.includes('blocked') || msg.includes('closing')))
  ) {
    return true;
  }
  return false;
}

const NON_RETRYABLE_AUTH_CODES = new Set<string>([
  'auth/invalid-credential',
  'auth/wrong-password',
  'auth/user-not-found',
  'auth/invalid-email',
  'auth/email-already-in-use',
  'auth/weak-password',
  'auth/user-disabled',
  'auth/operation-not-allowed',
  'auth/unauthorized-domain',
  'auth/unauthorized-continue-uri',
  'auth/invalid-continue-uri',
  'auth/too-many-requests',
  'auth/quota-exceeded',
  'auth/popup-blocked',
  'auth/popup-closed-by-user',
  'auth/cancelled-popup-request',
  'auth/account-exists-with-different-credential',
  'auth/credential-already-in-use',
  'auth/invalid-verification-code',
  'auth/code-expired',
  'auth/invalid-phone-number',
  'auth/missing-phone-number',
  'auth/captcha-check-failed',
  'auth/missing-client-identifier',
  'auth/requires-recent-login',
  'auth/user-mismatch',
  'auth/custom-token-mismatch',
  'auth/invalid-custom-token',
]);

export function isRetryableAuthError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  const code = getAuthErrorCode(error).toLowerCase();
  if (NON_RETRYABLE_AUTH_CODES.has(code)) return false;
  if (isAuthDbTimeoutError(error)) return true;

  if (code === 'auth/network-request-failed') return true;
  const name = error instanceof Error ? error.name : '';
  if (name === 'NetworkTimeoutError') return true;

  const msg = getAuthErrorMessage(error).toLowerCase();
  return (
    msg.includes('network request failed') ||
    msg.includes('failed to fetch') ||
    msg.includes('timed out') ||
    msg.includes('networkerror')
  );
}

export function createAuthCancelledError(message = 'Authentication request cancelled.'): Error {
  const err = new Error(message);
  err.name = 'AuthCancelledError';
  return err;
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAuthCancelledError());
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(createAuthCancelledError());
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function raceWithTimeoutAndSignal<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createAuthCancelledError());
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (onAbort && signal) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
    };

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const err = new Error(timeoutMessage);
      err.name = 'NetworkTimeoutError';
      reject(err);
    }, timeoutMs);

    if (signal) {
      onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAuthCancelledError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

export function computeAuthRetryDelayMs(
  attempt: number,
  baseDelayMs = 450,
  maxDelayMs = 4000
): number {
  const safeAttempt = Math.max(0, attempt);
  return Math.min(baseDelayMs * 2 ** safeAttempt, maxDelayMs);
}

/**
 * Runs a Firebase Auth operation with:
 * - per-attempt timeout
 * - AbortSignal cancellation
 * - automatic single-shot recovery from IndexedDB DB_TIMEOUT (switching persistence to localStorage)
 * - safe exponential backoff for transient network failures (when retryOnNetworkFailure is true)
 *
 * Never masks real errors and never retries non-retryable auth errors.
 */
export async function runAuthWithRetryAndRecovery<T>(
  operation: () => Promise<T>,
  options: AuthRetryOptions = {}
): Promise<T> {
  const {
    timeoutMs = 18_000,
    maxRetries = 2,
    baseDelayMs = 450,
    maxDelayMs = 4_000,
    signal,
    retryOnNetworkFailure = true,
    timeoutMessage = 'Authentication request timed out. Check your internet connection and try again.',
    onDbTimeoutRecovery,
    onRetry,
  } = options;

  let dbRecoveryAttempted = false;
  let transientAttempts = 0;

  while (true) {
    if (signal?.aborted) {
      throw createAuthCancelledError();
    }
    try {
      return await raceWithTimeoutAndSignal(operation(), timeoutMs, timeoutMessage, signal);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        throw createAuthCancelledError();
      }

      if (isAuthDbTimeoutError(err) && !dbRecoveryAttempted && onDbTimeoutRecovery) {
        dbRecoveryAttempted = true;
        await onDbTimeoutRecovery(err);
        const recoveryDelayMs = Math.min(250, maxDelayMs);
        onRetry?.({
          attempt: 1,
          delayMs: recoveryDelayMs,
          reason: 'db_timeout',
          error: err,
        });
        await delayWithSignal(recoveryDelayMs, signal);
        continue;
      }

      if (
        retryOnNetworkFailure &&
        transientAttempts < maxRetries &&
        !isAuthDbTimeoutError(err) &&
        isRetryableAuthError(err)
      ) {
        const delayMs = computeAuthRetryDelayMs(transientAttempts, baseDelayMs, maxDelayMs);
        transientAttempts += 1;
        onRetry?.({
          attempt: transientAttempts,
          delayMs,
          reason: 'transient',
          error: err,
        });
        await delayWithSignal(delayMs, signal);
        continue;
      }

      throw err;
    }
  }
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Non-destructively copies an existing Firebase Auth session record from legacy IndexedDB
 * (`firebaseLocalStorageDb`) into `localStorage` so upgrading away from IndexedDB persistence
 * never logs out existing signed-in users.
 *
 * Strictly read-only on IndexedDB, guarded by a short timeout, and never throws.
 */
export async function migrateLegacyIndexedDbAuthUserIfNeeded(params: {
  apiKey: string;
  appName?: string;
  storage: StorageLike | null | undefined;
  indexedDBRef?: IDBFactory | null | undefined;
  timeoutMs?: number;
}): Promise<{ migrated: boolean; key: string; rawValue?: string }> {
  const { apiKey, appName = '[DEFAULT]', storage, indexedDBRef, timeoutMs = 1500 } = params;
  const userKey = `firebase:authUser:${apiKey}:${appName}`;

  if (!apiKey || !storage || !indexedDBRef) {
    return { migrated: false, key: userKey };
  }

  // One attempt per browser: the legacy record is never deleted, so copying it again after the
  // user signs out would sign them back in.
  const doneKey = `waqas:authIdbMigration:${apiKey}:${appName}`;
  try {
    if (storage.getItem(doneKey)) {
      return { migrated: false, key: userKey };
    }
    storage.setItem(doneKey, '1');
    if (storage.getItem(userKey)) {
      return { migrated: false, key: userKey };
    }
  } catch {
    return { migrated: false, key: userKey };
  }

  // If browser exposes indexedDB.databases(), avoid opening/creating an empty firebaseLocalStorageDb.
  try {
    const dbApi = indexedDBRef as IDBFactory & {
      databases?: () => Promise<Array<{ name?: string }>>;
    };
    if (typeof dbApi.databases === 'function') {
      const dbs = await raceWithTimeoutAndSignal(
        dbApi.databases(),
        Math.min(timeoutMs, 800),
        'IDB list timeout'
      );
      if (!dbs.some((entry) => entry?.name === 'firebaseLocalStorageDb')) {
        return { migrated: false, key: userKey };
      }
    }
  } catch {
    // Fall through to bounded open attempt if databases() is unsupported
  }

  return new Promise<{ migrated: boolean; key: string; rawValue?: string }>((resolve) => {
    let settled = false;
    let openedDb: IDBDatabase | null = null;

    const finish = (result: { migrated: boolean; key: string; rawValue?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        openedDb?.close();
      } catch {
        // ignore close failure
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ migrated: false, key: userKey });
    }, timeoutMs);

    try {
      const req = indexedDBRef.open('firebaseLocalStorageDb');
      req.onerror = () => finish({ migrated: false, key: userKey });
      req.onblocked = () => finish({ migrated: false, key: userKey });
      req.onsuccess = () => {
        openedDb = req.result;
        if (!openedDb.objectStoreNames.contains('firebaseLocalStorage')) {
          finish({ migrated: false, key: userKey });
          return;
        }
        try {
          const tx = openedDb.transaction('firebaseLocalStorage', 'readonly');
          const store = tx.objectStore('firebaseLocalStorage');
          const getReq = store.get(userKey);
          getReq.onerror = () => finish({ migrated: false, key: userKey });
          getReq.onsuccess = () => {
            const record = getReq.result as { value?: unknown } | undefined;
            if (!record || !record.value || typeof record.value !== 'object') {
              finish({ migrated: false, key: userKey });
              return;
            }
            try {
              const serialized = JSON.stringify(record.value);
              if (!serialized || serialized === '{}') {
                finish({ migrated: false, key: userKey });
                return;
              }
              if (!storage.getItem(userKey)) {
                storage.setItem(userKey, serialized);
                finish({ migrated: true, key: userKey, rawValue: serialized });
                return;
              }
            } catch {
              // ignore storage write failure
            }
            finish({ migrated: false, key: userKey });
          };
        } catch {
          finish({ migrated: false, key: userKey });
        }
      };
    } catch {
      finish({ migrated: false, key: userKey });
    }
  });
}

export function formatAuthErrorMessage(
  error: unknown,
  options: {
    language?: 'en' | 'ur';
    projectId?: string;
    host?: string;
    context?: 'login' | 'register' | 'google' | 'phone' | 'reset' | 'link' | 'generic';
  } = {}
): string {
  const { language = 'en', projectId = '', host = 'this domain', context = 'generic' } = options;
  const isUr = language === 'ur';
  const code = getAuthErrorCode(error).toLowerCase();
  const rawMessage = getAuthErrorMessage(error);

  if (isAuthDbTimeoutError(error)) {
    return isUr
      ? 'براؤزر اسٹوریج (IndexedDB) میں وقت زیادہ لگ گیا (DB_TIMEOUT)۔ ایپ نے خودکار طور پر محفوظ Local Storage موڈ پر سوئچ کر دیا ہے؛ براہِ کرم دوبارہ کوشش کریں۔ اگر مسئلہ برقرار رہے تو دوسرے کھلے ٹیبز بند کر کے صفحہ ری فریش کریں۔'
      : 'Browser auth storage timed out (DB_TIMEOUT). WAQAS CHAT switched to resilient local storage mode—please try again. If this repeats, close duplicate tabs and refresh the page.';
  }

  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return isUr
        ? 'ای میل یا WAQAS CHAT پاس ورڈ درست نہیں ہے۔'
        : 'Invalid email or WAQAS CHAT password.';
    case 'auth/invalid-email':
      return isUr ? 'براہِ کرم درست ای میل ایڈریس درج کریں۔' : 'Please enter a valid email address.';
    case 'auth/email-already-in-use':
      return isUr
        ? 'اس ای میل پر پہلے سے اکاؤنٹ موجود ہے۔ براہِ کرم سائن ان کریں۔'
        : 'An account already exists with this email address. Please sign in instead.';
    case 'auth/weak-password':
      return isUr
        ? 'پاس ورڈ کم از کم 8 حروف کا ہونا چاہیے۔'
        : 'Password is too weak. Use at least 8 characters with letters and numbers.';
    case 'auth/user-disabled':
      return isUr ? 'یہ اکاؤنٹ معطل کر دیا گیا ہے۔' : 'This account has been disabled.';
    case 'auth/operation-not-allowed':
      return isUr
        ? `یہ سائن ان طریقہ Firebase Console (${projectId || 'current project'}) میں فعال نہیں ہے۔`
        : `This sign-in method is not enabled in Firebase Console (${projectId || 'current project'}) → Authentication → Sign-in method.`;
    case 'auth/unauthorized-domain':
      return isUr
        ? `یہ ڈومین (${host}) Firebase Authorized Domains میں شامل نہیں ہے۔ Firebase Console → Authentication → Settings → Authorized domains میں اسے شامل کریں۔`
        : `This domain (${host}) is not authorized in Firebase Console (${projectId || 'current project'}) → Authentication → Settings → Authorized domains.`;
    case 'auth/popup-blocked':
      return isUr
        ? 'براؤزر نے Google پاپ اپ بلاک کر دیا۔ Pop-ups Allow کریں اور دوبارہ کوشش کریں۔'
        : 'Your browser blocked the sign-in popup. Allow pop-ups for this site and try again.';
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return isUr
        ? 'سائن ان ونڈو مکمل ہونے سے پہلے بند ہو گئی۔ دوبارہ کوشش کریں۔'
        : 'Sign-in window was closed before completing. Please try again.';
    case 'auth/account-exists-with-different-credential':
      return isUr
        ? 'یہ ای میل پہلے سے دوسرے سائن ان طریقے (مثلاً Email/Password) سے رجسٹرڈ ہے۔ وہی طریقہ استعمال کریں۔'
        : 'An account already exists with this email using a different sign-in method. Please sign in with that method.';
    case 'auth/credential-already-in-use':
      return isUr
        ? 'یہ شناخت پہلے سے کسی دوسرے WAQAS CHAT اکاؤنٹ سے منسلک ہے۔'
        : 'This credential is already linked to a different WAQAS CHAT account.';
    case 'auth/too-many-requests':
      return isUr
        ? 'بہت زیادہ کوششیں کی گئی ہیں۔ براہِ کرم کچھ دیر بعد دوبارہ کوشش کریں۔'
        : 'Too many attempts. Please wait a moment before trying again.';
    case 'auth/quota-exceeded':
      return isUr
        ? 'Firebase کی عارضی سروس حد پوری ہو گئی ہے۔ کچھ دیر بعد دوبارہ کوشش کریں۔'
        : 'Firebase service quota temporarily exceeded. Please try again later.';
    case 'auth/invalid-verification-code':
      return isUr
        ? 'OTP کوڈ درست نہیں ہے۔ دوبارہ چیک کر کے درج کریں۔'
        : 'Incorrect OTP code. Please check and try again.';
    case 'auth/code-expired':
      return isUr
        ? 'یہ OTP کوڈ ختم ہو چکا ہے۔ نیا کوڈ منگوائیں۔'
        : 'This OTP code has expired. Please request a new code.';
    case 'auth/invalid-phone-number':
      return isUr
        ? 'درست ملک کے کوڈ کے ساتھ موبائل نمبر درج کریں۔'
        : 'Please enter a valid mobile number including the correct country code.';
    case 'auth/network-request-failed':
      return isUr
        ? 'Firebase Authentication سے رابطہ نہ ہو سکا۔ اپنا انٹرنیٹ چیک کریں اور دوبارہ کوشش کریں۔'
        : 'Network error while contacting Firebase Authentication. Check your internet connection and retry.';
    case 'auth/internal-error':
      return isUr
        ? 'Firebase Authentication میں عارضی داخلی مسئلہ پیش آیا۔ دوبارہ کوشش کریں یا صفحہ ری فریش کریں۔'
        : 'Temporary Firebase Authentication internal error. Please retry or refresh the page.';
    default: {
      if (isRetryableAuthError(error)) {
        return isUr
          ? 'انٹرنیٹ کنکشن سست یا منقطع ہے۔ دوبارہ کوشش کریں۔'
          : 'Network unavailable or too slow. Check your internet connection and retry.';
      }
      if (rawMessage) return rawMessage;
      return isUr
        ? `${context === 'google' ? 'Google سائن ان' : 'تصدیق'} مکمل نہ ہو سکی۔ دوبارہ کوشش کریں۔`
        : 'Authentication failed. Please try again.';
    }
  }
}
