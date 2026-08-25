#!/usr/bin/env node
import {
  assertAssignmentTokenRevocationScope,
  assertAssignmentTokenExchangeScope,
  redactAssignmentTokenExchangeResponse
} from "./contract.mjs";

const now = Date.UTC(2026, 6, 21, 17, 0, 0);
const request = {
  audience: "new-api",
  correlationId: "contract-verification",
  requestedProtocols: ["openai-responses", "anthropic-messages"],
  schemaVersion: 1
};
const response = {
  accessToken: "assignment-contract-token-not-a-real-credential-0001",
  allowedModels: ["codex-contract", "claude-contract"],
  allowedProtocols: ["openai-responses", "anthropic-messages"],
  assignmentId: "assignment-contract",
  audience: "new-api",
  auditRecordId: "audit-contract",
  exchangeId: "exchange-contract",
  expiresAt: new Date(now + 60_000).toISOString(),
  oidcSubject: "subject-contract",
  policyVersion: 1,
  runtimeSessionId: "runtime-contract",
  schemaVersion: 1,
  tokenType: "Bearer"
};

const verified = assertAssignmentTokenExchangeScope({
  request,
  response,
  now: () => now
});
assertAssignmentTokenRevocationScope({
  request: {
    correlationId: "contract-revocation",
    reason: "runtime-stopped",
    schemaVersion: 1
  },
  response: {
    assignmentId: "assignment-contract",
    auditRecordId: "audit-revocation-contract",
    correlationId: "contract-revocation",
    revokedTokens: 1,
    runtimeSessionId: "runtime-contract",
    schemaVersion: 1
  }
});
const evidence = redactAssignmentTokenExchangeResponse(
  {
    ...response,
    expiresAt: verified.expiresAt
  },
  { now: () => now }
);
if (JSON.stringify(evidence).includes(response.accessToken)) {
  throw new Error("assignment exchange verification leaked a credential");
}
process.stdout.write(
  `${JSON.stringify(
    {
      contract: "tutti.new-api.assignment-token-exchange",
      exchangeId: evidence.exchangeId,
      schemaVersion: evidence.schemaVersion,
      status: "ok"
    },
    null,
    2
  )}\n`
);
