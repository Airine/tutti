import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  createEnterpriseOIDCSession,
  type SecureDesktopCredentialStore
} from "./oidc.ts";
import {
  createStoredRefreshCredentialContext,
  encodeStoredRefreshCredential
} from "./oidcCredentialBinding.ts";
import { createEnterpriseOIDCTokenClient } from "./oidcTokenClient.ts";

const nowUnixMs = Date.UTC(2026, 6, 12, 12, 0, 0);
const nowUnixSeconds = Math.floor(nowUnixMs / 1_000);
const redirectUri = "tutti-enterprise://oidc/callback";
const expectedNonce = "nonce-from-the-pkce-session";
const expectedSubject = "oidc-subject-1";

const tokenClientConfig = {
  clientId: "tutti-enterprise-desktop",
  issuer: "https://id.example.test/",
  jwksUri: "https://id.example.test/.well-known/jwks.json",
  revocationEndpoint: "https://id.example.test/oauth2/revoke",
  tokenEndpoint: "https://id.example.test/oauth2/token"
} as const;

interface RecordedRequest {
  body: string;
  cache: RequestCache;
  credentials: RequestCredentials;
  headers: Headers;
  method: string;
  redirect: RequestRedirect;
  referrerPolicy: ReferrerPolicy;
  signal: AbortSignal;
  url: string;
}

interface MockRouteHandlers {
  jwks?(request: RecordedRequest, call: number): Promise<Response> | Response;
  revoke?(request: RecordedRequest, call: number): Promise<Response> | Response;
  token?(request: RecordedRequest, call: number): Promise<Response> | Response;
}

function createMockOIDCFetch(handlers: MockRouteHandlers) {
  const calls: RecordedRequest[] = [];
  const routeCalls = { jwks: 0, revoke: 0, token: 0 };

  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const request = new Request(input, init);
    const recorded: RecordedRequest = {
      body: await request.clone().text(),
      cache: request.cache,
      credentials: request.credentials,
      headers: new Headers(request.headers),
      method: request.method,
      redirect: request.redirect,
      referrerPolicy: request.referrerPolicy,
      signal: request.signal,
      url: request.url
    };
    calls.push(recorded);

    if (request.url === tokenClientConfig.tokenEndpoint) {
      routeCalls.token += 1;
      return (
        (await handlers.token?.(recorded, routeCalls.token)) ??
        new Response(null, { status: 404 })
      );
    }
    if (request.url === tokenClientConfig.jwksUri) {
      routeCalls.jwks += 1;
      return (
        (await handlers.jwks?.(recorded, routeCalls.jwks)) ??
        new Response(null, { status: 404 })
      );
    }
    if (request.url === tokenClientConfig.revocationEndpoint) {
      routeCalls.revoke += 1;
      return (
        (await handlers.revoke?.(recorded, routeCalls.revoke)) ??
        new Response(null, { status: 404 })
      );
    }
    return new Response(null, { status: 404 });
  };

  return { calls, fetch, routeCalls };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    headers: { "content-type": "application/json" },
    status
  });
}

async function createSigningFixture(
  algorithm: "ES256" | "PS256" | "RS256",
  kid: string
) {
  const keyPair = await generateKeyPair(algorithm, { extractable: true });
  return {
    algorithm,
    kid,
    privateKey: keyPair.privateKey,
    publicJwk: {
      ...(await exportJWK(keyPair.publicKey)),
      alg: algorithm,
      key_ops: ["verify"],
      kid,
      use: "sig"
    }
  };
}

type SigningFixture = Awaited<ReturnType<typeof createSigningFixture>>;

interface IDTokenOverrides {
  accessToken?: string;
  audience?: string | string[];
  authorizedParty?: string | null;
  expiresAt?: number;
  issuedAt?: number;
  issuer?: string;
  nonce?: string | null;
  notBefore?: number | null;
  subject?: string;
  tokenHash?: string | null;
}

