import {
  isAssignmentCapability,
  isAssignmentLifecycleState,
  isAssignmentRuntimeSessionState,
  type Assignment,
  type AssignmentCapability,
  type AssignmentDatasetPolicy,
  type AssignmentGitLabPolicy,
  type AssignmentLlmQuota,
  type AssignmentPolicy,
  type AssignmentResourceQuota,
  type AuditCorrelation,
  type RuntimeSession
} from "./index.ts";

type DataRecord = Record<string, unknown>;

const timestampPattern =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/u;
const sha256DigestPattern = /^sha256:[a-f0-9]{64}$/u;
const maxStringUtf8Bytes = 4096;
const maxStringCodePoints = 2048;
const maxArrayElements = 256;
const textEncoder = new TextEncoder();

export function decodeAssignmentPolicy(value: unknown): AssignmentPolicy {
  const record = readExactRecord(value, "assignment policy", [
    "oidcSubject",
    "gitLab",
    "workspaceImageDigest",
    "dataset",
    "modelAllowlist",
    "resourceQuota",
    "llmQuota",
    "capabilities",
    "idlePauseAfterSeconds",
    "warmResumeRetentionSeconds",
    "retentionDays"
  ]);

  return {
    oidcSubject: readNonEmptyString(record.oidcSubject, "policy.oidcSubject"),
    gitLab: decodeGitLabPolicy(record.gitLab),
    workspaceImageDigest: readLowercaseSha256Digest(
      record.workspaceImageDigest,
      "policy.workspaceImageDigest"
    ),
    dataset: decodeDatasetPolicy(record.dataset),
    modelAllowlist: readUniqueStringArray(
      record.modelAllowlist,
      "policy.modelAllowlist"
    ),
    resourceQuota: decodeResourceQuota(record.resourceQuota),
    llmQuota: decodeLlmQuota(record.llmQuota),
    capabilities: readCapabilities(record.capabilities),
    idlePauseAfterSeconds: readPositiveInteger(
      record.idlePauseAfterSeconds,
      "policy.idlePauseAfterSeconds"
    ),
    warmResumeRetentionSeconds: readPositiveInteger(
      record.warmResumeRetentionSeconds,
      "policy.warmResumeRetentionSeconds"
    ),
    retentionDays: readPositiveInteger(
      record.retentionDays,
      "policy.retentionDays"
    )
  };
}

export function isAssignmentPolicy(value: unknown): value is AssignmentPolicy {
  return canDecode(() => decodeAssignmentPolicy(value));
}

export function decodeRuntimeSession(value: unknown): RuntimeSession {
  const record = readExactRecord(
    value,
    "runtime session",
    ["id", "assignmentId", "state", "generation"],
    ["startedAt", "lastActiveAt", "stoppedAt", "failureCode"]
  );
  const state = record.state;
  if (!isAssignmentRuntimeSessionState(state)) {
    fail("runtimeSession.state", "must be a known runtime session state");
  }

  const startedAt = readOptionalTimestamp(
    record,
    "startedAt",
    "runtimeSession"
  );
  const lastActiveAt = readOptionalTimestamp(
    record,
    "lastActiveAt",
    "runtimeSession"
  );
  const stoppedAt = readOptionalTimestamp(
    record,
    "stoppedAt",
    "runtimeSession"
  );
  const failureCode = readOptionalNonEmptyString(
    record,
    "failureCode",
    "runtimeSession"
  );
  validateRuntimeSessionTiming({
    failureCode,
    lastActiveAt,
    startedAt,
    state,
    stoppedAt
  });

  return {
    id: readNonEmptyString(record.id, "runtimeSession.id"),
    assignmentId: readNonEmptyString(
      record.assignmentId,
      "runtimeSession.assignmentId"
    ),
    state,
    generation: readPositiveInteger(
      record.generation,
      "runtimeSession.generation"
    ),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(lastActiveAt === undefined ? {} : { lastActiveAt }),
    ...(stoppedAt === undefined ? {} : { stoppedAt }),
    ...(failureCode === undefined ? {} : { failureCode })
  };
}

