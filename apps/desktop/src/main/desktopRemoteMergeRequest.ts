import type {
  DesktopRemoteMergeRequestEnsureRequest,
  DesktopRemoteMergeRequestStatus,
  DesktopRemoteMergeRequestStatusRequest
} from "../shared/contracts/ipc.ts";
import type { AuditCorrelationInput } from "@tutti-os/sandbox-assignment-contracts";
import { decodeAssignmentMergeRequestEnsureResult } from "@tutti-os/sandbox-assignment-contracts";

export interface NormalizedDesktopRemoteMergeRequestStatusRequest {
  assignmentId: string;
}

export interface DesktopRemoteMergeRequestStatusContext {
  accessToken: string;
  apiBaseUrl: string;
  assignmentId: string;
  signal: AbortSignal;
}

export interface DesktopRemoteMergeRequestStatusClient {
  getMergeRequestStatus(
    context: DesktopRemoteMergeRequestStatusContext
  ): Promise<unknown>;
}

export interface DesktopRemoteMergeRequestEnsureContext extends DesktopRemoteMergeRequestStatusContext {
  correlation: AuditCorrelationInput;
  idempotencyKey: string;
}

export interface DesktopRemoteMergeRequestEnsureClient {
  /**
   * Server-owned create/update intent. Implementations must derive the GitLab
   * project, source branch, target branch, and title from assignment policy;
   * none of those values may be accepted from the renderer request.
   */
  ensureMergeRequest(
    context: DesktopRemoteMergeRequestEnsureContext
  ): Promise<unknown>;
}

const remoteMergeRequestStatusRequestKeys = new Set(["assignmentId"]);
const remoteMergeRequestStatusResponseKeys = new Set([
  "assignmentId",
  "auditRecordId",
  "mergeRequestId",
  "sourceBranch",
  "sourceRevision",
  "status",
  "targetBranch",
  "title",
  "updatedAt",
  "url"
]);

export function normalizeDesktopRemoteMergeRequestStatusRequest(
  input: DesktopRemoteMergeRequestStatusRequest,
  expectedAssignmentId: string
): NormalizedDesktopRemoteMergeRequestStatusRequest {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Remote merge-request status request must be an object.");
  }
  const record = input as unknown as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) => !remoteMergeRequestStatusRequestKeys.has(key)
    )
  ) {
    throw new Error(
      "Remote merge-request status request contains unsupported fields."
    );
  }
  const assignmentId =
    typeof record.assignmentId === "string" ? record.assignmentId.trim() : "";
  if (!assignmentId || assignmentId !== expectedAssignmentId) {
    throw new Error(
      "Remote merge-request assignmentId must match the authenticated assignment."
    );
  }
  return { assignmentId };
}

export function normalizeDesktopRemoteMergeRequestEnsureRequest(
  input: DesktopRemoteMergeRequestEnsureRequest,
  expectedAssignmentId: string
): NormalizedDesktopRemoteMergeRequestStatusRequest {
  return normalizeDesktopRemoteMergeRequestStatusRequest(
    input,
    expectedAssignmentId
  );
}

export function normalizeDesktopRemoteMergeRequestStatus(
  value: unknown,
  expectedAssignmentId: string,
  mainOnlyAccessToken: string
): DesktopRemoteMergeRequestStatus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Remote merge-request status response must be an object.");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) => !remoteMergeRequestStatusResponseKeys.has(key)
    )
  ) {
    throw new Error(
      "Remote merge-request status response contains unsupported fields."
    );
  }
  const assignmentId = readRequiredString(record, "assignmentId", 128);
  if (assignmentId !== expectedAssignmentId) {
    throw new Error(
      "Remote merge-request status response assignmentId does not match."
    );
  }
  const auditRecordId = readOptionalString(record.auditRecordId, 256);
  const mergeRequestId = readOptionalString(record.mergeRequestId, 256);
  const sourceRevision = readOptionalString(record.sourceRevision, 128);
  return {
    assignmentId,
    ...(auditRecordId === null ? {} : { auditRecordId }),
    ...(mergeRequestId === null ? {} : { mergeRequestId }),
    sourceBranch: readOptionalString(record.sourceBranch, 256),
    ...(sourceRevision === null ? {} : { sourceRevision }),
    status: readMergeRequestStatus(record.status),
    targetBranch: readOptionalString(record.targetBranch, 256),
    title: readOptionalString(record.title, 512),
    updatedAt: readOptionalIsoDateTime(record.updatedAt),
    url: readOptionalHttpsUrl(record.url, mainOnlyAccessToken)
  };
}