async function signIDToken(
  fixture: SigningFixture,
  overrides: IDTokenOverrides = {}
): Promise<string> {
  const accessToken = overrides.accessToken ?? "short-lived-access-token";
  const claims: Record<string, unknown> = {
    at_hash: overrides.tokenHash ?? oidcAccessTokenHash(accessToken),
    aud: overrides.audience ?? tokenClientConfig.clientId,
    azp:
      overrides.authorizedParty === undefined
        ? tokenClientConfig.clientId
        : overrides.authorizedParty,
    exp: overrides.expiresAt ?? nowUnixSeconds + 300,
    iat: overrides.issuedAt ?? nowUnixSeconds - 5,
    iss: overrides.issuer ?? tokenClientConfig.issuer,
    nonce: overrides.nonce === undefined ? expectedNonce : overrides.nonce,
    sub: overrides.subject ?? expectedSubject
  };
  if (claims.azp === null) {
    delete claims.azp;
  }
  if (claims.nonce === null) {
    delete claims.nonce;
  }
  if (overrides.tokenHash === null) {
    delete claims.at_hash;
  }
  if (overrides.notBefore !== undefined && overrides.notBefore !== null) {
    claims.nbf = overrides.notBefore;
  }
  return new SignJWT(claims)
    .setProtectedHeader({ alg: fixture.algorithm, kid: fixture.kid })
    .sign(fixture.privateKey);
}

async function signHMACIDToken(accessToken: string): Promise<string> {
  return new SignJWT({
    at_hash: oidcAccessTokenHash(accessToken),
    aud: tokenClientConfig.clientId,
    azp: tokenClientConfig.clientId,
    exp: nowUnixSeconds + 300,
    iat: nowUnixSeconds - 5,
    iss: tokenClientConfig.issuer,
    nonce: expectedNonce,
    sub: expectedSubject
  })
    .setProtectedHeader({ alg: "HS256", kid: "symmetric-key" })
    .sign(new TextEncoder().encode("not-a-valid-enterprise-signing-key"));
}

function oidcAccessTokenHash(accessToken: string): string {
  const digest = createHash("sha256").update(accessToken, "utf8").digest();
  return digest.subarray(0, digest.byteLength / 2).toString("base64url");
}

function tokenResponse(input: {
  accessToken: string;
  idToken?: string;
  refreshCredential?: string;
}): Record<string, unknown> {
  return {
    access_token: input.accessToken,
    expires_in: 300,
    ...(input.idToken ? { id_token: input.idToken } : {}),
    ...(input.refreshCredential
      ? { refresh_token: input.refreshCredential }
      : {}),
    token_type: "Bearer"
  };
}

function createClient(fetch: typeof globalThis.fetch) {
  return createEnterpriseOIDCTokenClient({
    config: tokenClientConfig,
    fetch,
    now: () => nowUnixMs,
    requestTimeoutMs: 1_000
  });
}

function authorizationCodeInput() {
  return {
    clientId: tokenClientConfig.clientId,
    code: "authorization-code",
    codeVerifier: "A".repeat(64),
    expectedNonce,
    redirectUri
  };
}

function assertSafeOutboundRequest(request: RecordedRequest): void {
  assert.equal(request.cache, "no-store");
  assert.equal(request.credentials, "omit");
  assert.equal(request.redirect, "error");
  assert.equal(request.referrerPolicy, "no-referrer");
}

async function rejectedError(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
  } catch (error) {
    return error;
  }
  assert.fail("operation unexpectedly succeeded");
}

test("enterprise token client exchanges a PKCE code and verifies signature, nonce, and at_hash", async () => {
  const signing = await createSigningFixture("RS256", "rsa-key-1");
  const accessToken = "short-lived-access-token";
  const idToken = await signIDToken(signing, { accessToken });
  const mock = createMockOIDCFetch({
    jwks: () => jsonResponse({ keys: [signing.publicJwk] }),
    token: () =>
      jsonResponse(
        tokenResponse({
          accessToken,
          idToken,
          refreshCredential: "refresh-credential-1"
        })
      )
  });

  const client = createClient(mock.fetch);
  assert.deepEqual(client.credentialContext, {
    clientId: tokenClientConfig.clientId,
    issuer: tokenClientConfig.issuer,
    revocationEndpoint: tokenClientConfig.revocationEndpoint,
    tokenEndpoint: tokenClientConfig.tokenEndpoint
  });
  const result = await client.exchangeAuthorizationCode(
    authorizationCodeInput()
  );

  assert.equal(result.accessToken, accessToken);
  assert.equal(result.refreshCredential, "refresh-credential-1");
  assert.equal(result.subject, expectedSubject);
  assert.ok(result.expiresAtUnixMs > nowUnixMs);
  assert.ok(result.expiresAtUnixMs <= nowUnixMs + 300_000);

  const tokenRequest = mock.calls.find(
    (request) => request.url === tokenClientConfig.tokenEndpoint
  );
  assert.ok(tokenRequest);
  assert.equal(tokenRequest.method, "POST");
  assertSafeOutboundRequest(tokenRequest);
  assert.match(
    tokenRequest.headers.get("content-type") ?? "",
    /^application\/x-www-form-urlencoded(?:;|$)/u
  );
  const form = new URLSearchParams(tokenRequest.body);
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("client_id"), tokenClientConfig.clientId);
  assert.equal(form.get("code"), "authorization-code");
  assert.equal(form.get("code_verifier"), "A".repeat(64));
  assert.equal(form.get("redirect_uri"), redirectUri);
  assert.equal(form.has("client_secret"), false);

  const jwksRequest = mock.calls.find(
    (request) => request.url === tokenClientConfig.jwksUri
  );
  assert.ok(jwksRequest);
  assert.equal(jwksRequest.method, "GET");
  assert.equal(jwksRequest.body, "");
  assertSafeOutboundRequest(jwksRequest);
});