export function isRuntimeSession(value: unknown): value is RuntimeSession {
  return canDecode(() => decodeRuntimeSession(value));
}

export function decodeAuditCorrelation(value: unknown): AuditCorrelation {
  const record = readExactRecord(
    value,
    "audit correlation",
    [
      "auditRecordId",
      "correlationId",
      "assignmentId",
      "oidcSubject",
      "occurredAt"
    ],
    [
      "runtimeSessionId",
      "edgeRequestId",
      "gitLabProjectId",
      "targetBranch",
      "mergeRequestId",
      "datasetId",
      "datasetVersion",
      "model",
      "newApiRequestId",
      "idempotencyKey"
    ]
  );

  const runtimeSessionId = readOptionalNonEmptyString(
    record,
    "runtimeSessionId",
    "audit"
  );
  const edgeRequestId = readOptionalNonEmptyString(
    record,
    "edgeRequestId",
    "audit"
  );
  const gitLabProjectId = readOptionalNonEmptyString(
    record,
    "gitLabProjectId",
    "audit"
  );
  const targetBranch = readOptionalNonEmptyString(
    record,
    "targetBranch",
    "audit"
  );
  const mergeRequestId = readOptionalNonEmptyString(
    record,
    "mergeRequestId",
    "audit"
  );
  const datasetId = readOptionalNonEmptyString(record, "datasetId", "audit");
  const datasetVersion = readOptionalNonEmptyString(
    record,
    "datasetVersion",
    "audit"
  );
  const model = readOptionalNonEmptyString(record, "model", "audit");
  const newApiRequestId = readOptionalNonEmptyString(
    record,
    "newApiRequestId",
    "audit"
  );
  const idempotencyKey = readOptionalNonEmptyString(
    record,
    "idempotencyKey",
    "audit"
  );

  return {
    auditRecordId: readNonEmptyString(
      record.auditRecordId,
      "audit.auditRecordId"
    ),
    correlationId: readNonEmptyString(
      record.correlationId,
      "audit.correlationId"
    ),
    assignmentId: readNonEmptyString(record.assignmentId, "audit.assignmentId"),
    oidcSubject: readNonEmptyString(record.oidcSubject, "audit.oidcSubject"),
    ...(runtimeSessionId === undefined ? {} : { runtimeSessionId }),
    ...(edgeRequestId === undefined ? {} : { edgeRequestId }),
    ...(gitLabProjectId === undefined ? {} : { gitLabProjectId }),
    ...(targetBranch === undefined ? {} : { targetBranch }),
    ...(mergeRequestId === undefined ? {} : { mergeRequestId }),
    ...(datasetId === undefined ? {} : { datasetId }),
    ...(datasetVersion === undefined ? {} : { datasetVersion }),
    ...(model === undefined ? {} : { model }),
    ...(newApiRequestId === undefined ? {} : { newApiRequestId }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    occurredAt: readTimestamp(record.occurredAt, "audit.occurredAt")
  };
}

export function isAuditCorrelation(value: unknown): value is AuditCorrelation {
  return canDecode(() => decodeAuditCorrelation(value));
}

export function decodeAssignment(value: unknown): Assignment {
  const record = readExactRecord(
    value,
    "assignment",
    ["id", "state", "policy", "version", "createdAt", "updatedAt"],
    ["runtimeSession", "lastMutationAudit"]
  );
  const id = readNonEmptyString(record.id, "assignment.id");
  const state = record.state;
  if (!isAssignmentLifecycleState(state)) {
    fail("assignment.state", "must be a known assignment lifecycle state");
  }

  const policy = decodeAssignmentPolicy(record.policy);
  const runtimeSession = readOptionalDecoded(
    record,
    "runtimeSession",
    decodeRuntimeSession
  );
  if (runtimeSession !== undefined && runtimeSession.assignmentId !== id) {
    fail("assignment.runtimeSession.assignmentId", "must match assignment.id");
  }
  const lastMutationAudit = readOptionalDecoded(
    record,
    "lastMutationAudit",
    decodeAuditCorrelation
  );
  if (
    lastMutationAudit !== undefined &&
    lastMutationAudit.assignmentId !== id
  ) {
    fail(
      "assignment.lastMutationAudit.assignmentId",
      "must match assignment.id"
    );
  }

  const createdAt = readTimestamp(record.createdAt, "assignment.createdAt");
  const updatedAt = readTimestamp(record.updatedAt, "assignment.updatedAt");
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    fail("assignment.updatedAt", "must not precede assignment.createdAt");
  }

  return {
    id,
    state,
    policy,
    ...(runtimeSession === undefined ? {} : { runtimeSession }),
    ...(lastMutationAudit === undefined ? {} : { lastMutationAudit }),
    version: readNonNegativeInteger(record.version, "assignment.version"),
    createdAt,
    updatedAt
  };
}

