import assert from "node:assert/strict";
import test from "node:test";
import {
  constantTimeContextHashEqual,
  createStoredRefreshCredentialContext,
  decodeStoredRefreshCredential,
  deriveStoredRefreshCredentialStorageKey,
  encodeStoredRefreshCredential,
  maximumStoredRefreshCredentialLength,
  storedRefreshCredentialV2Magic,
  type StoredRefreshCredentialContextInput,
  type StoredRefreshCredentialV2
} from "./oidcCredentialBinding.ts";

const contextInput: StoredRefreshCredentialContextInput = {
  clientId: "tutti-enterprise-desktop",
  credentialKey: "enterprise-oidc",
  issuer: "https://id.example.test/tenant",
  revocationEndpoint:
    "https://ID.example.test:443/oauth/../oauth/revoke?tenant=interns",
  tokenEndpoint:
    "https://ID.example.test:443/oauth/../oauth/token?tenant=interns"
};

test("stored refresh credential V2 binds canonical enterprise context", () => {
  const context = createStoredRefreshCredentialContext(contextInput);
  assert.deepEqual(context, {
    clientId: "tutti-enterprise-desktop",
    contextHash: context.contextHash,
    credentialKey: "enterprise-oidc",
    issuer: "https://id.example.test/tenant",
    revocationEndpoint: "https://id.example.test/oauth/revoke?tenant=interns",
    storageKey: context.storageKey,
    tokenEndpoint: "https://id.example.test/oauth/token?tenant=interns"
  });
  assert.match(context.contextHash, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(
    context.storageKey,
    deriveStoredRefreshCredentialStorageKey(context.contextHash)
  );
  assert.match(
    context.storageKey,
    /^tutti-oidc-refresh-v2:[A-Za-z0-9_-]{43}$/u
  );

  const equivalent = createStoredRefreshCredentialContext({
    ...contextInput,
    revocationEndpoint: "https://id.example.test/oauth/revoke?tenant=interns",
    tokenEndpoint: "https://id.example.test/oauth/token?tenant=interns"
  });
  assert.equal(equivalent.contextHash, context.contextHash);
  assert.equal(equivalent.storageKey, context.storageKey);

  for (const changed of [
    { ...contextInput, issuer: "https://other-id.example.test/tenant" },
    { ...contextInput, clientId: "another-client" },
    { ...contextInput, tokenEndpoint: "https://id.example.test/oauth/token-2" },
    {
      ...contextInput,
      revocationEndpoint: "https://id.example.test/oauth/revoke-2"
    },
    { ...contextInput, revocationEndpoint: null },
    { ...contextInput, credentialKey: "another-credential-key" }
  ] satisfies StoredRefreshCredentialContextInput[]) {
    const other = createStoredRefreshCredentialContext(changed);
    assert.notEqual(other.contextHash, context.contextHash);
    assert.notEqual(other.storageKey, context.storageKey);
    assert.equal(other.storageKey.length, context.storageKey.length);
  }
});

test("stored refresh credential V2 round trips only under its expected context", () => {
  const context = createStoredRefreshCredentialContext(contextInput);
  const binding: StoredRefreshCredentialV2 = {
    contextHash: context.contextHash,
    refreshCredential: "rotating-refresh-credential",
    subject: "oidc-subject-1",
    version: 2
  };
  const encoded = encodeStoredRefreshCredential(binding);

  assert.equal(encoded.startsWith(storedRefreshCredentialV2Magic), true);
  assert.equal(storedRefreshCredentialV2Magic.endsWith("\n"), true);
  assert.equal(encoded.length <= maximumStoredRefreshCredentialLength, true);
  assert.deepEqual(
    decodeStoredRefreshCredential(encoded, context.contextHash),
    binding
  );

  const other = createStoredRefreshCredentialContext({
    ...contextInput,
    issuer: "https://other-id.example.test/tenant"
  });
  assert.throws(
    () => decodeStoredRefreshCredential(encoded, other.contextHash),
    /binding is invalid/u
  );
});

test("stored refresh credential V2 rejects V1, future, malformed, and noncanonical envelopes", () => {
  const context = createStoredRefreshCredentialContext(contextInput);
  const body = {
    contextHash: context.contextHash,
    refreshCredential: "refresh-secret",
    subject: "subject-1",
    version: 2
  } as const;
  const canonical = encodeStoredRefreshCredential(body);
  const canary = "CANARY_REFRESH_SECRET";
  const invalidValues = [
    JSON.stringify({
      refreshCredential: canary,
      subject: "subject-1",
      version: 1
    }),
    canonical.replace("V2\n", "V3\n"),
    `${storedRefreshCredentialV2Magic}${JSON.stringify({ ...body, version: 3 })}`,
    `${storedRefreshCredentialV2Magic}{`,
    `${storedRefreshCredentialV2Magic}${JSON.stringify({
      ...body,
      extra: true
    })}`,
    `${storedRefreshCredentialV2Magic}${JSON.stringify({
      contextHash: body.contextHash,
      refreshCredential: body.refreshCredential,
      version: 2
    })}`,
    `${storedRefreshCredentialV2Magic} ${JSON.stringify(body)}`,
    `${storedRefreshCredentialV2Magic}${JSON.stringify({
      subject: body.subject,
      refreshCredential: body.refreshCredential,
      contextHash: body.contextHash,
      version: 2
    })}`,
    `${storedRefreshCredentialV2Magic}{"contextHash":"${body.contextHash}","refreshCredential":"first","refreshCredential":"second","subject":"subject-1","version":2}`,
    `${storedRefreshCredentialV2Magic}${JSON.stringify({
      ...body,
      contextHash: "A".repeat(43)
    })}`,
    `${storedRefreshCredentialV2Magic}${JSON.stringify({
      ...body,
      refreshCredential: "contains whitespace"
    })}`,
    `${storedRefreshCredentialV2Magic}${JSON.stringify({
      ...body,
      subject: " subject-1"
    })}`,
    "x".repeat(maximumStoredRefreshCredentialLength + 1)
  ];

  for (const value of invalidValues) {
    let error: unknown;
    try {
      decodeStoredRefreshCredential(value, context.contextHash);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error);
    assert.doesNotMatch(String(error), new RegExp(canary, "u"));
  }
});

test("stored refresh credential V2 encoder enforces its exact schema", () => {
  const context = createStoredRefreshCredentialContext(contextInput);
  for (const value of [
    {
      contextHash: context.contextHash,
      refreshCredential: "refresh",
      subject: "subject",
      version: 1
    },
    {
      contextHash: context.contextHash,
      extra: true,
      refreshCredential: "refresh",
      subject: "subject",
      version: 2
    },
    {
      contextHash: context.contextHash,
      refreshCredential: "refresh",
      subject: "subject\n",
      version: 2
    }
  ]) {
    assert.throws(() =>
      encodeStoredRefreshCredential(
        value as unknown as StoredRefreshCredentialV2
      )
    );
  }
});

test("stored refresh credential context rejects ambiguous or insecure input", () => {
  for (const input of [
    { ...contextInput, issuer: "http://id.example.test/tenant" },
    { ...contextInput, issuer: "https://id.example.test/tenant?query=1" },
    { ...contextInput, issuer: "https://id.example.test/tenant#fragment" },
    { ...contextInput, tokenEndpoint: "https://user@id.example.test/token" },
    {
      ...contextInput,
      tokenEndpoint: "https://id.example.test/token#fragment"
    },
    { ...contextInput, revocationEndpoint: "not-a-url" },
    { ...contextInput, clientId: " client" },
    { ...contextInput, clientId: "client\n" },
    { ...contextInput, credentialKey: " credential" },
    { ...contextInput, credentialKey: "credential\0key" }
  ] satisfies StoredRefreshCredentialContextInput[]) {
    assert.throws(
      () => createStoredRefreshCredentialContext(input),
      /context is invalid/u
    );
  }
});

test("context hash comparison rejects malformed and noncanonical encodings", () => {
  const left = createStoredRefreshCredentialContext(contextInput).contextHash;
  const right = createStoredRefreshCredentialContext({
    ...contextInput,
    clientId: "another-client"
  }).contextHash;
  assert.equal(constantTimeContextHashEqual(left, left), true);
  assert.equal(constantTimeContextHashEqual(left, right), false);
  for (const malformed of [
    "",
    "A".repeat(42),
    "A".repeat(44),
    `${"A".repeat(42)}!`,
    "_".repeat(43),
    null,
    undefined
  ]) {
    assert.equal(constantTimeContextHashEqual(left, malformed), false);
  }
  assert.throws(() => deriveStoredRefreshCredentialStorageKey("_".repeat(43)));
});