test("enterprise token client accepts the allowlisted PS256 algorithm", async () => {
  const signing = await createSigningFixture("PS256", "pss-key-1");
  const accessToken = "pss-access-token";
  const mock = createMockOIDCFetch({
    jwks: () => jsonResponse({ keys: [signing.publicJwk] }),
    token: async () =>
      jsonResponse(
        tokenResponse({
          accessToken,
          idToken: await signIDToken(signing, { accessToken }),
          refreshCredential: "pss-refresh-credential"
        })
      )
  });

  const result = await createClient(mock.fetch).exchangeAuthorizationCode(
    authorizationCodeInput()
  );

  assert.equal(result.accessToken, accessToken);
  assert.equal(result.subject, expectedSubject);
});

test("enterprise token client refreshes without an ID token, rotates the credential, and rejects a changed subject", async () => {
  const signing = await createSigningFixture("RS256", "rsa-key-1");
  const mismatchedIDToken = await signIDToken(signing, {
    accessToken: "refreshed-access-2",
    nonce: null,
    subject: "different-subject"
  });
  const responses = [
    tokenResponse({
      accessToken: "refreshed-access-1",
      refreshCredential: "rotated-refresh-credential"
    }),
    tokenResponse({
      accessToken: "refreshed-access-2",
      idToken: mismatchedIDToken,
      refreshCredential: "must-not-be-accepted"
    })
  ];
  const mock = createMockOIDCFetch({
    jwks: () => jsonResponse({ keys: [signing.publicJwk] }),
    token: () => jsonResponse(responses.shift())
  });
  const client = createClient(mock.fetch);

  const result = await client.refresh({
    clientId: tokenClientConfig.clientId,
    expectedSubject,
    refreshCredential: "refresh-credential-1",
    signal: new AbortController().signal
  });
  assert.equal(result.accessToken, "refreshed-access-1");
  assert.equal(result.refreshCredential, "rotated-refresh-credential");
  assert.equal(result.subject, expectedSubject);

  const refreshRequest = mock.calls[0];
  assert.ok(refreshRequest);
  assertSafeOutboundRequest(refreshRequest);
  const form = new URLSearchParams(refreshRequest.body);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("refresh_token"), "refresh-credential-1");
  assert.equal(form.get("client_id"), tokenClientConfig.clientId);
  assert.equal(form.has("client_secret"), false);

  await assert.rejects(
    client.refresh({
      clientId: tokenClientConfig.clientId,
      expectedSubject,
      refreshCredential: "rotated-refresh-credential",
      signal: new AbortController().signal
    })
  );
});