export function isAssignment(value: unknown): value is Assignment {
  return canDecode(() => decodeAssignment(value));
}

function decodeGitLabPolicy(value: unknown): AssignmentGitLabPolicy {
  const record = readExactRecord(value, "GitLab policy", [
    "projectId",
    "targetBranch",
    "sandboxBranch"
  ]);
  return {
    projectId: readNonEmptyString(record.projectId, "policy.gitLab.projectId"),
    targetBranch: readNonEmptyString(
      record.targetBranch,
      "policy.gitLab.targetBranch"
    ),
    sandboxBranch: readNonEmptyString(
      record.sandboxBranch,
      "policy.gitLab.sandboxBranch"
    )
  };
}

function decodeDatasetPolicy(value: unknown): AssignmentDatasetPolicy {
  const record = readExactRecord(value, "dataset policy", [
    "datasetId",
    "version",
    "mountMode",
    "outputPath"
  ]);
  if (record.mountMode !== "read-only") {
    fail("policy.dataset.mountMode", 'must equal "read-only"');
  }
  return {
    datasetId: readNonEmptyString(record.datasetId, "policy.dataset.datasetId"),
    version: readNonEmptyString(record.version, "policy.dataset.version"),
    mountMode: record.mountMode,
    outputPath: readLogicalPath(record.outputPath, "policy.dataset.outputPath")
  };
}

function decodeResourceQuota(value: unknown): AssignmentResourceQuota {
  const record = readExactRecord(value, "resource quota", [
    "cpuCores",
    "memoryMiB",
    "diskMiB",
    "maxProcesses"
  ]);
  return {
    cpuCores: readPositiveNumber(
      record.cpuCores,
      "policy.resourceQuota.cpuCores"
    ),
    memoryMiB: readPositiveInteger(
      record.memoryMiB,
      "policy.resourceQuota.memoryMiB"
    ),
    diskMiB: readPositiveInteger(
      record.diskMiB,
      "policy.resourceQuota.diskMiB"
    ),
    maxProcesses: readPositiveInteger(
      record.maxProcesses,
      "policy.resourceQuota.maxProcesses"
    )
  };
}

function decodeLlmQuota(value: unknown): AssignmentLlmQuota {
  const record = readExactRecord(value, "LLM quota", [
    "maxRequests",
    "maxInputTokens",
    "maxOutputTokens",
    "maxCostUsd"
  ]);
  return {
    maxRequests: readPositiveInteger(
      record.maxRequests,
      "policy.llmQuota.maxRequests"
    ),
    maxInputTokens: readPositiveInteger(
      record.maxInputTokens,
      "policy.llmQuota.maxInputTokens"
    ),
    maxOutputTokens: readPositiveInteger(
      record.maxOutputTokens,
      "policy.llmQuota.maxOutputTokens"
    ),
    maxCostUsd: readPositiveNumber(
      record.maxCostUsd,
      "policy.llmQuota.maxCostUsd"
    )
  };
}

