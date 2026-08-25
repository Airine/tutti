import assert from "node:assert/strict";
import test from "node:test";
import {
  createEnterpriseOIDCSession,
  type SecureDesktopCredentialStore,
  type VerifiedEnterpriseOIDCTokenResult
} from "./oidc.ts";
import { createTestEnterpriseOIDCSession } from "./oidcTestSession.ts";
import {
  createStoredRefreshCredentialContext,
  encodeStoredRefreshCredential
} from "./oidcCredentialBinding.ts";

const config = {
  authorizationEndpoint: "https://id.example.test/oauth2/authorize",
  clientId: "tutti-enterprise-desktop",
  credentialKey: "enterprise-oidc",
  redirectUri: "tutti-enterprise://oidc/callback",
  scopes: ["openid", "offline_access"]
} as const;

const credentialContext = createStoredRefreshCredentialContext({
  clientId: config.clientId,
  credentialKey: config.credentialKey,
  issuer: "https://id.example.test/",
  revocationEndpoint: "https://id.example.test/oauth2/revoke",
  tokenEndpoint: "https://id.example.test/oauth2/token"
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

function tokens(
  overrides: Partial<VerifiedEnterpriseOIDCTokenResult> = {}
): VerifiedEnterpriseOIDCTokenResult {
  return {
    accessToken: "access-token",
    expiresAtUnixMs: 1_700_000_060_000,
    refreshCredential: "refresh-token",
    subject: "subject-1",
    ...overrides
  };
}

function storedRefreshCredential(
  refreshCredential: string,
  subject = "subject-1"
): string {
  return encodeStoredRefreshCredential({
    contextHash: credentialContext.contextHash,
    refreshCredential,
    subject,
    version: 2
  });
}

function callbackUrl(authorizationUrl: string): string {
  const authorization = new URL(authorizationUrl);
  return `${config.redirectUri}?code=authorization-code&state=${authorization.searchParams.get("state")}`;
}

test("interactive authorization blocks refresh before and during code exchange", async () => {
  const store = new MemoryCredentialStore();
  let refreshCalls = 0;
  let exchangeCalls = 0;
  let releaseExchange!: () => void;
  const exchangeWait = new Promise<void>((resolve) => {
    releaseExchange = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config,
    credentialStore: store,
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        exchangeCalls += 1;
        await exchangeWait;
        return tokens();
      },
      async refresh() {
        refreshCalls += 1;
        return tokens();
      }
    }
  });

  const authorizationUrl = await session.beginAuthentication();
  await assert.rejects(
    session.getValidAccessToken(),
    /interactive authorization is already in progress/u
  );
  const callback = session.completeCallback(callbackUrl(authorizationUrl));
  await waitFor(() => exchangeCalls === 1);
  await assert.rejects(
    session.getValidAccessToken(),
    /interactive authorization is already in progress/u
  );
  await assert.rejects(
    session.completeCallback(callbackUrl(authorizationUrl)),
    /no pending authorization/u
  );
  assert.equal(refreshCalls, 0);
  releaseExchange();
  assert.equal(await callback, "subject-1");
});

test("authorization browser handoff participates in the logout cleanup barrier", async () => {
  let browserStarted = false;
  let releaseBrowser!: () => void;
  const browserWait = new Promise<void>((resolve) => {
    releaseBrowser = resolve;
  });
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: {
      async openAuthorizationUrl() {
        browserStarted = true;
        await browserWait;
      }
    },
    config,
    credentialStore: new MemoryCredentialStore(),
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
  await waitFor(() => browserStarted);
  await session.logout();
  let cleanupSettled = false;
  const cleanup = session.waitForAuthorizationCleanup().then(() => {
    cleanupSettled = true;
  });
  await Promise.resolve();
  assert.equal(cleanupSettled, false);

  releaseBrowser();
  await assert.rejects(begin, /authorization changed/u);
  await cleanup;
  assert.equal(cleanupSettled, true);
});

test("interactive authorization refuses active or stored authorization", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  let opened = 0;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: {
      async openAuthorizationUrl() {
        opened += 1;
      }
    },
    config,
    credentialStore: store,
    tokenClient: {
      async exchangeAuthorizationCode() {
        return tokens();
      },
      async refresh() {
        throw new Error("must not refresh");
      }
    }
  });

  await assert.rejects(
    session.beginAuthentication(),
    /must be restored or logged out/u
  );
  assert.equal(opened, 0);
});