test("built-in token verification invalidates the session before deferred rotated-token cleanup", async () => {
  const signing = await createSigningFixture("RS256", "deferred-cleanup-key");
  const rejectedAccessToken = "rejected-refresh-access";
  const rejectedIDToken = await signIDToken(signing, {
    accessToken: rejectedAccessToken,
    nonce: null,
    subject: "different-subject"
  });
  const responses = [
    tokenResponse({
      accessToken: "initial-access",
      refreshCredential: "active-refresh"
    }),
    tokenResponse({
      accessToken: rejectedAccessToken,
      idToken: rejectedIDToken,
      refreshCredential: "rejected-rotated-refresh"
    })
  ];
  let releaseRotatedRevocation!: () => void;
  let signalRotatedRevocationStarted!: () => void;
  const rotatedRevocationStarted = new Promise<void>((resolve) => {
    signalRotatedRevocationStarted = resolve;
  });
  const rotatedRevocationWait = new Promise<void>((resolve) => {
    releaseRotatedRevocation = resolve;
  });
  const mock = createMockOIDCFetch({
    jwks: () => jsonResponse({ keys: [signing.publicJwk] }),
    async revoke(_request, call) {
      if (call === 1) {
        signalRotatedRevocationStarted();
        await rotatedRevocationWait;
      }
      return new Response(null, { status: 200 });
    },
    token: () => jsonResponse(responses.shift())
  });
  let now = nowUnixMs;
  const tokenClient = createEnterpriseOIDCTokenClient({
    config: tokenClientConfig,
    fetch: mock.fetch,
    now: () => now,
    requestTimeoutMs: 1_000
  });
  const oidcConfig = {
    authorizationEndpoint: "https://id.example.test/oauth2/authorize",
    clientId: tokenClientConfig.clientId,
    credentialKey: "deferred-cleanup-session",
    redirectUri,
    scopes: ["openid", "offline_access"]
  } as const;
  const credentialContext = createStoredRefreshCredentialContext({
    ...tokenClient.credentialContext,
    credentialKey: oidcConfig.credentialKey
  });
  const values = new Map<string, string>([
    [
      credentialContext.storageKey,
      encodeStoredRefreshCredential({
        contextHash: credentialContext.contextHash,
        refreshCredential: "initial-refresh",
        subject: expectedSubject,
        version: 2
      })
    ]
  ]);
  const credentialStore: SecureDesktopCredentialStore = {
    async deleteRefreshCredential(key) {
      values.delete(key);
    },
    async loadRefreshCredential(key) {
      return values.get(key) ?? null;
    },
    async saveRefreshCredential(key, value) {
      values.set(key, value);
    }
  };
  const session = createEnterpriseOIDCSession({
    authorizationBrowser: { async openAuthorizationUrl() {} },
    config: oidcConfig,
    credentialStore,
    now: () => now,
    tokenClient
  });
  assert.equal(await session.restore(), true);
  const invalidations: string[] = [];
  session.subscribeAuthorizationInvalidation((reason) => {
    invalidations.push(reason);
  });

  now += 301_000;
  const refresh = session.getValidAccessToken();
  await rotatedRevocationStarted;
  assert.deepEqual(invalidations, ["credential_refresh_failed"]);
  assert.equal(session.getAccessToken(), null);

  releaseRotatedRevocation();
  const error = await rejectedError(refresh);
  await session.waitForAuthorizationCleanup();
  assert.doesNotMatch(
    String(error),
    /rejected-refresh-access|rejected-rotated-refresh|different-subject/u
  );
  assert.equal(values.has(credentialContext.storageKey), false);
  const revokedCredentials = mock.calls
    .filter((request) => request.url === tokenClientConfig.revocationEndpoint)
    .map((request) => new URLSearchParams(request.body).get("token"));
  assert.deepEqual(revokedCredentials, [
    "rejected-rotated-refresh",
    "active-refresh"
  ]);
});

test("enterprise token client revokes a refresh credential without client secrets or cookies", async () => {
  const mock = createMockOIDCFetch({
    revoke: () => new Response(null, { status: 200 })
  });
  const client = createClient(mock.fetch);

  assert.equal(typeof client.revoke, "function");
  await client.revoke?.({
    clientId: tokenClientConfig.clientId,
    refreshCredential: "refresh-credential-1"
  });

  assert.equal(mock.routeCalls.revoke, 1);
  const request = mock.calls[0];
  assert.ok(request);
  assert.equal(request.method, "POST");
  assertSafeOutboundRequest(request);
  const form = new URLSearchParams(request.body);
  assert.equal(form.get("client_id"), tokenClientConfig.clientId);
  assert.equal(form.get("token"), "refresh-credential-1");
  assert.equal(form.get("token_type_hint"), "refresh_token");
  assert.equal(form.has("client_secret"), false);
});

