const maximumTextBytes = 4_096;
const maximumAccessTokenBytes = 16 * 1024;
const maximumModels = 256;
const maximumTokenLifetimeMs = 5 * 60 * 1_000;
const allowedAudiences = new Set(["new-api"]);
const allowedProtocols = new Set(["anthropic-messages", "openai-responses"]);
const allowedRevocationReasons = new Set([
  "assignment-closed",
  "assignment-paused",
  "contract-smoke",
  "contract-smoke-expiry",
  "identity-revoked",
  "offboarding",
  "runtime-stopped"
]);
const allowedErrorCodes = new Set([
  "caller_not_authenticated",
  "policy_denied",
  "upstream_unavailable"
]);

/**
 * Decodes the body sent by an assignment VM LLM proxy to the private New API
 * token-exchange ingress. Assignment, subject, session, policy, and quotas are
 * derived from the mTLS workload identity; callers must not provide them.
 */
export function decodeAssignmentTokenExchangeRequest(value) {
  const record = readExactRecord(value, "assignment token exchange request", [
    "audience",
    "correlationId",
    "requestedProtocols",
    "schemaVersion"
  ]);
  if (record.schemaVersion !== 1) {
    fail("assignment token exchange request.schemaVersion is unsupported");
  }
  const audience = readAudience(record.audience, "request.audience");
  const requestedProtocols = readProtocols(
    record.requestedProtocols,
    "request.requestedProtocols"
  );
  return Object.freeze({
    audience,
    correlationId: readIdentifier(
      record.correlationId,
      "request.correlationId"
    ),
    requestedProtocols: Object.freeze(requestedProtocols),
    schemaVersion: 1
  });
}

/**
 * Decodes a private exchange result before the VM proxy uses its short-lived
 * access token. This decoder deliberately accepts the credential only at the
 * trusted proxy boundary; callers must never serialize the result or project
 * it to a desktop/workspace process.
 */
export function decodeAssignmentTokenExchangeResponse(
  value,
  { now = Date.now } = {}
) {
  const record = readExactRecord(value, "assignment token exchange response", [
    "accessToken",
    "allowedModels",
    "allowedProtocols",
    "assignmentId",
    "audience",
    "auditRecordId",
    "exchangeId",
    "expiresAt",
    "oidcSubject",
    "policyVersion",
    "runtimeSessionId",
    "schemaVersion",
    "tokenType"
  ]);
  if (record.schemaVersion !== 1) {
    fail("assignment token exchange response.schemaVersion is unsupported");
  }
  if (record.tokenType !== "Bearer") {
    fail("assignment token exchange response.tokenType must be Bearer");
  }
  const expiresAt = readTimestamp(record.expiresAt, "response.expiresAt");
  const expiresAtUnixMs = Date.parse(expiresAt);
  const currentTime = readNow(now);
  const tokenLifetimeMs = expiresAtUnixMs - currentTime;
  // The issuer policy enforces a 15-second minimum *issued* lifetime. This
  // boundary sees the credential only after database and network latency, so
  // requiring 15 seconds still remaining would reject every 15-second token.
  // Without an issuedAt field the consumer can prove only that the token is
  // unexpired and never extends beyond the five-minute contract ceiling.
  if (tokenLifetimeMs <= 0 || tokenLifetimeMs > maximumTokenLifetimeMs) {
    fail(
      "assignment token exchange response.expiresAt is outside the short-lived window"
    );
  }
  return Object.freeze({
    accessToken: readAccessToken(record.accessToken),
    allowedModels: Object.freeze(
      readUniqueIdentifiers(record.allowedModels, "response.allowedModels")
    ),
    allowedProtocols: Object.freeze(
      readProtocols(record.allowedProtocols, "response.allowedProtocols")
    ),
    assignmentId: readIdentifier(record.assignmentId, "response.assignmentId"),
    audience: readAudience(record.audience, "response.audience"),
    auditRecordId: readIdentifier(
      record.auditRecordId,
      "response.auditRecordId"
    ),
    exchangeId: readIdentifier(record.exchangeId, "response.exchangeId"),
    expiresAt,
    oidcSubject: readIdentifier(record.oidcSubject, "response.oidcSubject"),
    policyVersion: readPositiveInteger(
      record.policyVersion,
      "response.policyVersion"
    ),
    runtimeSessionId: readIdentifier(
      record.runtimeSessionId,
      "response.runtimeSessionId"
    ),
    schemaVersion: 1,
    tokenType: "Bearer"
  });
}

export function assertAssignmentTokenExchangeScope({ request, response, now }) {
  const decodedRequest = decodeAssignmentTokenExchangeRequest(request);
  const decodedResponse = decodeAssignmentTokenExchangeResponse(response, {
    ...(now ? { now } : {})
  });
  if (
    decodedRequest.audience !== decodedResponse.audience ||
    decodedResponse.allowedProtocols.length === 0 ||
    decodedResponse.allowedProtocols.some(
      (protocol) => !decodedRequest.requestedProtocols.includes(protocol)
    )
  ) {
    fail("assignment token exchange response does not match its request scope");
  }
  return decodedResponse;
}

