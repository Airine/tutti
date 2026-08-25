import assert from "node:assert/strict";
import test from "node:test";
import {
  createEnterpriseOIDCSession,
  type EnterpriseOIDCTokenClient,
  type SecureDesktopCredentialStore,
  type VerifiedEnterpriseOIDCTokenResult
} from "./oidc.ts";
import {
  createTestEnterpriseOIDCSession,
  type TestEnterpriseOIDCTokenClient
} from "./oidcTestSession.ts";
import {
  createStoredRefreshCredentialContext,
  encodeStoredRefreshCredential
} from "./oidcCredentialBinding.ts";
import { createSafeStorageCredentialStore } from "./secureCredentialStore.ts";

const oidcConfig = {
  authorizationEndpoint: "https://id.example.test/oauth2/authorize",
  clientId: "tutti-enterprise-desktop",
  credentialKey: "enterprise-oidc",
  redirectUri: "tutti-enterprise://oidc/callback",
  scopes: ["openid", "profile", "offline_access"]
} as const;
const tokenClientCredentialContext = {
  clientId: oidcConfig.clientId,
  issuer: "https://id.example.test/",
  revocationEndpoint: "https://id.example.test/oauth2/revoke",
  tokenEndpoint: "https://id.example.test/oauth2/token"
} as const;

const credentialContext = createStoredRefreshCredentialContext({
  ...tokenClientCredentialContext,
  credentialKey: oidcConfig.credentialKey
});
const credentialStorageKey = credentialContext.storageKey;

class MemoryCredentialStore implements SecureDesktopCredentialStore {
  readonly values = new Map<string, string>();

  async deleteRefreshCredential(key: string): Promise<void> {
    this.values.delete(key);
  }

  async loadRefreshCredential(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async saveRefreshCredential(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }
}

function validTokens(
  overrides: Partial<VerifiedEnterpriseOIDCTokenResult> = {}
): VerifiedEnterpriseOIDCTokenResult {
  return {
    accessToken: "short-access-token",
    expiresAtUnixMs: 1_700_000_060_000,
    refreshCredential: "rotating-refresh-credential",
    subject: "oidc-subject-1",
    ...overrides
  };
}

function storedRefreshCredential(
  refreshCredential: string,
  subject = "oidc-subject-1"
): string {
  return encodeStoredRefreshCredential({
    contextHash: credentialContext.contextHash,
    refreshCredential,
    subject,
    version: 2
  });
}

async function rejectedError(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  assert.fail("operation unexpectedly succeeded");
}

async function withTestTimeout<T>(
  operation: Promise<T>,
  timeoutMs = 250
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(
      () => reject(new Error("test operation timed out")),
      timeoutMs
    );
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

test("enterprise OIDC performs S256 PKCE and persists a versioned refresh subject binding", async () => {
  const opened: string[] = [];
  const exchanges: unknown[] = [];
  const store = new MemoryCredentialStore();
  let randomCall = 0;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: {
      async openAuthorizationUrl(url) {
        opened.push(url);
      }
    },
    config: oidcConfig,
    credentialStore: store,
    now: () => 1_700_000_000_000,
    randomBytes(size) {
      randomCall += 1;
      return new Uint8Array(size).fill(randomCall);
    },
    tokenClient: {
      async exchangeAuthorizationCode(input) {
        exchanges.push(input);
        return validTokens();
      },
      async refresh() {
        throw new Error("not used");
      }
    }
  });

  const authorizationUrl = new URL(await session.beginAuthentication());
  assert.equal(session.callbackProtocolScheme, "tutti-enterprise");
  assert.deepEqual(opened, [authorizationUrl.toString()]);
  assert.equal(authorizationUrl.searchParams.get("response_type"), "code");
  assert.equal(
    authorizationUrl.searchParams.get("code_challenge_method"),
    "S256"
  );
  assert.equal(
    authorizationUrl.searchParams.get("scope"),
    "openid profile offline_access"
  );
  assert.notEqual(authorizationUrl.searchParams.get("code_challenge"), null);

  const state = authorizationUrl.searchParams.get("state");
  const subject = await session.completeCallback(
    `${oidcConfig.redirectUri}?code=authorization-code&state=${encodeURIComponent(state ?? "")}`
  );
  assert.equal(subject, "oidc-subject-1");
  assert.equal(session.getAccessToken(), "short-access-token");
  assert.equal(session.getSubject(), "oidc-subject-1");
  assert.equal(
    store.values.get(credentialStorageKey),
    storedRefreshCredential("rotating-refresh-credential")
  );
  assert.equal(
    [...store.values.values()].includes("short-access-token"),
    false
  );
  assert.equal(exchanges.length, 1);
  assert.equal(
    (exchanges[0] as { expectedNonce: string }).expectedNonce,
    authorizationUrl.searchParams.get("nonce")
  );
  assert.notEqual(
    (exchanges[0] as { codeVerifier: string }).codeVerifier,
    authorizationUrl.searchParams.get("code_challenge")
  );
});

test("enterprise OIDC rejects callback state before token exchange and consumes the request", async () => {
  let exchanges = 0;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: new MemoryCredentialStore(),
    randomBytes: (size) => new Uint8Array(size).fill(7),
    tokenClient: {
      async exchangeAuthorizationCode() {
        exchanges += 1;
        return validTokens();
      },
      async refresh() {
        return validTokens();
      }
    }
  });
  await session.beginAuthentication();
  await assert.rejects(
    session.completeCallback(`${oidcConfig.redirectUri}?code=code&state=wrong`),
    /state does not match/u
  );
  await assert.rejects(
    session.completeCallback(`${oidcConfig.redirectUri}?code=code&state=wrong`),
    /no pending authorization/u
  );
  assert.equal(exchanges, 0);
});