test("Casdoor full-SSO logout uses a verified access token instead of pretending to be RFC 7009", async () => {
  const signing = await createSigningFixture("RS256", "casdoor-logout-key");
  const accessToken = "casdoor-access-token";
  const casdoorConfig = {
    ...tokenClientConfig,
    revocationEndpoint: "https://sso.example.test/api/sso-logout",
    revocationMode: "casdoor-sso-logout" as const
  };
  const requests: RecordedRequest[] = [];
  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const request = new Request(input, init);
    requests.push({
      body: await request.clone().text(),
      cache: request.cache,
      credentials: request.credentials,
      headers: new Headers(request.headers),
      method: request.method,
      redirect: request.redirect,
      referrerPolicy: request.referrerPolicy,
      signal: request.signal,
      url: request.url
    });
    if (request.url === casdoorConfig.tokenEndpoint) {
      return jsonResponse(
        tokenResponse({
          accessToken,
          idToken: await signIDToken(signing, { accessToken }),
          refreshCredential: "casdoor-refresh-credential"
        })
      );
    }
    if (request.url === casdoorConfig.jwksUri) {
      return jsonResponse({ keys: [signing.publicJwk] });
    }
    if (request.url === casdoorConfig.revocationEndpoint) {
      return jsonResponse({ data: "", status: "ok" });
    }
    return new Response(null, { status: 404 });
  };
  const client = createEnterpriseOIDCTokenClient({
    config: casdoorConfig,
    fetch,
    now: () => nowUnixMs,
    requestTimeoutMs: 1_000
  });

  await client.exchangeAuthorizationCode(authorizationCodeInput());
  await client.revoke({
    clientId: casdoorConfig.clientId,
    refreshCredential: "casdoor-refresh-credential"
  });

  const logoutRequest = requests.at(-1);
  assert.ok(logoutRequest);
  assert.equal(logoutRequest.url, casdoorConfig.revocationEndpoint);
  assert.equal(logoutRequest.method, "POST");
  assertSafeOutboundRequest(logoutRequest);
  assert.equal(logoutRequest.body, "");
  assert.equal(
    logoutRequest.headers.get("authorization"),
    `Bearer ${accessToken}`
  );
  assert.equal(
    new URLSearchParams(logoutRequest.body).has("client_secret"),
    false
  );
});

test("Casdoor full-SSO logout recovers an access token from a restored refresh credential", async () => {
  const casdoorConfig = {
    ...tokenClientConfig,
    revocationEndpoint: "https://sso.example.test/api/sso-logout",
    revocationMode: "casdoor-sso-logout" as const
  };
  const requests: RecordedRequest[] = [];
  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const request = new Request(input, init);
    requests.push({
      body: await request.clone().text(),
      cache: request.cache,
      credentials: request.credentials,
      headers: new Headers(request.headers),
      method: request.method,
      redirect: request.redirect,
      referrerPolicy: request.referrerPolicy,
      signal: request.signal,
      url: request.url
    });
    if (request.url === casdoorConfig.tokenEndpoint) {
      return jsonResponse(
        tokenResponse({
          accessToken: "restored-casdoor-access-token",
          refreshCredential: "rotated-casdoor-refresh"
        })
      );
    }
    if (request.url === casdoorConfig.revocationEndpoint) {
      return jsonResponse({ data: "", status: "ok" });
    }
    return new Response(null, { status: 404 });
  };
  const client = createEnterpriseOIDCTokenClient({
    config: casdoorConfig,
    fetch,
    now: () => nowUnixMs,
    requestTimeoutMs: 1_000
  });

  await client.revoke({
    clientId: casdoorConfig.clientId,
    refreshCredential: "restored-casdoor-refresh"
  });

  assert.equal(requests.length, 2);
  const refresh = new URLSearchParams(requests[0]?.body);
  assert.equal(requests[0]?.url, casdoorConfig.tokenEndpoint);
  assert.equal(refresh.get("client_id"), casdoorConfig.clientId);
  assert.equal(refresh.get("grant_type"), "refresh_token");
  assert.equal(refresh.get("refresh_token"), "restored-casdoor-refresh");
  assert.equal(refresh.has("client_secret"), false);
  assert.equal(requests[1]?.url, casdoorConfig.revocationEndpoint);
  assert.equal(
    requests[1]?.headers.get("authorization"),
    "Bearer restored-casdoor-access-token"
  );
});