/**
 * Accepts the legacy safe projection during staged rollout and, when the
 * private client returns the public `{ projection, receipt }` envelope,
 * verifies its durable idempotency receipt before exposing the projection.
 */
export function normalizeDesktopRemoteMergeRequestEnsureResult(
  value: unknown,
  expectedAssignmentId: string,
  mainOnlyAccessToken: string,
  expectedIdempotencyKey: string
): DesktopRemoteMergeRequestStatus {
  if (isRecordWithEffectEnvelope(value)) {
    const result = decodeAssignmentMergeRequestEnsureResult(value);
    if (
      result.receipt.idempotencyKey !== expectedIdempotencyKey ||
      result.receipt.assignmentId !== expectedAssignmentId
    ) {
      throw new Error(
        "Remote merge-request receipt does not match the requested effect."
      );
    }
    return normalizeDesktopRemoteMergeRequestStatus(
      result.projection,
      expectedAssignmentId,
      mainOnlyAccessToken
    );
  }
  return normalizeDesktopRemoteMergeRequestStatus(
    value,
    expectedAssignmentId,
    mainOnlyAccessToken
  );
}

function readRequiredString(
  record: Record<string, unknown>,
  field: string,
  maxLength: number
): string {
  const value = readOptionalString(record[field], maxLength);
  if (!value) {
    throw new Error(`Remote merge-request ${field} is required.`);
  }
  return value;
}

function readOptionalString(value: unknown, maxLength: number): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (
    typeof value !== "string" ||
    value.length > maxLength ||
    containsASCIIControlCharacter(value)
  ) {
    throw new Error("Remote merge-request response contains invalid text.");
  }
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function readMergeRequestStatus(
  value: unknown
): DesktopRemoteMergeRequestStatus["status"] {
  if (
    value === "unavailable" ||
    value === "open" ||
    value === "closed" ||
    value === "merged"
  ) {
    return value;
  }
  throw new Error("Remote merge-request status is invalid.");
}

function readOptionalHttpsUrl(
  value: unknown,
  mainOnlyAccessToken: string
): string | null {
  const raw = readOptionalString(value, 2_048);
  if (!raw) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Remote merge-request URL must be an absolute HTTPS URL.");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    throw new Error("Remote merge-request URL must be an absolute HTTPS URL.");
  }
  assertUrlDoesNotExposeAccessToken(url, mainOnlyAccessToken);
  return url.toString();
}

function readOptionalIsoDateTime(value: unknown): string | null {
  const raw = readOptionalString(value, 128);
  if (!raw) {
    return null;
  }
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) {
    throw new Error("Remote merge-request updatedAt is invalid.");
  }
  return new Date(timestamp).toISOString();
}

function assertUrlDoesNotExposeAccessToken(
  url: URL,
  accessToken: string
): void {
  const token = accessToken.trim();
  if (!token) {
    throw new Error("Remote merge-request access token is unavailable.");
  }
  const exposedSurface = `${url.hostname}${url.pathname}${url.search}`;
  const queryParts = [...url.searchParams.entries()].flat();
  const tokenRepresentations = [token];
  for (let index = 0; index < 4; index += 1) {
    const encoded = encodeURIComponent(tokenRepresentations.at(-1) ?? token);
    if (encoded === tokenRepresentations.at(-1)) {
      break;
    }
    tokenRepresentations.push(encoded);
  }
  if (
    tokenRepresentations.some(
      (candidate) =>
        exposedSurface.includes(candidate) ||
        queryParts.some((part) => part.includes(candidate))
    )
  ) {
    throw new Error(
      "Remote merge-request URL must not expose the main access token."
    );
  }
}

function containsASCIIControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}

function isRecordWithEffectEnvelope(
  value: unknown
): value is { projection: unknown; receipt: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.hasOwn(value, "projection") &&
    Object.hasOwn(value, "receipt")
  );
}
