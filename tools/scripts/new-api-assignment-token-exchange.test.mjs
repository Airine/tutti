import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  AssignmentTokenExchangeContractError,
  assertAssignmentTokenRevocationScope,
  assertAssignmentTokenExchangeScope,
  decodeAssignmentTokenExchangeError,
  decodeAssignmentTokenExchangeRequest,
  decodeAssignmentTokenExchangeResponse,
  decodeAssignmentTokenRevocationRequest,
  decodeAssignmentTokenRevocationResponse,
  redactAssignmentTokenExchangeResponse
} from "../enterprise-sandbox/new-api-token-exchange/contract.mjs";
import { verifyNewAPITokenExchangeDeployment } from "../enterprise-sandbox/new-api-token-exchange/kubernetes/verify-manifest.mjs";

const now = Date.UTC(2026, 6, 21, 17, 0, 0);
const assignmentPolicyScript = fileURLToPath(
  new URL(
    "../enterprise-sandbox/new-api-token-exchange/kubernetes/assignment-policy.sh",
    import.meta.url
  )
);
const request = Object.freeze({
  audience: "new-api",
  correlationId: "correlation-1",
  requestedProtocols: ["openai-responses", "anthropic-messages"],
  schemaVersion: 1
});
const response = Object.freeze({
  accessToken: "assignment-contract-token-not-a-real-credential-0001",
  allowedModels: ["codex-contract", "claude-contract"],
  allowedProtocols: ["openai-responses"],
  assignmentId: "assignment-1",
  audience: "new-api",
  auditRecordId: "audit-1",
  exchangeId: "exchange-1",
  expiresAt: new Date(now + 60_000).toISOString(),
  oidcSubject: "casdoor-subject-1",
  policyVersion: 3,
  runtimeSessionId: "runtime-1",
  schemaVersion: 1,
  tokenType: "Bearer"
});

test("assignment token-exchange contract derives a bounded short-lived scope", () => {
  const decodedRequest = decodeAssignmentTokenExchangeRequest(request);
  const decodedResponse = assertAssignmentTokenExchangeScope({
    request,
    response,
    now: () => now
  });

  assert.equal(decodedRequest.audience, "new-api");
  assert.equal(decodedResponse.assignmentId, "assignment-1");
  assert.equal(decodedResponse.accessToken, response.accessToken);
  assert.deepEqual(decodedResponse.allowedProtocols, ["openai-responses"]);
});

test("assignment token-exchange contract rejects caller-controlled authority and scope drift", () => {
  const invalidRequests = [
    { ...request, assignmentId: "another-assignment" },
    { ...request, requestedProtocols: [] },
    {
      ...request,
      requestedProtocols: ["openai-responses", "openai-responses"]
    },
    { ...request, audience: "other-api" }
  ];
  for (const value of invalidRequests) {
    assert.throws(
      () => decodeAssignmentTokenExchangeRequest(value),
      AssignmentTokenExchangeContractError
    );
  }
  for (const value of [
    { ...response, tokenType: "Basic" },
    { ...response, expiresAt: new Date(now).toISOString() },
    { ...response, expiresAt: new Date(now + 5 * 60_000 + 1).toISOString() },
    { ...response, allowedModels: ["codex-contract", "codex-contract"] },
    { ...response, accessToken: "too-short" }
  ]) {
    assert.throws(
      () => decodeAssignmentTokenExchangeResponse(value, { now: () => now }),
      AssignmentTokenExchangeContractError
    );
  }
  assert.equal(
    decodeAssignmentTokenExchangeResponse(
      { ...response, expiresAt: new Date(now + 14_000).toISOString() },
      { now: () => now }
    ).expiresAt,
    new Date(now + 14_000).toISOString()
  );
  assert.throws(
    () =>
      assertAssignmentTokenExchangeScope({
        request: { ...request, requestedProtocols: ["anthropic-messages"] },
        response,
        now: () => now
      }),
    AssignmentTokenExchangeContractError
  );
});

test("redacted assignment token-exchange evidence never contains the credential", () => {
  const safe = redactAssignmentTokenExchangeResponse(response, {
    now: () => now
  });
  const serialized = JSON.stringify(safe);
  assert.equal(safe.credential, "redacted");
  assert.equal("accessToken" in safe, false);
  assert.doesNotMatch(serialized, /assignment-contract-token/u);
});