test("enterprise token client rejects unsafe algorithms and invalid identity or time claims", async (t) => {
  const signing = await createSigningFixture("RS256", "rsa-key-1");
  const accessToken = "claim-test-access-token";
  const cases: Array<{
    createIDToken(): Promise<string>;
    name: string;
  }> = [
    {
      name: "HMAC algorithm confusion",
      createIDToken: () => signHMACIDToken(accessToken)
    },
    {
      name: "wrong issuer",
      createIDToken: () =>
        signIDToken(signing, {
          accessToken,
          issuer: "https://other-id.example.test/"
        })
    },
    {
      name: "wrong audience",
      createIDToken: () =>
        signIDToken(signing, {
          accessToken,
          audience: "different-desktop-client"
        })
    },
    {
      name: "wrong authorized party",
      createIDToken: () =>
        signIDToken(signing, {
          accessToken,
          audience: [tokenClientConfig.clientId, "another-audience"],
          authorizedParty: "another-audience"
        })
    },
    {
      name: "missing authorized party for multiple audiences",
      createIDToken: () =>
        signIDToken(signing, {
          accessToken,
          audience: [tokenClientConfig.clientId, "another-audience"],
          authorizedParty: null
        })
    },
    {
      name: "expired",
      createIDToken: () =>
        signIDToken(signing, {
          accessToken,
          expiresAt: nowUnixSeconds - 600
        })
    },
    {
      name: "not active yet",
      createIDToken: () =>
        signIDToken(signing, {
          accessToken,
          notBefore: nowUnixSeconds + 600
        })
    },
    {
      name: "issued in the future",
      createIDToken: () =>
        signIDToken(signing, {
          accessToken,
          issuedAt: nowUnixSeconds + 600
        })
    },
    {
      name: "wrong nonce",
      createIDToken: () =>
        signIDToken(signing, { accessToken, nonce: "different-nonce" })
    },
    {
      name: "wrong access token hash",
      createIDToken: () =>
        signIDToken(signing, { accessToken, tokenHash: "invalid-at-hash" })
    }
  ];

  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const idToken = await entry.createIDToken();
      const mock = createMockOIDCFetch({
        jwks: () => jsonResponse({ keys: [signing.publicJwk] }),
        token: () =>
          jsonResponse(
            tokenResponse({
              accessToken,
              idToken,
              refreshCredential: "claim-test-refresh"
            })
          )
      });
      await assert.rejects(
        createClient(mock.fetch).exchangeAuthorizationCode(
          authorizationCodeInput()
        )
      );
    });
  }
});

test("enterprise token client ignores certificate metadata from the configured JWKS", async () => {
  const signing = await createSigningFixture("RS256", "rsa-key-with-x5c");
  const accessToken = "certificate-jwk-access-token";
  const idToken = await signIDToken(signing, { accessToken });
  const mock = createMockOIDCFetch({
    jwks: () =>
      jsonResponse({
        keys: [{ ...signing.publicJwk, x5c: ["untrusted-certificate"] }]
      }),
    token: () =>
      jsonResponse(
        tokenResponse({
          accessToken,
          idToken,
          refreshCredential: "certificate-jwk-refresh"
        })
      )
  });

  const result = await createClient(mock.fetch).exchangeAuthorizationCode(
    authorizationCodeInput()
  );

  assert.equal(result.accessToken, accessToken);
  assert.equal(result.subject, expectedSubject);
});

test("enterprise token client caches JWKS and refreshes it once for an unknown kid", async () => {
  const firstSigning = await createSigningFixture("RS256", "rsa-key-1");
  const rotatedSigning = await createSigningFixture("ES256", "ec-key-2");
  const tokenInputs = [
    { accessToken: "access-1", signing: firstSigning },
    { accessToken: "access-2", signing: firstSigning },
    { accessToken: "access-3", signing: rotatedSigning },
    { accessToken: "access-4", signing: rotatedSigning }
  ];
  const tokenQueue = await Promise.all(
    tokenInputs.map(async ({ accessToken, signing }, index) =>
      tokenResponse({
        accessToken,
        idToken: await signIDToken(signing, { accessToken }),
        refreshCredential: `refresh-${index + 1}`
      })
    )
  );
  const mock = createMockOIDCFetch({
    jwks: (_request, call) =>
      jsonResponse({
        keys:
          call === 1
            ? [firstSigning.publicJwk]
            : [firstSigning.publicJwk, rotatedSigning.publicJwk]
      }),
    token: () => jsonResponse(tokenQueue.shift())
  });
  const client = createClient(mock.fetch);

  for (let index = 0; index < tokenInputs.length; index += 1) {
    const result = await client.exchangeAuthorizationCode({
      ...authorizationCodeInput(),
      code: `authorization-code-${index + 1}`
    });
    assert.equal(result.accessToken, `access-${index + 1}`);
  }

  assert.equal(mock.routeCalls.token, 4);
  assert.equal(
    mock.routeCalls.jwks,
    2,
    "the cached key should be reused and an unknown kid should force one refresh"
  );
});