test("logout cleanup waits for a late code exchange and revokes its credential", async () => {
  const store = new MemoryCredentialStore();
  let exchangeStarted = false;
  let releaseExchange!: () => void;
  const exchangeWait = new Promise<void>((resolve) => {
    releaseExchange = resolve;
  });
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config,
    credentialStore: store,
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        exchangeStarted = true;
        await exchangeWait;
        return tokens({ refreshCredential: "late-refresh" });
      },
      async refresh() {
        throw new Error("must not refresh");
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });

  const authorizationUrl = await session.beginAuthentication();
  const callback = session.completeCallback(callbackUrl(authorizationUrl));
  await waitFor(() => exchangeStarted);
  await session.logout();
  await assert.rejects(
    session.beginAuthentication(),
    /authorization request is already pending/u
  );
  let cleanupFinished = false;
  const cleanup = session.waitForAuthorizationCleanup().then(() => {
    cleanupFinished = true;
  });
  await Promise.resolve();
  assert.equal(cleanupFinished, false);

  releaseExchange();
  await assert.rejects(callback, /authorization changed/u);
  await cleanup;
  assert.equal(cleanupFinished, true);
  assert.deepEqual(revocations, ["late-refresh"]);
  assert.equal(store.values.has(credentialStorageKey), false);
  assert.equal(session.getAccessToken(), null);
  assert.match(await session.beginAuthentication(), /^https:\/\//u);
  await session.logout();
});

test("current-epoch refresh rejection revokes the rotated credential", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    credentialStorageKey,
    storedRefreshCredential("old-refresh")
  );
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config,
    credentialStore: store,
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("must not exchange");
      },
      async refresh() {
        return tokens({
          refreshCredential: "rotated-refresh",
          subject: "other-subject"
        });
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });

  await assert.rejects(
    session.getValidAccessToken(),
    /changed the authenticated subject/u
  );
  assert.deepEqual(revocations, ["old-refresh", "rotated-refresh"]);
  assert.equal(store.values.has(credentialStorageKey), false);
});

test("refresh rejection revokes the source credential without rotation", async () => {
  for (const invalidTokens of [
    tokens({ refreshCredential: undefined, subject: "other-subject" }),
    tokens({ accessToken: "", refreshCredential: undefined }),
    tokens({ accessToken: "", refreshCredential: "old-refresh" })
  ]) {
    const store = new MemoryCredentialStore();
    store.values.set(
      credentialStorageKey,
      storedRefreshCredential("old-refresh")
    );
    const revocations: string[] = [];
    const session = createTestEnterpriseOIDCSession({
      authorizationBrowser: { async openAuthorizationUrl() {} },
      config,
      credentialStore: store,
      now: () => 1_700_000_000_000,
      tokenClient: {
        async exchangeAuthorizationCode() {
          throw new Error("must not exchange");
        },
        async refresh() {
          return invalidTokens;
        },
        async revoke(input) {
          revocations.push(input.refreshCredential);
        }
      }
    });

    await assert.rejects(session.getValidAccessToken());
    assert.deepEqual(revocations, ["old-refresh"]);
    assert.equal(store.values.has(credentialStorageKey), false);
  }
});

test("callback persistence failure revokes issued state and hides boundary errors", async () => {
  const store = new MemoryCredentialStore();
  const canary = "CANARY_REFRESH=secret-provider-body";
  const revocations: string[] = [];
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config,
    credentialStore: {
      deleteRefreshCredential: (key) => store.deleteRefreshCredential(key),
      loadRefreshCredential: (key) => store.loadRefreshCredential(key),
      async saveRefreshCredential() {
        throw new Error(canary);
      }
    },
    now: () => 1_700_000_000_000,
    tokenClient: {
      async exchangeAuthorizationCode() {
        return tokens({ refreshCredential: "issued-refresh" });
      },
      async refresh() {
        throw new Error("must not refresh");
      },
      async revoke(input) {
        revocations.push(input.refreshCredential);
      }
    }
  });

  const authorizationUrl = await session.beginAuthentication();
  const error = await rejectedError(
    session.completeCallback(callbackUrl(authorizationUrl))
  );
  assert.doesNotMatch(String(error), /CANARY_REFRESH|secret-provider-body/u);
  assert.equal("cause" in (error as object), false);
  assert.equal(error instanceof AggregateError, false);
  assert.deepEqual(revocations, ["issued-refresh"]);
  assert.equal(store.values.has(credentialStorageKey), false);
});