test("assignment token-exchange errors are exact, bounded, and correlated", () => {
  assert.deepEqual(
    decodeAssignmentTokenExchangeError({
      error: "policy_denied",
      requestId: `req_${"a".repeat(32)}`
    }),
    {
      error: "policy_denied",
      requestId: `req_${"a".repeat(32)}`
    }
  );
  for (const value of [
    { error: "database_error", requestId: `req_${"a".repeat(32)}` },
    { error: "policy_denied", requestId: "request-1" },
    {
      detail: "assignment exists",
      error: "policy_denied",
      requestId: `req_${"a".repeat(32)}`
    }
  ]) {
    assert.throws(
      () => decodeAssignmentTokenExchangeError(value),
      AssignmentTokenExchangeContractError
    );
  }
});

test("assignment token revocation is exact, lifecycle-bounded, and correlated", () => {
  const revocationRequest = {
    correlationId: "correlation-revoke-1",
    reason: "runtime-stopped",
    schemaVersion: 1
  };
  const revocationResponse = {
    assignmentId: "assignment-1",
    auditRecordId: "audit-revocation-1",
    correlationId: "correlation-revoke-1",
    revokedTokens: 2,
    runtimeSessionId: "runtime-1",
    schemaVersion: 1
  };
  assert.deepEqual(
    assertAssignmentTokenRevocationScope({
      request: revocationRequest,
      response: revocationResponse
    }),
    revocationResponse
  );
  assert.throws(
    () =>
      decodeAssignmentTokenRevocationRequest({
        ...revocationRequest,
        reason: "operator supplied detail"
      }),
    AssignmentTokenExchangeContractError
  );
  assert.throws(
    () =>
      decodeAssignmentTokenRevocationResponse({
        ...revocationResponse,
        revokedTokens: -1
      }),
    AssignmentTokenExchangeContractError
  );
  assert.throws(
    () =>
      assertAssignmentTokenRevocationScope({
        request: revocationRequest,
        response: { ...revocationResponse, correlationId: "other" }
      }),
    AssignmentTokenExchangeContractError
  );
});

test("private New API exchange deployment has no public route or token-table grant", async () => {
  const result = await verifyNewAPITokenExchangeDeployment();
  assert.equal(result.status, "ok");
  assert.equal(result.listener, "mTLS-only");
});

test("private New API exchange smoke asserts a bounded correlated denial", async () => {
  await assert.rejects(
    () =>
      verifyNewAPITokenExchangeDeployment({
        contractSmokeText: "exchange returned bounded correlated denial"
      }),
    /bounded, correlated private denial/u
  );
});

test("assignment policy operator rejects ambiguous authority before Kubernetes access", () => {
  const invalidCases = [
    ["assignment-a", "subject-a", "model-a,model-a", "openai-responses"],
    ["assignment-a", "subject-a", "model-a", "openai-responses,unknown"],
    ["Assignment-a", "subject-a", "model-a", "openai-responses"],
    ["assignment-a", "subject-a", "model-a,,model-b", "openai-responses"]
  ];
  for (const [assignmentId, subject, models, protocols] of invalidCases) {
    const result = spawnSync(
      "sh",
      [
        assignmentPolicyScript,
        assignmentId,
        subject,
        models,
        protocols,
        "vip",
        "1000",
        "60",
        "1"
      ],
      {
        encoding: "utf8",
        env: { ...process.env, KUBECTL: "/definitely-not-kubectl" }
      }
    );
    assert.equal(result.status, 64, result.stderr);
    assert.doesNotMatch(
      `${result.stdout}${result.stderr}`,
      /definitely-not-kubectl/u
    );
  }

  const unapprovedGroup = spawnSync(
    "sh",
    [
      assignmentPolicyScript,
      "assignment-a",
      "subject-a",
      "gpt-5.5",
      "openai-responses",
      "default",
      "1000",
      "60",
      "1"
    ],
    {
      encoding: "utf8",
      env: { ...process.env, KUBECTL: "/definitely-not-kubectl" }
    }
  );
  assert.equal(unapprovedGroup.status, 64, unapprovedGroup.stderr);
  assert.match(unapprovedGroup.stderr, /approved vip New API routing group/u);
  assert.doesNotMatch(
    `${unapprovedGroup.stdout}${unapprovedGroup.stderr}`,
    /definitely-not-kubectl/u
  );

  const valid = spawnSync(
    "sh",
    [
      assignmentPolicyScript,
      "assignment-a",
      "subject-a",
      "gpt-5.5",
      "openai-responses,anthropic-messages",
      "vip",
      "1000",
      "60",
      "1001"
    ],
    {
      encoding: "utf8",
      env: { ...process.env, KUBECTL: "/definitely-not-kubectl" }
    }
  );
  assert.notEqual(valid.status, 64, valid.stderr);
  assert.match(valid.stderr, /definitely-not-kubectl/u);
});