test("enterprise token client constrains HTTP and rejects malformed or oversized responses", async (t) => {
  assert.throws(
    () =>
      createEnterpriseOIDCTokenClient({
        config: {
          ...tokenClientConfig,
          revocationEndpoint: undefined
        } as unknown as typeof tokenClientConfig,
        fetch: async () => new Response(null, { status: 500 })
      }),
    /revocation endpoint must be an HTTPS URL/u
  );
  assert.throws(() =>
    createEnterpriseOIDCTokenClient({
      config: {
        ...tokenClientConfig,
        tokenEndpoint: "http://id.example.test/oauth2/token"
      },
      fetch: async () => new Response(null, { status: 500 })
    })
  );
  assert.throws(() =>
    createEnterpriseOIDCTokenClient({
      config: {
        ...tokenClientConfig,
        jwksUri: `${tokenClientConfig.jwksUri}#untrusted-fragment`
      },
      fetch: async () => new Response(null, { status: 500 })
    })
  );

  const signing = await createSigningFixture("RS256", "rsa-key-1");
  const validIDToken = await signIDToken(signing);
  const cases: Array<{
    jwks?: () => Response;
    name: string;
    token: () => Response;
  }> = [
    {
      name: "token endpoint redirect",
      token: () =>
        new Response(null, {
          headers: { location: "https://other.example.test/token" },
          status: 302
        })
    },
    {
      name: "malformed token JSON",
      token: () =>
        new Response("{not-json", {
          headers: { "content-type": "application/json" },
          status: 200
        })
    },
    {
      name: "wrong token content type",
      token: () =>
        new Response(
          JSON.stringify(
            tokenResponse({
              accessToken: "short-lived-access-token",
              idToken: validIDToken,
              refreshCredential: "refresh-1"
            })
          ),
          { headers: { "content-type": "text/html" }, status: 200 }
        )
    },
    {
      name: "oversized token response",
      token: () =>
        new Response(`{"padding":"${"x".repeat(2 * 1024 * 1024)}"}`, {
          headers: { "content-type": "application/json" },
          status: 200
        })
    },
    {
      jwks: () => jsonResponse({ keys: "not-an-array" }),
      name: "malformed JWKS",
      token: () =>
        jsonResponse(
          tokenResponse({
            accessToken: "short-lived-access-token",
            idToken: validIDToken,
            refreshCredential: "refresh-1"
          })
        )
    },
    {
      jwks: () =>
        new Response(`{"keys":[],"padding":"${"x".repeat(2 * 1024 * 1024)}"}`, {
          headers: { "content-type": "application/json" },
          status: 200
        }),
      name: "oversized JWKS",
      token: () =>
        jsonResponse(
          tokenResponse({
            accessToken: "short-lived-access-token",
            idToken: validIDToken,
            refreshCredential: "refresh-1"
          })
        )
    }
  ];

  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const mock = createMockOIDCFetch({
        jwks: entry.jwks ?? (() => jsonResponse({ keys: [signing.publicJwk] })),
        token: entry.token
      });
      await assert.rejects(
        createClient(mock.fetch).exchangeAuthorizationCode(
          authorizationCodeInput()
        )
      );
      for (const request of mock.calls) {
        assertSafeOutboundRequest(request);
      }
    });
  }
});

test("enterprise token client aborts a request at its configured timeout", async () => {
  let observedSignal: AbortSignal | undefined;
  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const request = new Request(input, init);
    observedSignal = request.signal;
    return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener(
        "abort",
        () => reject(request.signal.reason),
        { once: true }
      );
    });
  };
  const client = createEnterpriseOIDCTokenClient({
    config: tokenClientConfig,
    fetch,
    now: () => nowUnixMs,
    requestTimeoutMs: 10
  });

  await assert.rejects(
    client.exchangeAuthorizationCode(authorizationCodeInput())
  );
  assert.equal(observedSignal?.aborted, true);
});

test("enterprise token client forwards the session refresh abort signal", async () => {
  let observedSignal: AbortSignal | undefined;
  let signalRequestStarted!: () => void;
  const requestStarted = new Promise<void>((resolve) => {
    signalRequestStarted = resolve;
  });
  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const request = new Request(input, init);
    observedSignal = request.signal;
    signalRequestStarted();
    return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener(
        "abort",
        () => reject(request.signal.reason),
        { once: true }
      );
    });
  };
  const client = createEnterpriseOIDCTokenClient({
    config: tokenClientConfig,
    fetch,
    now: () => nowUnixMs,
    requestTimeoutMs: 30_000
  });
  const abortController = new AbortController();
  const refresh = client.refresh({
    clientId: tokenClientConfig.clientId,
    expectedSubject,
    refreshCredential: "refresh-credential-1",
    signal: abortController.signal
  });

  await requestStarted;
  abortController.abort(new Error("CANARY_ABORT_REASON"));
  const error = await rejectedError(refresh);

  assert.equal(observedSignal?.aborted, true);
  assert.match(String(error), /token request failed/u);
  assert.doesNotMatch(String(error), /CANARY_ABORT_REASON/u);
});