test("unbound refresh state is deleted without refresh or revocation traffic", async () => {
  for (const unboundCredential of [
    "legacy-refresh-token",
    "{legacy-refresh-token",
    "旧-refresh-token",
    JSON.stringify({
      refreshCredential: "v1-refresh-token",
      subject: "subject-1",
      version: 1
    }),
    `TUTTI-OIDC-REFRESH-CREDENTIAL-V3\n${JSON.stringify({
      refreshCredential: "future-refresh-token"
    })}`
  ]) {
    const store = new MemoryCredentialStore();
    store.values.set(credentialStorageKey, unboundCredential);
    let refreshCalls = 0;
    const revocations: string[] = [];
    const session = createTestEnterpriseOIDCSession({
      authorizationBrowser: { async openAuthorizationUrl() {} },
      config,
      credentialStore: store,
      tokenClient: {
        async exchangeAuthorizationCode() {
          throw new Error("must not exchange");
        },
        async refresh() {
          refreshCalls += 1;
          return tokens();
        },
        async revoke(input) {
          revocations.push(input.refreshCredential);
        }
      }
    });

    await assert.rejects(session.restore(), /credential loading failed/u);
    assert.equal(refreshCalls, 0);
    assert.deepEqual(revocations, []);
    assert.equal(store.values.has(credentialStorageKey), false);
  }
});

test("raw-key V1 state is purged and requires interactive reauthentication", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(
    config.credentialKey,
    JSON.stringify({
      refreshCredential: "v1-refresh-token",
      subject: "subject-1",
      version: 1
    })
  );
  let refreshCalls = 0;
  let revokeCalls = 0;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config,
    credentialStore: store,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("not used");
      },
      async refresh() {
        refreshCalls += 1;
        return tokens();
      },
      async revoke() {
        revokeCalls += 1;
      }
    }
  });

  assert.equal(await session.restore(), false);
  assert.equal(refreshCalls, 0);
  assert.equal(revokeCalls, 0);
  assert.equal(store.values.has(config.credentialKey), false);
  assert.equal(store.values.has(credentialStorageKey), false);
});

test("copied V2 state cannot cross issuer or credential namespace", async () => {
  for (const candidate of [
    {
      config,
      tokenContext: {
        clientId: config.clientId,
        issuer: "https://other-id.example.test/",
        revocationEndpoint: "https://other-id.example.test/oauth2/revoke",
        tokenEndpoint: "https://other-id.example.test/oauth2/token"
      }
    },
    {
      config: { ...config, credentialKey: "another-enterprise-oidc" },
      tokenContext: {
        clientId: config.clientId,
        issuer: "https://id.example.test/",
        revocationEndpoint: "https://id.example.test/oauth2/revoke",
        tokenEndpoint: "https://id.example.test/oauth2/token"
      }
    }
  ] as const) {
    const targetContext = createStoredRefreshCredentialContext({
      ...candidate.tokenContext,
      credentialKey: candidate.config.credentialKey
    });
    const store = new MemoryCredentialStore();
    store.values.set(
      targetContext.storageKey,
      storedRefreshCredential("copied-refresh")
    );
    let refreshCalls = 0;
    let revokeCalls = 0;
    const session = createEnterpriseOIDCSession({
      authorizationBrowser: { async openAuthorizationUrl() {} },
      config: candidate.config,
      credentialStore: store,
      tokenClient: {
        credentialContext: candidate.tokenContext,
        async exchangeAuthorizationCode() {
          throw new Error("not used");
        },
        async refresh() {
          refreshCalls += 1;
          return tokens();
        },
        async revoke() {
          revokeCalls += 1;
        }
      }
    });

    await assert.rejects(session.restore(), /credential loading failed/u);
    assert.equal(refreshCalls, 0);
    assert.equal(revokeCalls, 0);
    assert.equal(store.values.has(targetContext.storageKey), false);
  }
});

test("oversized stored state is deleted before refresh", async () => {
  const store = new MemoryCredentialStore();
  store.values.set(credentialStorageKey, `{"padding":"${"x".repeat(20_000)}"}`);
  let refreshCalls = 0;
  const session = createTestEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config,
    credentialStore: store,
    tokenClient: {
      async exchangeAuthorizationCode() {
        throw new Error("must not exchange");
      },
      async refresh() {
        refreshCalls += 1;
        return tokens();
      }
    }
  });

  await assert.rejects(session.restore(), /credential loading failed/u);
  assert.equal(refreshCalls, 0);
  assert.equal(store.values.has(credentialStorageKey), false);
});

async function rejectedError(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  assert.fail("operation unexpectedly succeeded");
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("timed out waiting for OIDC operation");
}