export function decodeAssignmentTokenExchangeError(value) {
  const record = readExactRecord(value, "assignment token exchange error", [
    "error",
    "requestId"
  ]);
  if (
    typeof record.error !== "string" ||
    !allowedErrorCodes.has(record.error)
  ) {
    fail("assignment token exchange error.error is unsupported");
  }
  if (
    typeof record.requestId !== "string" ||
    !/^req_[a-f0-9]{32}$/u.test(record.requestId)
  ) {
    fail("assignment token exchange error.requestId is invalid");
  }
  return Object.freeze({
    error: record.error,
    requestId: record.requestId
  });
}

export function decodeAssignmentTokenRevocationRequest(value) {
  const record = readExactRecord(value, "assignment token revocation request", [
    "correlationId",
    "reason",
    "schemaVersion"
  ]);
  if (record.schemaVersion !== 1) {
    fail("assignment token revocation request.schemaVersion is unsupported");
  }
  if (
    typeof record.reason !== "string" ||
    !allowedRevocationReasons.has(record.reason)
  ) {
    fail("assignment token revocation request.reason is unsupported");
  }
  return Object.freeze({
    correlationId: readIdentifier(
      record.correlationId,
      "revocationRequest.correlationId"
    ),
    reason: record.reason,
    schemaVersion: 1
  });
}

export function decodeAssignmentTokenRevocationResponse(value) {
  const record = readExactRecord(
    value,
    "assignment token revocation response",
    [
      "assignmentId",
      "auditRecordId",
      "correlationId",
      "revokedTokens",
      "runtimeSessionId",
      "schemaVersion"
    ]
  );
  if (record.schemaVersion !== 1) {
    fail("assignment token revocation response.schemaVersion is unsupported");
  }
  if (!Number.isSafeInteger(record.revokedTokens) || record.revokedTokens < 0) {
    fail("assignment token revocation response.revokedTokens is invalid");
  }
  return Object.freeze({
    assignmentId: readIdentifier(
      record.assignmentId,
      "revocationResponse.assignmentId"
    ),
    auditRecordId: readIdentifier(
      record.auditRecordId,
      "revocationResponse.auditRecordId"
    ),
    correlationId: readIdentifier(
      record.correlationId,
      "revocationResponse.correlationId"
    ),
    revokedTokens: record.revokedTokens,
    runtimeSessionId: readIdentifier(
      record.runtimeSessionId,
      "revocationResponse.runtimeSessionId"
    ),
    schemaVersion: 1
  });
}

export function assertAssignmentTokenRevocationScope({ request, response }) {
  const decodedRequest = decodeAssignmentTokenRevocationRequest(request);
  const decodedResponse = decodeAssignmentTokenRevocationResponse(response);
  if (decodedRequest.correlationId !== decodedResponse.correlationId) {
    fail("assignment token revocation response does not match its request");
  }
  return decodedResponse;
}

/** Redacts the credential before an audit/event/test result is emitted. */
export function redactAssignmentTokenExchangeResponse(value, options) {
  const decoded = decodeAssignmentTokenExchangeResponse(value, options);
  const { accessToken: _accessToken, ...safe } = decoded;
  return Object.freeze({ ...safe, credential: "redacted" });
}

function readExactRecord(value, label, keys) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    fail(`${label} must be a plain object`);
  }
  const actualKeys = Object.keys(value).sort();
  const expectedKeys = [...keys].sort();
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((key, index) => key !== expectedKeys[index])
  ) {
    fail(`${label} contains unsupported or missing fields`);
  }
  return value;
}

function readAudience(value, label) {
  if (typeof value !== "string" || !allowedAudiences.has(value)) {
    fail(`${label} must be new-api`);
  }
  return value;
}

function readProtocols(value, label) {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length === 0 ||
    value.length > allowedProtocols.size ||
    value.some(
      (protocol) =>
        typeof protocol !== "string" || !allowedProtocols.has(protocol)
    ) ||
    new Set(value).size !== value.length
  ) {
    fail(`${label} must be a non-empty unique protocol array`);
  }
  return [...value];
}

function readUniqueIdentifiers(value, label) {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length === 0 ||
    value.length > maximumModels
  ) {
    fail(`${label} must be a non-empty bounded array`);
  }
  const result = value.map((entry, index) =>
    readIdentifier(entry, `${label}[${index}]`)
  );
  if (new Set(result).size !== result.length) {
    fail(`${label} must not contain duplicate models`);
  }
  return result;
}

function readAccessToken(value) {
  if (
    typeof value !== "string" ||
    value.length < 32 ||
    Buffer.byteLength(value, "utf8") > maximumAccessTokenBytes ||
    !/^[A-Za-z0-9._~-]+$/u.test(value)
  ) {
    fail("assignment token exchange response.accessToken is invalid");
  }
  return value;
}

function readIdentifier(value, label) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value ||
    Buffer.byteLength(value, "utf8") > maximumTextBytes ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)
  ) {
    fail(`${label} is invalid`);
  }
  return value;
}

function readTimestamp(value, label) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    fail(`${label} is invalid`);
  }
  return value;
}

function readPositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(`${label} must be a positive integer`);
  }
  return value;
}

function readNow(now) {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) {
    fail("assignment token exchange decoder clock is invalid");
  }
  return value;
}

function fail(message) {
  throw new AssignmentTokenExchangeContractError(message);
}

export class AssignmentTokenExchangeContractError extends Error {
  constructor(message) {
    super(message);
    this.name = "AssignmentTokenExchangeContractError";
  }
}