test("enterprise OIDC rejects duplicate callback parameters", async () => {
  let exchanges = 0;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: new MemoryCredentialStore(),
    randomBytes: (size) => new Uint8Array(size).fill(8),
    tokenClient: {
      async exchangeAuthorizationCode() {
        exchanges += 1;
        return validTokens();
      },
      async refresh() {
        return validTokens();
      }
    }
  });
  const authorization = new URL(await session.beginAuthentication());
  const state = authorization.searchParams.get("state");
  await assert.rejects(
    session.completeCallback(
      `${oidcConfig.redirectUri}?code=one&code=two&state=${state}&state=${state}`
    ),
    /callback URL is invalid/u
  );
  assert.equal(exchanges, 0);
});

test("enterprise OIDC clears pending state when opening the browser fails", async () => {
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: {
      async openAuthorizationUrl() {
        throw new Error("browser unavailable");
      }
    },
    config: oidcConfig,
    credentialStore: new MemoryCredentialStore(),
    tokenClient: {
      async exchangeAuthorizationCode() {
        return validTokens();
      },
      async refresh() {
        return validTokens();
      }
    }
  });
  await assert.rejects(
    session.beginAuthentication(),
    /authorization browser failed/u
  );
  await assert.rejects(
    session.completeCallback(`${oidcConfig.redirectUri}?code=code&state=state`),
    /no pending authorization/u
  );
});

test("enterprise OIDC rejects overlapping authorization requests", async () => {
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: new MemoryCredentialStore(),
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        return validTokens();
      },
      async refresh() {
        return validTokens();
      }
    }
  });

  const authorization = new URL(await session.beginAuthentication());
  await assert.rejects(
    session.beginAuthentication(),
    /authorization request is already pending/u
  );
  await session.completeCallback(
    `${oidcConfig.redirectUri}?code=authorization-code&state=${authorization.searchParams.get("state")}`
  );
  assert.equal(session.getAccessToken(), "short-access-token");
});

test("enterprise OIDC restores, rotates, expires, and revokes secure refresh credentials", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  const refreshes: string[] = [];
  const refreshSubjects: string[] = [];
  const revocations: string[] = [];
  let now = 1_700_000_000_000;
  const tokenClient: TestEnterpriseOIDCTokenClient = {
    async exchangeAuthorizationCode() {
      throw new Error("not used");
    },
    async refresh(input) {
      refreshes.push(input.refreshCredential);
      refreshSubjects.push(input.expectedSubject);
      return validTokens({
        accessToken: "restored-access",
        expiresAtUnixMs: now + 1_000,
        refreshCredential: "new-refresh"
      });
    },
    async revoke(input) {
      revocations.push(input.refreshCredential);
    }
  };
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    tokenClient
  });

  assert.equal(await session.restore(), true);
  assert.deepEqual(refreshes, ["old-refresh"]);
  assert.deepEqual(refreshSubjects, ["oidc-subject-1"]);
  assert.equal(
    store.values.get(credentialStorageKey),
    storedRefreshCredential("new-refresh")
  );
  assert.equal(session.getAccessToken(), "restored-access");
  now += 1_001;
  assert.equal(session.getAccessToken(), null);

  await session.logout();
  assert.equal(store.values.has(credentialStorageKey), false);
  assert.deepEqual(revocations, ["new-refresh"]);
});

test("enterprise OIDC refreshes expired access tokens once and rotates credentials", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  let refreshes = 0;
  let releaseRefresh!: () => void;
  const refreshWait = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshes += 1;
        await refreshWait;
        return validTokens({
          accessToken: "refreshed-access",
          refreshCredential: "rotated-refresh"
        });
      }
    }
  });

  const first = session.getValidAccessToken();
  const second = session.getValidAccessToken();
  releaseRefresh();
  assert.deepEqual(await Promise.all([first, second]), [
    "refreshed-access",
    "refreshed-access"
  ]);
  assert.equal(refreshes, 1);
  assert.equal(
    store.values.get(credentialStorageKey),
    storedRefreshCredential("rotated-refresh")
  );
});

test("enterprise OIDC deletes unusable refresh credentials", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("revoked-refresh")
  );
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        throw new Error("refresh rejected");
      }
    }
  });

  await assert.rejects(
    session.getValidAccessToken(),
    /credential refresh failed/u
  );
  assert.equal(store.values.has(credentialStorageKey), false);
  assert.equal(session.getAccessToken(), null);
});

test("enterprise OIDC invalidates synchronously before logout revocation", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  let releaseRevocation!: () => void;
  const revocationWait = new Promise<void>((resolve) => {
    releaseRevocation = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        return validTokens({ refreshCredential: "rotated-refresh" });
      },
      async revoke() {
        await revocationWait;
      }
    }
  });
  assert.equal(await session.restore(), true);
  const invalidations: string[] = [];
  let cleanupObservedDuringInvalidation: Promise<void> | undefined;
  session.subscribeAuthorizationInvalidation((reason) => {
    invalidations.push(reason);
    cleanupObservedDuringInvalidation = session.waitForAuthorizationCleanup();
  });

  const logout = session.logout();
  assert.deepEqual(invalidations, ["logout"]);
  assert.equal(session.getAccessToken(), null);

  const replayed: string[] = [];
  session.subscribeAuthorizationInvalidation((reason) => {
    replayed.push(reason);
  });
  assert.deepEqual(replayed, ["logout"]);
  assert.ok(cleanupObservedDuringInvalidation);
  let cleanupFinished = false;
  void cleanupObservedDuringInvalidation.then(() => {
    cleanupFinished = true;
  });
  await Promise.resolve();
  assert.equal(cleanupFinished, false);
  releaseRevocation();
  await logout;
  await cleanupObservedDuringInvalidation;
  assert.equal(cleanupFinished, true);
});