function readCapabilities(value: unknown): AssignmentCapability[] {
  const values = readStrictArray(value, "policy.capabilities");
  if (values.length === 0) {
    fail("policy.capabilities", "must contain at least one capability");
  }
  const result: AssignmentCapability[] = [];
  const seen = new Set<AssignmentCapability>();
  for (const [index, entry] of values.entries()) {
    if (!isAssignmentCapability(entry)) {
      fail(`policy.capabilities[${index}]`, "must be a known capability");
    }
    if (seen.has(entry)) {
      fail(`policy.capabilities[${index}]`, "must not be duplicated");
    }
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

function readUniqueStringArray(value: unknown, path: string): string[] {
  const values = readStrictArray(value, path);
  if (values.length === 0) {
    fail(path, "must contain at least one value");
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of values.entries()) {
    const item = readNonEmptyString(entry, `${path}[${index}]`);
    if (seen.has(item)) {
      fail(`${path}[${index}]`, "must not be duplicated");
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}

function readStrictArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    fail(path, "must be an array");
  }
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    fail(path, "must be a plain array");
  }
  if (value.length > maxArrayElements) {
    fail(path, `must contain at most ${maxArrayElements} entries`);
  }
  const ownKeys = Reflect.ownKeys(value);
  const expectedIndexes = new Set(
    Array.from({ length: value.length }, (_, index) => String(index))
  );
  const result: unknown[] = [];
  for (const key of ownKeys) {
    if (key === "length") {
      continue;
    }
    if (typeof key !== "string" || !expectedIndexes.delete(key)) {
      fail(path, "contains unsupported properties or sparse entries");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      fail(path, "must contain plain data entries");
    }
    result[Number(key)] = descriptor.value;
  }
  if (expectedIndexes.size > 0) {
    fail(path, "must not be sparse");
  }
  return result;
}

function readExactRecord(
  value: unknown,
  path: string,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = []
): DataRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(path, "must be a plain object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail(path, "must be a plain object");
  }

  const allowedKeys = new Set([...requiredKeys, ...optionalKeys]);
  const result: DataRecord = Object.create(null) as DataRecord;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowedKeys.has(key)) {
      fail(path, `contains unsupported field ${String(key)}`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      fail(`${path}.${key}`, "must be a plain data field");
    }
    result[key] = descriptor.value;
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(result, key)) {
      fail(path, `is missing required field ${key}`);
    }
  }
  return result;
}

function readOptionalDecoded<T>(
  record: DataRecord,
  key: string,
  decode: (value: unknown) => T
): T | undefined {
  return Object.hasOwn(record, key) ? decode(record[key]) : undefined;
}

function readOptionalTimestamp(
  record: DataRecord,
  key: string,
  path: string
): string | undefined {
  return Object.hasOwn(record, key)
    ? readTimestamp(record[key], `${path}.${key}`)
    : undefined;
}

function readOptionalNonEmptyString(
  record: DataRecord,
  key: string,
  path: string
): string | undefined {
  return Object.hasOwn(record, key)
    ? readNonEmptyString(record[key], `${path}.${key}`)
    : undefined;
}

function readNonEmptyString(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.trim() !== value
  ) {
    fail(path, "must be a non-empty string without surrounding whitespace");
  }
  if (
    containsForbiddenStringCharacter(value) ||
    value.length > maxStringUtf8Bytes ||
    textEncoder.encode(value).length > maxStringUtf8Bytes ||
    countCodePoints(value) > maxStringCodePoints
  ) {
    fail(
      path,
      `must be well-formed Unicode, contain no control characters, and fit within ${maxStringUtf8Bytes} UTF-8 bytes and ${maxStringCodePoints} code points`
    );
  }
  return value;
}

function readTimestamp(value: unknown, path: string): string {
  const timestamp = readNonEmptyString(value, path);
  const parts = timestampPattern.exec(timestamp);
  if (
    !parts ||
    !isValidTimestampParts(parts) ||
    !Number.isFinite(Date.parse(timestamp))
  ) {
    fail(path, "must be an RFC 3339 timestamp with an explicit timezone");
  }
  return timestamp;
}

