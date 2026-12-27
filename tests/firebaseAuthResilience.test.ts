import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatAuthErrorMessage,
  isAuthDbTimeoutError,
  isRetryableAuthError,
  migrateLegacyIndexedDbAuthUserIfNeeded,
  runAuthWithRetryAndRecovery,
  type StorageLike,
} from '../src/lib/authResilience.ts';

function makeAuthError(code: string, message: string, name = 'FirebaseError'): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.name = name;
  err.code = code;
  return err;
}

function makeMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

function makeMockIndexedDb(options: {
  databases?: Array<{ name?: string }>;
  stores?: string[];
  records?: Record<string, unknown>;
  hangOpen?: boolean;
  failOpen?: boolean;
}): IDBFactory {
  return {
    databases: options.databases ? async () => options.databases! : undefined,
    open(name: string) {
      const req: Record<string, unknown> = {
        result: null,
        onerror: null,
        onblocked: null,
        onsuccess: null,
      };
      if (options.hangOpen) {
        return req as unknown as IDBOpenDBRequest;
      }
      queueMicrotask(() => {
        if (options.failOpen) {
          if (typeof req.onerror === 'function') (req.onerror as () => void)();
          return;
        }
        const storeNames = options.stores ?? ['firebaseLocalStorage'];
        const fakeDb = {
          name,
          objectStoreNames: {
            contains: (s: string) => storeNames.includes(s),
          },
          close() {},
          transaction() {
            return {
              objectStore() {
                return {
                  get(key: string) {
                    const getReq: Record<string, unknown> = {
                      result: options.records?.[key],
                      onerror: null,
                      onsuccess: null,
                    };
                    queueMicrotask(() => {
                      if (typeof getReq.onsuccess === 'function') (getReq.onsuccess as () => void)();
                    });
                    return getReq;
                  },
                };
              },
            };
          },
        };
        req.result = fakeDb;
        if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

test('isAuthDbTimeoutError detects Firebase v13 DB_TIMEOUT and IDB lock errors only', () => {
  assert.equal(
    isAuthDbTimeoutError(
      makeAuthError('auth/internal-error', 'Firebase: An internal AuthError has occurred: DB_TIMEOUT (auth/internal-error).')
    ),
    true
  );
  assert.equal(
    isAuthDbTimeoutError(makeAuthError('auth/internal-error', 'IndexedDB transaction blocked')),
    true
  );
  assert.equal(
    isAuthDbTimeoutError(makeAuthError('', 'Closing connection', 'DatabaseClosedError')),
    true
  );
  assert.equal(
    isAuthDbTimeoutError(makeAuthError('auth/invalid-credential', 'Wrong password')),
    false
  );
  assert.equal(
    isAuthDbTimeoutError(makeAuthError('auth/network-request-failed', 'Network offline')),
    false
  );
});

test('isRetryableAuthError classifies retryable vs non-retryable auth errors', () => {
  assert.equal(isRetryableAuthError(makeAuthError('auth/internal-error', 'DB_TIMEOUT')), true);
  assert.equal(isRetryableAuthError(makeAuthError('auth/network-request-failed', 'Failed')), true);
  assert.equal(isRetryableAuthError(makeAuthError('auth/invalid-credential', 'Invalid')), false);
  assert.equal(isRetryableAuthError(makeAuthError('auth/email-already-in-use', 'Exists')), false);
  assert.equal(isRetryableAuthError(makeAuthError('auth/popup-closed-by-user', 'Closed')), false);
  assert.equal(isRetryableAuthError(makeAuthError('auth/unauthorized-domain', 'Domain')), false);
  assert.equal(isRetryableAuthError(makeAuthError('auth/operation-not-allowed', 'Disabled')), false);
});

test('runAuthWithRetryAndRecovery recovers ONCE from DB_TIMEOUT even when retryOnNetworkFailure is false', async () => {
  let calls = 0;
  let recoveries = 0;
  const result = await runAuthWithRetryAndRecovery(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw makeAuthError(
          'auth/internal-error',
          'Firebase: An internal AuthError has occurred: DB_TIMEOUT (auth/internal-error).'
        );
      }
      return 'signed-in-ok';
    },
    {
      retryOnNetworkFailure: false,
      maxDelayMs: 5,
      onDbTimeoutRecovery: async () => {
        recoveries += 1;
      },
    }
  );
  assert.equal(result, 'signed-in-ok');
  assert.equal(calls, 2);
  assert.equal(recoveries, 1);
});

test('runAuthWithRetryAndRecovery stops after 1 DB_TIMEOUT recovery if error persists', async () => {
  let calls = 0;
  let recoveries = 0;
  await assert.rejects(
    runAuthWithRetryAndRecovery(
      async () => {
        calls += 1;
        throw makeAuthError('auth/internal-error', 'DB_TIMEOUT (auth/internal-error)');
      },
      {
        retryOnNetworkFailure: true,
        maxRetries: 3,
        maxDelayMs: 5,
        onDbTimeoutRecovery: async () => {
          recoveries += 1;
        },
      }
    ),
    /DB_TIMEOUT/
  );
  assert.equal(calls, 2);
  assert.equal(recoveries, 1);
});

test('runAuthWithRetryAndRecovery never retries non-retryable account/credential errors', async () => {
  let calls = 0;
  await assert.rejects(
    runAuthWithRetryAndRecovery(
      async () => {
        calls += 1;
        throw makeAuthError('auth/email-already-in-use', 'Already exists');
      },
      { retryOnNetworkFailure: true, maxRetries: 3, baseDelayMs: 1 }
    ),
    /Already exists/
  );
  assert.equal(calls, 1);
});

test('runAuthWithRetryAndRecovery retries transient network failures with exponential backoff when enabled', async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await runAuthWithRetryAndRecovery(
    async () => {
      calls += 1;
      if (calls < 3) {
        throw makeAuthError('auth/network-request-failed', 'Network request failed');
      }
      return 'recovered';
    },
    {
      retryOnNetworkFailure: true,
      maxRetries: 2,
      baseDelayMs: 5,
      maxDelayMs: 50,
      onRetry: (info) => delays.push(info.delayMs),
    }
  );
  assert.equal(result, 'recovered');
  assert.equal(calls, 3);
  assert.deepEqual(delays, [5, 10]);
});

test('runAuthWithRetryAndRecovery does not retry network failures when retryOnNetworkFailure is false', async () => {
  let calls = 0;
  await assert.rejects(
    runAuthWithRetryAndRecovery(
      async () => {
        calls += 1;
        throw makeAuthError('auth/network-request-failed', 'Network request failed');
      },
      { retryOnNetworkFailure: false, maxRetries: 3, baseDelayMs: 1 }
    ),
    /Network request failed/
  );
  assert.equal(calls, 1);
});

test('runAuthWithRetryAndRecovery cancels cleanly via AbortSignal and times out hung promises', async () => {
  const controller = new AbortController();
  const pending = runAuthWithRetryAndRecovery(
    () => new Promise<string>(() => {}),
    { signal: controller.signal, timeoutMs: 5000 }
  );
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, (err: unknown) => err instanceof Error && err.name === 'AuthCancelledError');

  await assert.rejects(
    runAuthWithRetryAndRecovery(
      () => new Promise<string>(() => {}),
      { timeoutMs: 25, retryOnNetworkFailure: false, timeoutMessage: 'Custom timeout hit' }
    ),
    /Custom timeout hit/
  );
});

test('migrateLegacyIndexedDbAuthUserIfNeeded preserves existing localStorage and migrates safely', async () => {
  const key = 'firebase:authUser:TEST_KEY:[DEFAULT]';

  // Already in localStorage -> skip without touching IndexedDB
  const existing = makeMemoryStorage({ [key]: '{"uid":"existing"}' });
  const skipResult = await migrateLegacyIndexedDbAuthUserIfNeeded({
    apiKey: 'TEST_KEY',
    storage: existing,
    indexedDBRef: makeMockIndexedDb({ hangOpen: true }),
    timeoutMs: 100,
  });
  assert.equal(skipResult.migrated, false);
  assert.equal(existing.getItem(key), '{"uid":"existing"}');

  // Legacy IndexedDB session present -> copy non-destructively into localStorage
  const target = makeMemoryStorage();
  const migrateResult = await migrateLegacyIndexedDbAuthUserIfNeeded({
    apiKey: 'TEST_KEY',
    storage: target,
    indexedDBRef: makeMockIndexedDb({
      databases: [{ name: 'firebaseLocalStorageDb' }],
      records: { [key]: { value: { uid: 'legacy-123', email: 'user@example.com' } } },
    }),
    timeoutMs: 200,
  });
  assert.equal(migrateResult.migrated, true);
  assert.equal(target.getItem(key), '{"uid":"legacy-123","email":"user@example.com"}');

  // Hung IndexedDB open -> resolves gracefully on timeout
  const hungTarget = makeMemoryStorage();
  const hungResult = await migrateLegacyIndexedDbAuthUserIfNeeded({
    apiKey: 'TEST_KEY',
    storage: hungTarget,
    indexedDBRef: makeMockIndexedDb({ hangOpen: true }),
    timeoutMs: 30,
  });
  assert.equal(hungResult.migrated, false);
  assert.equal(hungTarget.getItem(key), null);
});

test('legacy IndexedDB session is not restored again after sign-out', async () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  };
  data.set('firebase:authUser:key:[DEFAULT]', '{"uid":"u1"}');
  await migrateLegacyIndexedDbAuthUserIfNeeded({ apiKey: 'key', storage, indexedDBRef: {} as IDBFactory });

  data.delete('firebase:authUser:key:[DEFAULT]'); // sign-out
  let opened = false;
  const indexedDBRef = { open: () => ((opened = true), {}) } as unknown as IDBFactory;
  const again = await migrateLegacyIndexedDbAuthUserIfNeeded({ apiKey: 'key', storage, indexedDBRef });
  assert.equal(again.migrated, false);
  assert.equal(opened, false);
});