test("enterprise OIDC attempts revocation even when local logout deletion fails", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: {
      async deleteRefreshCredential() {
        throw new Error("credential deletion failed");
      },
      async deleteOtherRefreshCredentials() {
        throw new Error("credential purge failed");
      },
      loadRefreshCredential: (key) => store.loadRefreshCredential(key),
      saveRefreshCredential: (key, value) =>
        store.saveRefreshCredential(key, value)
    },
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        throw new Error("not used");
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });

  await assert.rejects(session.logout(), /logout cleanup failed/u);
  await session.waitForAuthorizationCleanup();
  assert.deepEqual(revocations, ["old-refresh"]);
  await assert.rejects(
    session.beginAuthentication(),
    /logout cleanup failed; restart is required/u
  );
});

test("enterprise OIDC snapshots the source credential before logout deletion", async () => {
  const values = new Map<string, string>([
    [credentialStorageKey, storedRefreshCredential("old-refresh")]
  ]);
  let signalLoadStarted!: () => void;
  let releaseLoad!: () => void;
  const loadStarted = new Promise<void>((resolve) => {
    signalLoadStarted = resolve;
  });
  const loadWait = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: {
      async deleteRefreshCredential(key) {
        values.delete(key);
      },
      async loadRefreshCredential(key) {
        const snapshot = values.get(key) ?? null;
        if (key === credentialStorageKey) {
          signalLoadStarted();
          await loadWait;
        }
        return snapshot;
      },
      async saveRefreshCredential(key, value) {
        values.set(key, value);
      }
    },
    refreshTimeoutMs: 100,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        throw new Error("not used");
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });

  const logout = session.logout();
  await loadStarted;
  assert.equal(session.logout(), logout);
  assert.equal(values.has(credentialStorageKey), true);
  releaseLoad();
  await logout;

  assert.deepEqual(revocations, ["old-refresh"]);
  assert.equal(values.has(credentialStorageKey), false);
});

test("enterprise OIDC fences a late logout snapshot from newer credential state", async () => {
  const values = new Map<string, string>([
    [credentialStorageKey, storedRefreshCredential("old-refresh")]
  ]);
  let loadCalls = 0;
  let browserCalls = 0;
  let signalFirstLoadStarted!: () => void;
  let releaseFirstLoad!: () => void;
  const firstLoadStarted = new Promise<void>((resolve) => {
    signalFirstLoadStarted = resolve;
  });
  const firstLoadWait = new Promise<void>((resolve) => {
    releaseFirstLoad = resolve;
  });
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: {
      async openAuthorizationUrl() {
        browserCalls += 1;
      }
    },
    config: oidcConfig,
    credentialStore: {
      async deleteRefreshCredential(key) {
        values.delete(key);
      },
      async loadRefreshCredential(key) {
        if (key !== credentialStorageKey) {
          return values.get(key) ?? null;
        }
        loadCalls += 1;
        if (loadCalls === 1) {
          signalFirstLoadStarted();
          await firstLoadWait;
        }
        return values.get(key) ?? null;
      },
      async saveRefreshCredential(key, value) {
        values.set(key, value);
      }
    },
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        throw new Error("not used");
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });

  const failedLogout = session.logout();
  await firstLoadStarted;
  await assert.rejects(failedLogout, /logout cleanup failed/u);
  await assert.rejects(
    session.beginAuthentication(),
    /logout cleanup failed; restart is required/u
  );
  assert.equal(browserCalls, 0);

  await session.logout();
  values.set(credentialStorageKey, storedRefreshCredential("newer-refresh"));
  releaseFirstLoad();
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(revocations, []);
  assert.equal(
    values.get(credentialStorageKey),
    storedRefreshCredential("newer-refresh")
  );
});

test("enterprise OIDC bounds cleanup waits for a hung interactive credential load", async () => {
  let signalLoadStarted!: () => void;
  const loadStarted = new Promise<void>((resolve) => {
    signalLoadStarted = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: {
      async deleteRefreshCredential() {},
      loadRefreshCredential() {
        signalLoadStarted();
        return new Promise<never>(() => undefined);
      },
      async saveRefreshCredential() {}
    },
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        throw new Error("not used");
      }
    }
  });

  const begin = session.beginAuthentication();
  void begin.catch(() => undefined);
  await loadStarted;
  await assert.rejects(session.logout(), /logout cleanup failed/u);
  await assert.rejects(
    session.beginAuthentication(),
    /logout cleanup failed; restart is required/u
  );

  const cleanupError = await withTestTimeout(
    rejectedError(session.waitForAuthorizationCleanup())
  );
  assert.equal(
    (cleanupError as Error).message,
    "OIDC authorization cleanup failed."
  );
});

test("enterprise OIDC invalidates an active session when refresh fails", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  let now = 1_700_000_000_000;
  let refreshes = 0;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshes += 1;
        if (refreshes === 1) {
          return validTokens({
            expiresAtUnixMs: now + 1_000,
            refreshCredential: "rotated-refresh"
          });
        }
        throw new Error("refresh rejected");
      }
    }
  });
  assert.equal(await session.restore(), true);
  const invalidations: string[] = [];
  session.subscribeAuthorizationInvalidation((reason) => {
    invalidations.push(reason);
  });

  now += 1_001;
  await assert.rejects(
    session.getValidAccessToken(),
    /credential refresh failed/u
  );
  assert.deepEqual(invalidations, ["credential_refresh_failed"]);
  assert.equal(store.values.has(credentialStorageKey), false);
});

