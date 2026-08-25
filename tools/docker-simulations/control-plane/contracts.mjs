import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { posix } from "node:path";

export const actions = new Set([
  "provision",
  "mark-ready",
  "start",
  "pause",
  "resume",
  "close",
  "retain",
  "delete",
]);
export const actionTargets = new Map([
  ["provision", "provisioning"],
  ["mark-ready", "ready"],
  ["start", "running"],
  ["pause", "paused"],
  ["resume", "running"],
  ["close", "closed"],
  ["retain", "retained"],
  ["delete", "deleted"],
]);
export const allowedActions = new Map([
  ["draft", new Set(["provision"])],
  ["provisioning", new Set(["mark-ready"])],
  ["ready", new Set(["start", "pause", "close"])],
  ["running", new Set(["pause", "close"])],
  ["paused", new Set(["resume", "close"])],
  ["closed", new Set(["retain", "delete"])],
  ["retained", new Set(["delete"])],
  ["deleted", new Set()],
]);
export const knownAuditCategories = new Set([
  "lifecycle",
  "authorization",
  "agent",
  "terminal",
  "git",
  "merge-request",
  "dataset",
  "output-promotion",
  "llm",
]);

export function readLifecycleRequest(value, assignmentId, idempotencyKey) {
  const record = readRecord(value, "invalid_lifecycle_request");
  const keys = Object.keys(record).sort().join(",");
  if (
    ![
      "action,assignmentId,correlation,expectedVersion,idempotencyKey",
      "action,assignmentId,correlation,expectedState,expectedVersion,idempotencyKey",
    ].includes(keys) ||
    record.assignmentId !== assignmentId ||
    record.idempotencyKey !== idempotencyKey ||
    !actions.has(record.action) ||
    !Number.isSafeInteger(record.expectedVersion) ||
    record.expectedVersion < 0
  ) {
    throw new ControlPlaneError(400, "invalid_lifecycle_request");
  }
  if (
    record.expectedState !== undefined &&
    !allowedActions.has(record.expectedState)
  ) {
    throw new ControlPlaneError(400, "invalid_lifecycle_request");
  }
  return {
    action: record.action,
    correlation: readCorrelation(record.correlation),
    expectedState: record.expectedState,
    expectedVersion: record.expectedVersion,
    idempotencyKey,
  };
}

export function readPromotionRequest(
  value,
  assignmentId,
  assignmentVersion,
  key,
) {
  const record = readExactRecord(value, [
    "assignmentId",
    "outputPath",
    "contentSha256",
    "expectedAssignmentVersion",
    "idempotencyKey",
    "correlation",
  ]);
  if (
    record.assignmentId !== assignmentId ||
    record.idempotencyKey !== key ||
    record.expectedAssignmentVersion !== assignmentVersion ||
    !isOutputPath(record.outputPath, assignmentId) ||
    !isSha256Digest(record.contentSha256)
  ) {
    throw new ControlPlaneError(409, "invalid_promotion_request");
  }
  return {
    contentSha256: record.contentSha256,
    correlation: readCorrelation(record.correlation),
    expectedAssignmentVersion: record.expectedAssignmentVersion,
    outputPath: record.outputPath,
  };
}

export function readPromotionDecision(value, assignmentId, promotionId, key) {
  const record = readExactRecord(value, [
    "assignmentId",
    "promotionId",
    "decision",
    "expectedVersion",
    "idempotencyKey",
    "correlation",
  ]);
  if (
    record.assignmentId !== assignmentId ||
    record.promotionId !== promotionId ||
    record.idempotencyKey !== key ||
    !["approve", "reject"].includes(record.decision) ||
    !Number.isSafeInteger(record.expectedVersion) ||
    record.expectedVersion < 1
  ) {
    throw new ControlPlaneError(400, "invalid_promotion_decision");
  }
  return {
    correlation: readCorrelation(record.correlation),
    decision: record.decision,
    expectedVersion: record.expectedVersion,
  };
}

export function readMergeRequest(value, assignment, assignmentId, key) {
  const record = readExactRecord(value, [
    "assignmentId",
    "correlation",
    "idempotencyKey",
    "mergeRequest",
    "requestFingerprint",
  ]);
  if (
    record.assignmentId !== assignmentId ||
    record.idempotencyKey !== key ||
    !/^sha256:[0-9a-f]{64}$/u.test(record.requestFingerprint)
  ) {
    throw new ControlPlaneError(400, "invalid_merge_request");
  }
  const mergeRequest = readExactRecord(record.mergeRequest, [
    "id",
    "sourceBranch",
    "sourceRevision",
    "state",
    "targetBranch",
    "title",
    "version",
    "webUrl",
  ]);
  if (
    mergeRequest.id !== 1 ||
    mergeRequest.sourceBranch !== assignment.policy.gitLab.sandboxBranch ||
    !/^[0-9a-f]{40,64}$/u.test(mergeRequest.sourceRevision) ||
    mergeRequest.state !== "opened" ||
    mergeRequest.targetBranch !== assignment.policy.gitLab.targetBranch ||
    !isBoundedText(mergeRequest.title, 512) ||
    !Number.isSafeInteger(mergeRequest.version) ||
    mergeRequest.version < 1
  ) {
    throw new ControlPlaneError(502, "invalid_gitlab_broker_response");
  }
  return {
    correlation: readCorrelation(record.correlation),
    mergeRequest,
    requestFingerprint: record.requestFingerprint,
  };
}