function isValidTimestampParts(parts: RegExpExecArray): boolean {
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = Number(parts[6]);
  const offsetHour = parts[7] === undefined ? 0 : Number(parts[7]);
  const offsetMinute = parts[8] === undefined ? 0 : Number(parts[8]);
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month) &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59
  );
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leapYear ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function readLowercaseSha256Digest(value: unknown, path: string): string {
  const digest = readNonEmptyString(value, path);
  if (!sha256DigestPattern.test(digest)) {
    fail(path, "must be a lowercase sha256 digest");
  }
  return digest;
}

function readLogicalPath(value: unknown, path: string): string {
  const logicalPath = readNonEmptyString(value, path);
  const segments = logicalPath.split("/");
  if (
    logicalPath === "/" ||
    !logicalPath.startsWith("/") ||
    logicalPath.includes("\\") ||
    logicalPath.includes("\0") ||
    segments
      .slice(1)
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    fail(path, "must be a canonical absolute non-root logical path");
  }
  return logicalPath;
}

function readPositiveNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    fail(path, "must be a finite positive number");
  }
  return value;
}

function readPositiveInteger(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    fail(path, "must be a positive safe integer");
  }
  return value as number;
}

function readNonNegativeInteger(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    fail(path, "must be a non-negative safe integer");
  }
  return value as number;
}

function validateRuntimeSessionTiming(input: {
  failureCode: string | undefined;
  lastActiveAt: string | undefined;
  startedAt: string | undefined;
  state: RuntimeSession["state"];
  stoppedAt: string | undefined;
}): void {
  if (input.lastActiveAt !== undefined && input.startedAt === undefined) {
    fail("runtimeSession.lastActiveAt", "requires runtimeSession.startedAt");
  }
  if (
    input.startedAt !== undefined &&
    input.lastActiveAt !== undefined &&
    Date.parse(input.lastActiveAt) < Date.parse(input.startedAt)
  ) {
    fail("runtimeSession.lastActiveAt", "must not precede startedAt");
  }
  if (
    input.startedAt !== undefined &&
    input.stoppedAt !== undefined &&
    Date.parse(input.stoppedAt) < Date.parse(input.startedAt)
  ) {
    fail("runtimeSession.stoppedAt", "must not precede startedAt");
  }
  if (
    input.lastActiveAt !== undefined &&
    input.stoppedAt !== undefined &&
    Date.parse(input.stoppedAt) < Date.parse(input.lastActiveAt)
  ) {
    fail("runtimeSession.stoppedAt", "must not precede lastActiveAt");
  }

  const terminal = input.state === "closed" || input.state === "failed";
  if (terminal !== (input.stoppedAt !== undefined)) {
    fail(
      "runtimeSession.stoppedAt",
      terminal
        ? "is required for a closed or failed session"
        : "is allowed only for a closed or failed session"
    );
  }
  if ((input.state === "failed") !== (input.failureCode !== undefined)) {
    fail(
      "runtimeSession.failureCode",
      input.state === "failed"
        ? "is required for a failed session"
        : "is allowed only for a failed session"
    );
  }
}

function countCodePoints(value: string): number {
  let count = 0;
  for (const _character of value) {
    count += 1;
  }
  return count;
}

function containsForbiddenStringCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) as number;
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

function canDecode(decode: () => unknown): boolean {
  try {
    decode();
    return true;
  } catch {
    return false;
  }
}

function fail(path: string, message: string): never {
  throw new TypeError(
    `Invalid enterprise assignment contract: ${path} ${message}.`
  );
}

/** @internal Shared only by this package's strict aggregate decoders. */
export {
  canDecode as canDecodeContract,
  fail as failContract,
  readExactRecord as readContractRecord,
  readLowercaseSha256Digest as readContractSha256Digest,
  readNonEmptyString as readContractString,
  readNonNegativeInteger as readContractNonNegativeInteger,
  readTimestamp as readContractTimestamp
};