test("enterprise OIDC invalidates before deferred refresh revocation and deletion", async () => {
  const values = new Map<string, string>();
  values.set(credentialStorageKey, storedRefreshCredential("initial-refresh"));
  let deferDeletion = false;
  let releaseDeletion!: () => void;
  let releaseRevocation!: () => void;
  let signalDeletionStarted!: () => void;
  let signalRevocationStarted!: () => void;
  const deletionStarted = new Promise<void>((resolve) => {
    signalDeletionStarted = resolve;
  });
  const deletionWait = new Promise<void>((resolve) => {
    releaseDeletion = resolve;
  });
  const revocationStarted = new Promise<void>((resolve) => {
    signalRevocationStarted = resolve;
  });
  const revocationWait = new Promise<void>((resolve) => {
    releaseRevocation = resolve;
  });
  const store: SecureDesktopCredentialStore = {
    async deleteRefreshCredential(key) {
      if (deferDeletion && key === credentialStorageKey) {
        signalDeletionStarted();
        await deletionWait;
      }
      values.delete(key);
    },
    async loadRefreshCredential(key) {
      return values.get(key) ?? null;
    },
    async saveRefreshCredential(key, value) {
      values.set(key, value);
    }
  };
  let now = 1_700_000_000_000;
  let refreshes = 0;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshes += 1;
        if (refreshes === 1) {
          return validTokens({
            expiresAtUnixMs: now + 1_000,
            refreshCredential: "active-refresh"
          });
        }
        throw new Error("CANARY_REFRESH_PROVIDER_FAILURE");
      },
      async revoke(input) {
        if (input.refreshCredential === "active-refresh") {
          signalRevocationStarted();
          await revocationWait;
        }
      }
    }
  });
  assert.equal(await session.restore(), true);
  const invalidations: string[] = [];
  session.subscribeAuthorizationInvalidation((reason) => {
    invalidations.push(reason);
  });

  deferDeletion = true;
  now += 1_001;
  const refresh = session.getValidAccessToken();
  await revocationStarted;
  assert.deepEqual(invalidations, ["credential_refresh_failed"]);
  assert.equal(session.getAccessToken(), null);

  releaseRevocation();
  await deletionStarted;
  assert.deepEqual(invalidations, ["credential_refresh_failed"]);
  let refreshSettled = false;
  void refresh.then(
    () => {
      refreshSettled = true;
    },
    () => {
      refreshSettled = true;
    }
  );
  await Promise.resolve();
  assert.equal(refreshSettled, false);

  releaseDeletion();
  const error = await rejectedError(refresh);
  await session.waitForAuthorizationCleanup();
  assert.doesNotMatch(String(error), /CANARY_REFRESH_PROVIDER_FAILURE/u);
  assert.equal(values.has(credentialStorageKey), false);
});

test("enterprise OIDC coalesces concurrent refresh and logout family revocation", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("initial-refresh")
  );
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  let revocationAttempts = 0;
  let signalRevocationStarted!: () => void;
  let releaseRevocation!: () => void;
  const revocationStarted = new Promise<void>((resolve) => {
    signalRevocationStarted = resolve;
  });
  const revocationWait = new Promise<void>((resolve) => {
    releaseRevocation = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return validTokens({
            expiresAtUnixMs: now + 1_000,
            refreshCredential: "active-refresh"
          });
        }
        throw new Error("refresh rejected");
      },
      async revoke() {
        revocationAttempts += 1;
        signalRevocationStarted();
        await revocationWait;
      }
    }
  });
  assert.equal(await session.restore(), true);
  now += 1_001;

  const refresh = session.getValidAccessToken();
  await revocationStarted;
  const logout = session.logout();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(revocationAttempts, 1);

  releaseRevocation();
  await assert.rejects(refresh, /credential refresh failed/u);
  await logout;
  assert.equal(revocationAttempts, 1);
  assert.equal(store.values.has(credentialStorageKey), false);
});

test("enterprise OIDC bounds an injected refresh and cleans up its late rotated credential", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("initial-refresh")
  );
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  let lateSignal: AbortSignal | undefined;
  let releaseLateRefresh!: () => void;
  let signalLateRefreshStarted!: () => void;
  const lateRefreshStarted = new Promise<void>((resolve) => {
    signalLateRefreshStarted = resolve;
  });
  const lateRefreshWait = new Promise<void>((resolve) => {
    releaseLateRefresh = resolve;
  });
  const revocations: string[] = [];
  let browserCalls = 0;
  let signalLateRotatedRevoked!: () => void;
  const lateRotatedRevoked = new Promise<void>((resolve) => {
    signalLateRotatedRevoked = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: {
      async openAuthorizationUrl() {
        browserCalls += 1;
      }
    },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh(input) {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return validTokens({
            expiresAtUnixMs: now + 1_000,
            refreshCredential: "active-refresh"
          });
        }
        lateSignal = input.signal;
        signalLateRefreshStarted();
        await lateRefreshWait;
        return validTokens({
          accessToken: "CANARY_LATE_ACCESS_TOKEN",
          refreshCredential: "late-rotated-refresh"
        });
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
        if (input.refreshCredential === "late-rotated-refresh") {
          signalLateRotatedRevoked();
        }
      }
    }
  });
  assert.equal(await session.restore(), true);
  const invalidations: string[] = [];
  session.subscribeAuthorizationInvalidation((reason) => {
    invalidations.push(reason);
  });

  now += 1_001;
  const refresh = session.getValidAccessToken();
  await lateRefreshStarted;
  const error = await rejectedError(refresh);

  assert.match(String(error), /credential refresh timed out/u);
  assert.doesNotMatch(String(error), /CANARY_LATE_ACCESS_TOKEN/u);
  assert.deepEqual(invalidations, ["credential_refresh_failed"]);
  assert.equal(lateSignal?.aborted, true);
  assert.equal(session.getAccessToken(), null);
  await assert.rejects(
    session.getValidAccessToken(),
    /restart is required before authentication/u
  );
  await assert.rejects(
    session.restore(),
    /restart is required before authentication/u
  );
  await assert.rejects(
    session.beginAuthentication(),
    /restart is required before authentication/u
  );
  assert.equal(refreshCalls, 2);
  assert.equal(browserCalls, 0);

  await session.waitForAuthorizationCleanup();
  assert.deepEqual(revocations, ["active-refresh"]);
  assert.equal(store.values.has(credentialStorageKey), false);

  releaseLateRefresh();
  await lateRotatedRevoked;
  assert.deepEqual(revocations, ["active-refresh", "late-rotated-refresh"]);
  assert.equal(store.values.has(credentialStorageKey), false);
  assert.equal(session.getAccessToken(), null);
});