export function readAuditQuery(value, assignmentId) {
  const record = readRecord(value, "invalid_audit_query");
  const keys = Object.keys(record).sort().join(",");
  if (
    ![
      "assignmentId,categories,limit",
      "afterCursor,assignmentId,categories,limit",
    ].includes(keys) ||
    record.assignmentId !== assignmentId ||
    !Array.isArray(record.categories) ||
    record.categories.length < 1 ||
    record.categories.length > 256 ||
    new Set(record.categories).size !== record.categories.length ||
    record.categories.some((category) => !knownAuditCategories.has(category)) ||
    !Number.isSafeInteger(record.limit) ||
    record.limit < 1 ||
    record.limit > 256
  ) {
    throw new ControlPlaneError(400, "invalid_audit_query");
  }
  let afterCursor = 0;
  if (record.afterCursor !== undefined) {
    const match = /^cursor:(0|[1-9]\d{0,6})$/u.exec(record.afterCursor);
    if (!match) throw new ControlPlaneError(400, "invalid_audit_query");
    afterCursor = Number(match[1]);
  }
  return {
    afterCursor,
    categories: [...record.categories],
    limit: record.limit,
  };
}

export function readAgentEnvironmentIssue(value, assignmentId, idempotencyKey) {
  const record = readExactRecord(value, [
    "assignmentId",
    "idempotencyKey",
    "report",
  ]);
  if (
    record.assignmentId !== assignmentId ||
    record.idempotencyKey !== idempotencyKey
  ) {
    throw new ControlPlaneError(400, "invalid_agent_environment_issue");
  }
  const report = readExactRecord(record.report, [
    "adapterInstalled",
    "adapterRequiredVersion",
    "adapterTarget",
    "adapterVersion",
    "accountPresent",
    "apiEndpoint",
    "authenticated",
    "availabilityStatus",
    "cliInstalled",
    "cliPath",
    "cliVersion",
    "consentGiven",
    "networkApiStatus",
    "networkProxyConfigured",
    "networkProxyReachable",
    "networkRegistryReachable",
    "provider",
    "proxyUrl",
    "reasonCode",
    "registryEndpoint",
    "clientTimestamp",
  ]);
  const booleanKeys = [
    "adapterInstalled",
    "accountPresent",
    "authenticated",
    "cliInstalled",
    "consentGiven",
  ];
  if (
    booleanKeys.some((key) => typeof report[key] !== "boolean") ||
    report.consentGiven !== true ||
    ![
      "networkProxyConfigured",
      "networkProxyReachable",
      "networkRegistryReachable",
    ].every(
      (key) => report[key] === null || typeof report[key] === "boolean",
    ) ||
    !Number.isSafeInteger(report.clientTimestamp) ||
    report.clientTimestamp < 0
  ) {
    throw new ControlPlaneError(400, "invalid_agent_environment_issue");
  }
  for (const key of [
    "adapterRequiredVersion",
    "adapterTarget",
    "adapterVersion",
    "apiEndpoint",
    "availabilityStatus",
    "cliPath",
    "cliVersion",
    "networkApiStatus",
    "provider",
    "proxyUrl",
    "reasonCode",
    "registryEndpoint",
  ]) {
    if (
      !isBoundedDiagnosticText(report[key], key === "cliPath" ? 2_048 : 1_024)
    ) {
      throw new ControlPlaneError(400, "invalid_agent_environment_issue");
    }
  }
  return { report: structuredClone(report) };
}

function isBoundedDiagnosticText(value, maximumLength) {
  if (
    typeof value !== "string" ||
    value.length > maximumLength ||
    value.trim() !== value
  ) {
    return false;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) return false;
  }
  return true;
}

function readCorrelation(value) {
  const record = readRecord(value, "invalid_correlation");
  const keys = Object.keys(record).sort().join(",");
  if (
    !["correlationId", "callerRequestId,correlationId"].includes(keys) ||
    !isBoundedText(record.correlationId, 256) ||
    (record.callerRequestId !== undefined &&
      !isBoundedText(record.callerRequestId, 256))
  ) {
    throw new ControlPlaneError(400, "invalid_correlation");
  }
  return { correlationId: record.correlationId };
}

function readExactRecord(value, keys) {
  const record = readRecord(value, "invalid_control_plane_request");
  if (Object.keys(record).sort().join(",") !== [...keys].sort().join(",")) {
    throw new ControlPlaneError(400, "invalid_control_plane_request");
  }
  return record;
}

function readRecord(value, code) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new ControlPlaneError(400, code);
  }
  return value;
}

export function readIdempotencyKey(request) {
  const value = request.headers["idempotency-key"];
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{16,128}$/u.test(value)) {
    throw new ControlPlaneError(400, "invalid_idempotency_key");
  }
  return value;
}

function isOutputPath(value, assignmentId) {
  const prefix = `/workspace/outputs/${assignmentId}/`;
  return (
    isBoundedText(value, 2_048) &&
    value.startsWith(prefix) &&
    value !== prefix &&
    posix.normalize(value) === value &&
    !value.endsWith("/") &&
    !value.includes("//")
  );
}

function isSha256Digest(value) {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
}

function isBoundedText(value, maximumLength) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximumLength &&
    value.trim() === value &&
    ![...value].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 0x1f || codePoint === 0x7f;
    })
  );
}

export function fingerprintOf(value) {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex")}`;
}

export function createOpaqueId(prefix) {
  return `${prefix}-${randomBytes(16).toString("hex")}`;
}

export function tokensEqual(actual, expected) {
  return timingSafeEqual(
    createHash("sha256").update(actual).digest(),
    createHash("sha256").update(expected).digest(),
  );
}

export class ControlPlaneError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