test('formatAuthErrorMessage returns clear localized messages for EN and UR', () => {
  const dbErr = makeAuthError(
    'auth/internal-error',
    'Firebase: An internal AuthError has occurred: DB_TIMEOUT (auth/internal-error).'
  );
  assert.match(formatAuthErrorMessage(dbErr, { language: 'en' }), /DB_TIMEOUT/);
  assert.match(formatAuthErrorMessage(dbErr, { language: 'ur' }), /DB_TIMEOUT/);

  const domainErr = makeAuthError('auth/unauthorized-domain', 'Domain not allowed');
  assert.match(
    formatAuthErrorMessage(domainErr, { language: 'en', host: 'app.example.com', projectId: 'proj-1' }),
    /app\.example\.com/
  );
  assert.match(
    formatAuthErrorMessage(domainErr, { language: 'ur', host: 'app.example.com', projectId: 'proj-1' }),
    /Authorized Domains/
  );

  assert.match(
    formatAuthErrorMessage(makeAuthError('auth/invalid-credential', 'bad'), { language: 'ur' }),
    /پاس ورڈ درست نہیں/
  );
  assert.match(
    formatAuthErrorMessage(makeAuthError('auth/operation-not-allowed', 'off'), {
      language: 'en',
      projectId: 'proj-1',
    }),
    /proj-1/
  );
  assert.match(
    formatAuthErrorMessage(makeAuthError('auth/network-request-failed', 'down'), { language: 'ur' }),
    /انٹرنیٹ/
  );
});