test("enterprise OIDC independently deletes storage while an aborted load unwinds", async () => {
  const values = new Map<string, string>();
  values.set(
    credentialStorageKey,
    Buffer.from(storedRefreshCredential("initial-refresh")).toString("base64")
  );
  let deferLoad = false;
  const lateLoadSignals: Array<AbortSignal | undefined> = [];
  let releaseLateLoad!: () => void;
  let signalLateLoadStarted!: () => void;
  const lateLoadStarted = new Promise<void>((resolve) => {
    signalLateLoadStarted = resolve;
  });
  const lateLoadWait = new Promise<void>((resolve) => {
    releaseLateLoad = resolve;
  });
  let loadCalls = 0;
  const defaultStore = createSafeStorageCredentialStore({
    persistence: {
      async delete(key) {
        values.delete(key);
      },
      async read(key) {
        loadCalls += 1;
        const value = values.get(key) ?? null;
        if (deferLoad && key === credentialStorageKey) {
          signalLateLoadStarted();
          await lateLoadWait;
        }
        return value;
      },
      async write(key, encryptedBase64) {
        values.set(key, encryptedBase64);
      }
    },
    safeStorage: {
      decryptString: (encrypted) => encrypted.toString("utf8"),
      encryptString: (plainText) => Buffer.from(plainText, "utf8"),
      isEncryptionAvailable: () => true
    }
  });
  const store: SecureDesktopCredentialStore = {
    deleteRefreshCredential: (key, signal) =>
      defaultStore.deleteRefreshCredential(key, signal),
    async loadRefreshCredential(key, signal) {
      if (deferLoad && key === credentialStorageKey) {
        lateLoadSignals.push(signal);
      }
      return defaultStore.loadRefreshCredential(key, signal);
    },
    saveRefreshCredential: (key, value, signal) =>
      defaultStore.saveRefreshCredential(key, value, signal)
  };
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshCalls += 1;
        return validTokens({
          expiresAtUnixMs: now + 1_000,
          refreshCredential: "active-refresh"
        });
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });
  assert.equal(await session.restore(), true);
  deferLoad = true;
  now += 1_001;

  const refresh = session.getValidAccessToken();
  await lateLoadStarted;
  await assert.rejects(refresh, /credential refresh timed out/u);
  assert.equal(lateLoadSignals[0]?.aborted, true);
  assert.equal(lateLoadSignals.includes(undefined), true);
  assert.equal(refreshCalls, 1);
  assert.equal(values.has(credentialStorageKey), false);

  let cleanupSettled = false;
  const cleanup = session.waitForAuthorizationCleanup().then(() => {
    cleanupSettled = true;
  });
  await Promise.resolve();
  assert.equal(cleanupSettled, false);

  releaseLateLoad();
  await cleanup;
  assert.equal(refreshCalls, 1);
  assert.equal(loadCalls >= 3, true);
  assert.deepEqual(revocations, ["active-refresh"]);
  assert.equal(values.has(credentialStorageKey), false);
});

test("enterprise OIDC compensates a secure-store save that completes after the refresh deadline", async () => {
  const values = new Map<string, string>();
  values.set(credentialStorageKey, storedRefreshCredential("initial-refresh"));
  let deferSave = false;
  let lateSaveSignal: AbortSignal | undefined;
  let releaseLateSave!: () => void;
  let signalLateSaveStarted!: () => void;
  const lateSaveStarted = new Promise<void>((resolve) => {
    signalLateSaveStarted = resolve;
  });
  const lateSaveWait = new Promise<void>((resolve) => {
    releaseLateSave = resolve;
  });
  const store: SecureDesktopCredentialStore = {
    async deleteRefreshCredential(key) {
      values.delete(key);
    },
    async loadRefreshCredential(key) {
      return values.get(key) ?? null;
    },
    async saveRefreshCredential(key, value, signal) {
      if (deferSave && key === credentialStorageKey) {
        lateSaveSignal = signal;
        signalLateSaveStarted();
        await lateSaveWait;
      }
      values.set(key, value);
    }
  };
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  const revocations: string[] = [];
  let signalLateRotatedRevoked!: () => void;
  const lateRotatedRevoked = new Promise<void>((resolve) => {
    signalLateRotatedRevoked = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshCalls += 1;
        return validTokens({
          accessToken: `refreshed-access-${refreshCalls}`,
          expiresAtUnixMs: now + 1_000,
          refreshCredential:
            refreshCalls === 1 ? "active-refresh" : "late-rotated-refresh"
        });
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
        if (input.refreshCredential === "late-rotated-refresh") {
          signalLateRotatedRevoked();
        }
      }
    }
  });
  assert.equal(await session.restore(), true);
  deferSave = true;
  now += 1_001;

  const refresh = session.getValidAccessToken();
  await lateSaveStarted;
  await assert.rejects(refresh, /credential refresh timed out/u);
  assert.equal(lateSaveSignal?.aborted, true);
  assert.equal(session.getAccessToken(), null);

  const cleanup = session.waitForAuthorizationCleanup();
  assert.deepEqual(revocations, ["active-refresh"]);
  assert.equal(values.has(credentialStorageKey), false);

  releaseLateSave();
  await cleanup;
  await lateRotatedRevoked;
  assert.deepEqual(revocations, ["active-refresh", "late-rotated-refresh"]);
  assert.equal(values.has(credentialStorageKey), false);
});