test("enterprise token client aborts its refresh waiter without cancelling shared JWKS work", async () => {
  const signing = await createSigningFixture("RS256", "abort-waiter-key");
  const accessToken = "abort-waiter-access";
  const idToken = await signIDToken(signing, {
    accessToken,
    nonce: null
  });
  let observedJwksSignal: AbortSignal | undefined;
  let releaseJwks!: () => void;
  let signalJwksStarted!: () => void;
  const jwksStarted = new Promise<void>((resolve) => {
    signalJwksStarted = resolve;
  });
  const jwksWait = new Promise<void>((resolve) => {
    releaseJwks = resolve;
  });
  const mock = createMockOIDCFetch({
    async jwks(request) {
      observedJwksSignal = request.signal;
      signalJwksStarted();
      await jwksWait;
      return jsonResponse({ keys: [signing.publicJwk] });
    },
    revoke: () => new Response(null, { status: 200 }),
    token: () =>
      jsonResponse(
        tokenResponse({
          accessToken,
          idToken,
          refreshCredential: "abort-waiter-rotated-refresh"
        })
      )
  });
  const client = createClient(mock.fetch);
  const abortController = new AbortController();
  const refresh = client.refresh({
    clientId: tokenClientConfig.clientId,
    expectedSubject,
    refreshCredential: "abort-waiter-source-refresh",
    signal: abortController.signal
  });

  await jwksStarted;
  abortController.abort(new Error("CANARY_JWKS_ABORT_REASON"));
  releaseJwks();
  const error = await rejectedError(refresh);

  assert.equal(observedJwksSignal?.aborted, false);
  assert.match(String(error), /ID token verification failed/u);
  assert.doesNotMatch(String(error), /CANARY_JWKS_ABORT_REASON/u);
  assert.equal(mock.routeCalls.jwks, 1);
  assert.equal(mock.routeCalls.revoke, 1);
  assert.match(
    mock.calls.find(
      (request) => request.url === tokenClientConfig.revocationEndpoint
    )?.body ?? "",
    /abort-waiter-rotated-refresh/u
  );
});

test("enterprise token client never exposes provider error bodies or credentials", async () => {
  const canary =
    "CANARY_REFRESH_TOKEN=super-secret /private/identity/provider/config";
  const mock = createMockOIDCFetch({
    token: () =>
      jsonResponse(
        {
          error: "invalid_grant",
          error_description: canary
        },
        400
      )
  });
  const error = await rejectedError(
    createClient(mock.fetch).exchangeAuthorizationCode(authorizationCodeInput())
  );
  const visible = String(error);

  assert.doesNotMatch(visible, /CANARY_REFRESH_TOKEN/u);
  assert.doesNotMatch(visible, /super-secret/u);
  assert.doesNotMatch(visible, /\/private\/identity/u);
  assert.doesNotMatch(visible, /invalid_grant/u);

  const cleanupCanary =
    "CANARY_REVOCATION=rotated-refresh /private/provider/revoke";
  const cleanupMock = createMockOIDCFetch({
    revoke: () => {
      throw new Error(cleanupCanary);
    },
    token: () =>
      jsonResponse(
        tokenResponse({
          accessToken: "cleanup-access-token",
          idToken: "invalid.header.signature",
          refreshCredential: "cleanup-refresh-credential"
        })
      )
  });
  const cleanupError = await rejectedError(
    createClient(cleanupMock.fetch).exchangeAuthorizationCode(
      authorizationCodeInput()
    )
  );
  const structured = JSON.stringify(cleanupError);

  assert.equal(cleanupError instanceof AggregateError, false);
  assert.doesNotMatch(String(cleanupError), /CANARY_REVOCATION/u);
  assert.doesNotMatch(structured, /CANARY_REVOCATION/u);
  assert.doesNotMatch(structured, /rotated-refresh/u);
  assert.doesNotMatch(structured, /\/private\/provider/u);
});