test("enterprise OIDC fails cleanup and quarantines a credential save that never settles", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("initial-refresh")
  );
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  let hangSaves = false;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: {
      deleteRefreshCredential: (key) => store.deleteRefreshCredential(key),
      loadRefreshCredential: (key) => store.loadRefreshCredential(key),
      saveRefreshCredential(key, value) {
        if (hangSaves && key === credentialStorageKey) {
          return new Promise<never>(() => undefined);
        }
        return store.saveRefreshCredential(key, value);
      }
    },
    now: () => now,
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshCalls += 1;
        return validTokens({
          expiresAtUnixMs: now + 1_000,
          refreshCredential:
            refreshCalls === 1 ? "active-refresh" : "blocked-refresh"
        });
      }
    }
  });
  assert.equal(await session.restore(), true);
  hangSaves = true;
  now += 1_001;

  await assert.rejects(
    session.getValidAccessToken(),
    /credential refresh timed out/u
  );
  const cleanupError = await withTestTimeout(
    rejectedError(session.waitForAuthorizationCleanup())
  );
  assert.equal(
    (cleanupError as Error).message,
    "OIDC authorization cleanup failed."
  );
  assert.equal(store.values.has(credentialStorageKey), false);
  await assert.rejects(
    session.beginAuthentication(),
    /restart is required before authentication/u
  );
});

test("enterprise OIDC cleanup completes when an injected refresh never settles", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("initial-refresh")
  );
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  let hangingSignal: AbortSignal | undefined;
  let browserCalls = 0;
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: {
      async openAuthorizationUrl() {
        browserCalls += 1;
      }
    },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh(input) {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return validTokens({
            expiresAtUnixMs: now + 1_000,
            refreshCredential: "active-refresh"
          });
        }
        hangingSignal = input.signal;
        return new Promise<never>(() => undefined);
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });
  assert.equal(await session.restore(), true);
  const invalidations: string[] = [];
  session.subscribeAuthorizationInvalidation((reason) => {
    invalidations.push(reason);
  });

  now += 1_001;
  const error = await withTestTimeout(
    rejectedError(session.getValidAccessToken())
  );
  assert.equal((error as Error).name, "EnterpriseOIDCSessionError");
  assert.equal((error as Error).message, "OIDC credential refresh timed out.");
  assert.deepEqual(invalidations, ["credential_refresh_failed"]);
  assert.equal(hangingSignal?.aborted, true);
  assert.equal(session.getAccessToken(), null);

  await withTestTimeout(session.waitForAuthorizationCleanup());
  assert.deepEqual(revocations, ["active-refresh"]);
  assert.equal(store.values.has(credentialStorageKey), false);
  for (const operation of [
    () => session.getValidAccessToken(),
    () => session.restore(),
    () => session.beginAuthentication()
  ]) {
    await assert.rejects(
      operation(),
      /refresh timed out; restart is required before authentication/u
    );
  }
  assert.equal(refreshCalls, 2);
  assert.equal(browserCalls, 0);
});

test("enterprise OIDC reports fixed cleanup failure when credential loads never settle", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("initial-refresh")
  );
  let now = 1_700_000_000_000;
  let hangLoads = false;
  let refreshCalls = 0;
  const hangingSignals: Array<AbortSignal | undefined> = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: {
      async deleteRefreshCredential(key) {
        store.values.delete(key);
      },
      loadRefreshCredential(key, signal) {
        if (hangLoads && key === credentialStorageKey) {
          hangingSignals.push(signal);
          return new Promise<never>(() => undefined);
        }
        return store.loadRefreshCredential(key);
      },
      saveRefreshCredential: (key, value) =>
        store.saveRefreshCredential(key, value)
    },
    now: () => now,
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshCalls += 1;
        return validTokens({
          expiresAtUnixMs: now + 1_000,
          refreshCredential: "active-refresh"
        });
      }
    }
  });
  assert.equal(await session.restore(), true);
  hangLoads = true;
  now += 1_001;

  const refreshError = await withTestTimeout(
    rejectedError(session.getValidAccessToken())
  );
  assert.equal(
    (refreshError as Error).message,
    "OIDC credential refresh timed out."
  );
  assert.equal(hangingSignals[0]?.aborted, true);
  assert.equal(hangingSignals.includes(undefined), true);
  assert.equal(refreshCalls, 1);
  assert.equal(store.values.has(credentialStorageKey), false);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const cleanupError = await withTestTimeout(
      rejectedError(session.waitForAuthorizationCleanup())
    );
    assert.equal(
      (cleanupError as Error).name,
      "EnterpriseOIDCAuthorizationCleanupError"
    );
    assert.equal(
      (cleanupError as Error).message,
      "OIDC authorization cleanup failed."
    );
    assert.equal(cleanupError instanceof AggregateError, false);
    assert.doesNotMatch(String(cleanupError), /CANARY/u);
  }
  await assert.rejects(
    session.beginAuthentication(),
    /restart is required before authentication/u
  );
});

test("enterprise OIDC latches fixed deadline cleanup failures without leaking causes", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("initial-refresh")
  );
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  let failCleanup = false;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: {
      async deleteRefreshCredential(key) {
        if (failCleanup) {
          throw new Error(`CANARY_DELETE_${key}`);
        }
        store.values.delete(key);
      },
      loadRefreshCredential: (key) => store.loadRefreshCredential(key),
      saveRefreshCredential: (key, value) =>
        store.saveRefreshCredential(key, value)
    },
    now: () => now,
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return validTokens({
            expiresAtUnixMs: now + 1_000,
            refreshCredential: "active-refresh"
          });
        }
        return new Promise<never>(() => undefined);
      },
      async revoke() {
        if (failCleanup) {
          throw new Error("CANARY_REVOKE");
        }
      }
    }
  });
  assert.equal(await session.restore(), true);
  failCleanup = true;
  now += 1_001;

  const refreshError = await withTestTimeout(
    rejectedError(session.getValidAccessToken())
  );
  assert.equal(
    (refreshError as Error).message,
    "OIDC credential refresh timed out."
  );
  assert.doesNotMatch(String(refreshError), /CANARY/u);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const cleanupError = await withTestTimeout(
      rejectedError(session.waitForAuthorizationCleanup())
    );
    assert.equal(
      (cleanupError as Error).message,
      "OIDC authorization cleanup failed."
    );
    assert.equal(cleanupError instanceof AggregateError, false);
    assert.doesNotMatch(String(cleanupError), /CANARY/u);
  }
});

test("enterprise OIDC records a late rotated-credential cleanup failure", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("initial-refresh")
  );
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  let releaseLateRefresh!: () => void;
  const lateRefreshWait = new Promise<void>((resolve) => {
    releaseLateRefresh = resolve;
  });
  let signalLateRevocation!: () => void;
  const lateRevocation = new Promise<void>((resolve) => {
    signalLateRevocation = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return validTokens({
            expiresAtUnixMs: now + 1_000,
            refreshCredential: "active-refresh"
          });
        }
        await lateRefreshWait;
        return validTokens({ refreshCredential: "late-rotated-refresh" });
      },
      async revoke(input) {
        if (input.refreshCredential === "late-rotated-refresh") {
          signalLateRevocation();
          throw new Error("CANARY_LATE_REVOKE");
        }
      }
    }
  });
  assert.equal(await session.restore(), true);
  now += 1_001;

  await assert.rejects(
    session.getValidAccessToken(),
    /credential refresh timed out/u
  );
  await withTestTimeout(session.waitForAuthorizationCleanup());

  releaseLateRefresh();
  await lateRevocation;
  await new Promise((resolve) => setTimeout(resolve, 0));
  const cleanupError = await rejectedError(
    session.waitForAuthorizationCleanup()
  );
  assert.equal(
    (cleanupError as Error).message,
    "OIDC authorization cleanup failed."
  );
  assert.doesNotMatch(String(cleanupError), /CANARY/u);
  assert.equal(store.values.has(credentialStorageKey), false);
});

test("enterprise OIDC invalidates an active session when secure credential loading fails", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  let now = 1_700_000_000_000;
  let failCredentialLoad = false;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: {
      deleteRefreshCredential: (key) => store.deleteRefreshCredential(key),
      loadRefreshCredential(key) {
        if (failCredentialLoad) {
          return Promise.reject(new Error("credential store unavailable"));
        }
        return store.loadRefreshCredential(key);
      },
      saveRefreshCredential: (key, value) =>
        store.saveRefreshCredential(key, value)
    },
    now: () => now,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        return validTokens({
          expiresAtUnixMs: now + 1_000,
          refreshCredential: "rotated-refresh"
        });
      }
    }
  });
  assert.equal(await session.restore(), true);
  const invalidations: string[] = [];
  session.subscribeAuthorizationInvalidation((reason) => {
    invalidations.push(reason);
  });

  failCredentialLoad = true;
  now += 1_001;
  await assert.rejects(
    session.getValidAccessToken(),
    /secure credential loading failed/u
  );
  assert.deepEqual(invalidations, ["credential_refresh_failed"]);
  assert.equal(store.values.has(credentialStorageKey), false);
});

test("enterprise OIDC logout wins a concurrent refresh", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  let releaseRefresh!: () => void;
  const refreshWait = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        await refreshWait;
        return validTokens({ refreshCredential: "late-refresh" });
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });

  const refresh = session.getValidAccessToken();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await session.logout();
  let cleanupFinished = false;
  const cleanup = session.waitForAuthorizationCleanup().then(() => {
    cleanupFinished = true;
  });
  await Promise.resolve();
  assert.equal(cleanupFinished, false);
  releaseRefresh();
  await assert.rejects(refresh, /authorization changed/u);
  await cleanup;
  assert.equal(store.values.has(credentialStorageKey), false);
  assert.equal(session.getAccessToken(), null);
  assert.deepEqual(revocations, ["old-refresh", "late-refresh"]);
});

test("enterprise OIDC logout wins a concurrent refresh deadline", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("initial-refresh")
  );
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  let releaseLateRefresh!: () => void;
  let signalLateRefreshStarted!: () => void;
  const lateRefreshStarted = new Promise<void>((resolve) => {
    signalLateRefreshStarted = resolve;
  });
  const lateRefreshWait = new Promise<void>((resolve) => {
    releaseLateRefresh = resolve;
  });
  const revocations: string[] = [];
  let signalLateRefreshRevoked!: () => void;
  const lateRefreshRevoked = new Promise<void>((resolve) => {
    signalLateRefreshRevoked = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => now,
    refreshTimeoutMs: 10,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return validTokens({
            expiresAtUnixMs: now + 1_000,
            refreshCredential: "active-refresh"
          });
        }
        signalLateRefreshStarted();
        await lateRefreshWait;
        return validTokens({ refreshCredential: "logout-late-refresh" });
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
        if (input.refreshCredential === "logout-late-refresh") {
          signalLateRefreshRevoked();
        }
      }
    }
  });
  assert.equal(await session.restore(), true);
  const invalidations: string[] = [];
  session.subscribeAuthorizationInvalidation((reason) => {
    invalidations.push(reason);
  });

  now += 1_001;
  const refresh = session.getValidAccessToken();
  await lateRefreshStarted;
  await session.logout();
  await assert.rejects(refresh, /credential refresh timed out/u);
  assert.deepEqual(invalidations, ["logout"]);
  assert.equal(session.getAccessToken(), null);

  releaseLateRefresh();
  await lateRefreshRevoked;
  await session.waitForAuthorizationCleanup();
  assert.deepEqual(revocations, ["active-refresh", "logout-late-refresh"]);
  assert.equal(store.values.has(credentialStorageKey), false);
});

test("enterprise OIDC stale empty restore cannot invalidate a newer authorization request", async () => {
  let releaseCredentialLoad!: () => void;
  let markCredentialLoadStarted!: () => void;
  const credentialLoadWait = new Promise<void>((resolve) => {
    releaseCredentialLoad = resolve;
  });
  const credentialLoadStarted = new Promise<void>((resolve) => {
    markCredentialLoadStarted = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: {
      async deleteRefreshCredential() {},
      async loadRefreshCredential() {
        markCredentialLoadStarted();
        await credentialLoadWait;
        return null;
      },
      async saveRefreshCredential() {}
    },
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        return validTokens();
      },
      async refresh() {
        throw new Error("refresh must not run");
      }
    }
  });

  const staleRestore = session.restore();
  await credentialLoadStarted;
  await assert.rejects(
    session.beginAuthentication(),
    /logged out before reauthentication/u
  );
  releaseCredentialLoad();
  assert.equal(await staleRestore, false);
  const authorization = new URL(await session.beginAuthentication());
  await session.completeCallback(
    `${oidcConfig.redirectUri}?code=new-code&state=${authorization.searchParams.get("state")}`
  );
  assert.equal(session.getAccessToken(), "short-access-token");
});

test("enterprise OIDC stale refresh cannot erase a newer login", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  let releaseRefresh!: () => void;
  let markRefreshStarted!: () => void;
  const refreshWait = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: store,
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        return validTokens({
          accessToken: "new-access",
          refreshCredential: "new-refresh",
          subject: "new-subject"
        });
      },
      async refresh() {
        markRefreshStarted();
        await refreshWait;
        return validTokens({
          accessToken: "stale-access",
          refreshCredential: "stale-refresh",
          subject: "stale-subject"
        });
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });

  const staleRefresh = session.getValidAccessToken();
  await refreshStarted;
  await assert.rejects(
    session.beginAuthentication(),
    /logged out before reauthentication/u
  );
  await session.logout();
  await assert.rejects(
    session.beginAuthentication(),
    /logged out before reauthentication/u
  );
  releaseRefresh();
  await assert.rejects(staleRefresh, /authorization changed/u);
  await session.waitForAuthorizationCleanup();
  const authorization = new URL(await session.beginAuthentication());
  await session.completeCallback(
    `${oidcConfig.redirectUri}?code=new-code&state=${authorization.searchParams.get("state")}`
  );
  assert.equal(
    store.values.get(credentialStorageKey),
    storedRefreshCredential("new-refresh", "new-subject")
  );
  assert.equal(session.getAccessToken(), "new-access");
  assert.equal(session.getSubject(), "new-subject");
  assert.deepEqual(revocations, ["old-refresh", "stale-refresh"]);
});

test("enterprise OIDC rejects insecure endpoints and redirect URIs", () => {
  for (const config of [
    { ...oidcConfig, authorizationEndpoint: "http://id.example.test/auth" },
    { ...oidcConfig, redirectUri: "file:///tmp/callback" },
    { ...oidcConfig, redirectUri: "ftp://oidc/callback" },
    { ...oidcConfig, redirectUri: "mailto://oidc/callback" },
    { ...oidcConfig, credentialKey: "k".repeat(513) },
    { ...oidcConfig, scopes: ["profile"] }
  ]) {
    assert.throws(
      () =>
        createTestEnterpriseOIDCSession({
          authorizationBrowser: { async openAuthorizationUrl() {} },
          config,
          credentialStore: new MemoryCredentialStore(),
          tokenClient: {
            async exchangeAuthorizationCode() {
              return validTokens();
            },
            async refresh() {
              return validTokens();
            }
          }
        }),
      /OIDC/u
    );
  }
});

test("enterprise OIDC rejects refresh deadlines above sixty seconds", () => {
  assert.throws(
    () =>
      createTestEnterpriseOIDCSession({
        authorizationBrowser: { async openAuthorizationUrl() {} },
        config: oidcConfig,
        credentialStore: new MemoryCredentialStore(),
        refreshTimeoutMs: 60_001,
        tokenClient: {
          async exchangeAuthorizationCode() {
            return validTokens();
          },
          async refresh() {
            return validTokens();
          }
        }
      }),
    /between 1 and 60000 milliseconds/u
  );
});

test("enterprise OIDC reports no protocol registration for HTTPS callbacks", () => {
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: {
      ...oidcConfig,
      redirectUri: "https://desktop.example.test/oidc/callback"
    },
    credentialStore: new MemoryCredentialStore(),
    tokenClient: {
      async exchangeAuthorizationCode() {
        return validTokens();
      },
      async refresh() {
        return validTokens();
      }
    }
  });
  assert.equal(session.callbackProtocolScheme, null);
});

test("enterprise OIDC requires revocation and matching token-client context", () => {
  const base = {
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore: new MemoryCredentialStore()
  };
  assert.throws(
    () =>
      createEnterpriseOIDCSession({
        ...base,
        tokenClient: {
          credentialContext: tokenClientCredentialContext,
          async exchangeAuthorizationCode() {
            return validTokens();
          },
          async refresh() {
            return validTokens();
          },
          revoke: undefined
        } as unknown as EnterpriseOIDCTokenClient
      }),
    /token-family revocation is required/u
  );

  assert.throws(
    () =>
      createEnterpriseOIDCSession({
        ...base,
        tokenClient: {
          credentialContext: {
            ...tokenClientCredentialContext,
            clientId: "another-client"
          },
          async exchangeAuthorizationCode() {
            return validTokens();
          },
          async refresh() {
            return validTokens();
          },
          async revoke() {}
        }
      }),
    /client configuration does not match/u
  );
});
