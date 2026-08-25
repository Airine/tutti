import {
  canDecodeContract,
  decodeAuditCorrelation,
  failContract,
  readContractNonNegativeInteger,
  readContractRecord,
  readContractSha256Digest,
  readContractString,
  readContractTimestamp
} from "./decoder.ts";
import { decodeAuditCorrelationInput } from "./lifecycleDecoder.ts";
import {
  isAssignmentAuditCategory,
  isAssignmentAuditOutcome,
  isAssignmentMergeRequestStatus,
  isAssignmentWebSocketTicketOutcome,
  isOutputPromotionDecision,
  isOutputPromotionStatus,
  type AssignmentAuditCategory,
  type AssignmentAuditMetadataPage,
  type AssignmentAuditMetadataQuery,
  type AssignmentAuditMetadataRecord,
  type AssignmentMergeRequestEnsureRequest,
  type AssignmentMergeRequestProjection,
  type AssignmentWebSocketTicket,
  type AssignmentWebSocketTicketRequest,
  type OutputPromotionDecisionRequest,
  type OutputPromotionProjection,
  type OutputPromotionRequest
} from "./v1ControlPlane.ts";
import {
  maximumControlPlaneArrayElements,
  readControlPlaneAbsoluteUrl,
  readControlPlaneDecodedArray,
  readControlPlaneOutputPath,
  readControlPlaneWebSocketChannel,
  readOptionalControlPlaneAfterSeq,
  readOptionalControlPlaneString,
  readPositiveControlPlaneInteger,
  validateControlPlaneWebSocketChannelSession
} from "./v1ControlPlaneDecoderValues.ts";

const maximumWebSocketTicketLifetimeMs = 60_000;
const gitObjectIdPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

export function decodeAssignmentWebSocketTicketRequest(
  value: unknown
): AssignmentWebSocketTicketRequest {
  const record = readContractRecord(
    value,
    "assignment WebSocket ticket request",
    ["assignmentId", "channel", "idempotencyKey", "correlation"],
    ["sessionId", "afterSeq"]
  );
  const channel = readControlPlaneWebSocketChannel(
    record.channel,
    "assignmentWebSocketTicketRequest.channel"
  );
  const sessionId = readOptionalControlPlaneString(
    record,
    "sessionId",
    "assignmentWebSocketTicketRequest"
  );
  validateControlPlaneWebSocketChannelSession(
    channel,
    sessionId,
    "assignmentWebSocketTicketRequest.sessionId"
  );
  return {
    assignmentId: readContractString(
      record.assignmentId,
      "assignmentWebSocketTicketRequest.assignmentId"
    ),
    channel,
    idempotencyKey: readContractString(
      record.idempotencyKey,
      "assignmentWebSocketTicketRequest.idempotencyKey"
    ),
    correlation: decodeAuditCorrelationInput(record.correlation),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...readOptionalControlPlaneAfterSeq(
      record,
      "assignmentWebSocketTicketRequest"
    )
  };
}

export function isAssignmentWebSocketTicketRequest(
  value: unknown
): value is AssignmentWebSocketTicketRequest {
  return canDecodeContract(() => decodeAssignmentWebSocketTicketRequest(value));
}

export function decodeAssignmentWebSocketTicket(
  value: unknown
): AssignmentWebSocketTicket {
  const record = readContractRecord(
    value,
    "assignment WebSocket ticket",
    [
      "assignmentId",
      "ticketId",
      "channel",
      "url",
      "issuedAt",
      "expiresAt",
      "policyVersion",
      "outcome",
      "auditRecordId"
    ],
    ["sessionId", "afterSeq"]
  );
  const channel = readControlPlaneWebSocketChannel(
    record.channel,
    "assignmentWebSocketTicket.channel"
  );
  const sessionId = readOptionalControlPlaneString(
    record,
    "sessionId",
    "assignmentWebSocketTicket"
  );
  validateControlPlaneWebSocketChannelSession(
    channel,
    sessionId,
    "assignmentWebSocketTicket.sessionId"
  );
  if (!isAssignmentWebSocketTicketOutcome(record.outcome)) {
    failContract(
      "assignmentWebSocketTicket.outcome",
      "must be a known ticket outcome"
    );
  }
  const issuedAt = readContractTimestamp(
    record.issuedAt,
    "assignmentWebSocketTicket.issuedAt"
  );
  const expiresAt = readContractTimestamp(
    record.expiresAt,
    "assignmentWebSocketTicket.expiresAt"
  );
  const lifetimeMs = Date.parse(expiresAt) - Date.parse(issuedAt);
  if (lifetimeMs <= 0 || lifetimeMs > maximumWebSocketTicketLifetimeMs) {
    failContract(
      "assignmentWebSocketTicket.expiresAt",
      `must follow issuedAt by at most ${maximumWebSocketTicketLifetimeMs} milliseconds`
    );
  }
  return {
    assignmentId: readContractString(
      record.assignmentId,
      "assignmentWebSocketTicket.assignmentId"
    ),
    ticketId: readContractString(
      record.ticketId,
      "assignmentWebSocketTicket.ticketId"
    ),
    channel,
    url: readControlPlaneAbsoluteUrl(
      record.url,
      "assignmentWebSocketTicket.url",
      "wss:"
    ),
    issuedAt,
    expiresAt,
    policyVersion: readPositiveControlPlaneInteger(
      record.policyVersion,
      "assignmentWebSocketTicket.policyVersion"
    ),
    outcome: record.outcome,
    auditRecordId: readContractString(
      record.auditRecordId,
      "assignmentWebSocketTicket.auditRecordId"
    ),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...readOptionalControlPlaneAfterSeq(record, "assignmentWebSocketTicket")
  };
}

export function isAssignmentWebSocketTicket(
  value: unknown
): value is AssignmentWebSocketTicket {
  return canDecodeContract(() => decodeAssignmentWebSocketTicket(value));
}

export function decodeAssignmentMergeRequestEnsureRequest(
  value: unknown
): AssignmentMergeRequestEnsureRequest {
  const record = readContractRecord(
    value,
    "assignment merge request ensure request",
    ["assignmentId", "idempotencyKey", "correlation"]
  );
  return {
    assignmentId: readContractString(
      record.assignmentId,
      "assignmentMergeRequestEnsureRequest.assignmentId"
    ),
    idempotencyKey: readContractString(
      record.idempotencyKey,
      "assignmentMergeRequestEnsureRequest.idempotencyKey"
    ),
    correlation: decodeAuditCorrelationInput(record.correlation)
  };
}

export function isAssignmentMergeRequestEnsureRequest(
  value: unknown
): value is AssignmentMergeRequestEnsureRequest {
  return canDecodeContract(() =>
    decodeAssignmentMergeRequestEnsureRequest(value)
  );
}

export function decodeAssignmentMergeRequestProjection(
  value: unknown
): AssignmentMergeRequestProjection {
  const record = readContractRecord(
    value,
    "assignment merge request projection",
    ["assignmentId", "status"],
    [
      "sourceRevision",
      "mergeRequestId",
      "sourceBranch",
      "targetBranch",
      "title",
      "url",
      "updatedAt",
      "auditRecordId"
    ]
  );
  if (!isAssignmentMergeRequestStatus(record.status)) {
    failContract(
      "assignmentMergeRequestProjection.status",
      "must be a known merge request status"
    );
  }
  const details = decodeMergeRequestDetails(record);
  const detailCount = Object.keys(details).length;
  if (record.status === "unavailable" && detailCount !== 0) {
    failContract(
      "assignmentMergeRequestProjection",
      "must not contain GitLab details while unavailable"
    );
  }
  if (record.status !== "unavailable" && detailCount !== 8) {
    failContract(
      "assignmentMergeRequestProjection",
      "must contain complete GitLab details when available"
    );
  }
  return {
    assignmentId: readContractString(
      record.assignmentId,
      "assignmentMergeRequestProjection.assignmentId"
    ),
    status: record.status,
    ...details
  };
}

export function isAssignmentMergeRequestProjection(
  value: unknown
): value is AssignmentMergeRequestProjection {
  return canDecodeContract(() => decodeAssignmentMergeRequestProjection(value));
}

export function decodeOutputPromotionRequest(
  value: unknown
): OutputPromotionRequest {
  const record = readContractRecord(value, "output promotion request", [
    "assignmentId",
    "outputPath",
    "contentSha256",
    "expectedAssignmentVersion",
    "idempotencyKey",
    "correlation"
  ]);
  return {
    assignmentId: readContractString(
      record.assignmentId,
      "outputPromotionRequest.assignmentId"
    ),
    outputPath: readControlPlaneOutputPath(
      record.outputPath,
      "outputPromotionRequest.outputPath"
    ),
    contentSha256: readContractSha256Digest(
      record.contentSha256,
      "outputPromotionRequest.contentSha256"
    ),
    expectedAssignmentVersion: readContractNonNegativeInteger(
      record.expectedAssignmentVersion,
      "outputPromotionRequest.expectedAssignmentVersion"
    ),
    idempotencyKey: readContractString(
      record.idempotencyKey,
      "outputPromotionRequest.idempotencyKey"
    ),
    correlation: decodeAuditCorrelationInput(record.correlation)
  };
}

export function isOutputPromotionRequest(
  value: unknown
): value is OutputPromotionRequest {
  return canDecodeContract(() => decodeOutputPromotionRequest(value));
}

export function decodeOutputPromotionDecisionRequest(
  value: unknown
): OutputPromotionDecisionRequest {
  const record = readContractRecord(
    value,
    "output promotion decision request",
    [
      "assignmentId",
      "promotionId",
      "decision",
      "expectedVersion",
      "idempotencyKey",
      "correlation"
    ]
  );
  if (!isOutputPromotionDecision(record.decision)) {
    failContract(
      "outputPromotionDecisionRequest.decision",
      "must be a known promotion decision"
    );
  }
  return {
    assignmentId: readContractString(
      record.assignmentId,
      "outputPromotionDecisionRequest.assignmentId"
    ),
    promotionId: readContractString(
      record.promotionId,
      "outputPromotionDecisionRequest.promotionId"
    ),
    decision: record.decision,
    expectedVersion: readPositiveControlPlaneInteger(
      record.expectedVersion,
      "outputPromotionDecisionRequest.expectedVersion"
    ),
    idempotencyKey: readContractString(
      record.idempotencyKey,
      "outputPromotionDecisionRequest.idempotencyKey"
    ),
    correlation: decodeAuditCorrelationInput(record.correlation)
  };
}

export function isOutputPromotionDecisionRequest(
  value: unknown
): value is OutputPromotionDecisionRequest {
  return canDecodeContract(() => decodeOutputPromotionDecisionRequest(value));
}

export function decodeOutputPromotionProjection(
  value: unknown
): OutputPromotionProjection {
  const record = readContractRecord(
    value,
    "output promotion projection",
    [
      "id",
      "assignmentId",
      "outputPath",
      "contentSha256",
      "status",
      "version",
      "requestedBySubject",
      "requestedAt",
      "updatedAt",
      "auditRecordId"
    ],
    ["decidedBySubject", "targetDatasetVersion", "failureCode"]
  );
  if (!isOutputPromotionStatus(record.status)) {
    failContract(
      "outputPromotionProjection.status",
      "must be a known promotion status"
    );
  }
  const decidedBySubject = readOptionalControlPlaneString(
    record,
    "decidedBySubject",
    "outputPromotionProjection"
  );
  const targetDatasetVersion = readOptionalControlPlaneString(
    record,
    "targetDatasetVersion",
    "outputPromotionProjection"
  );
  const failureCode = readOptionalControlPlaneString(
    record,
    "failureCode",
    "outputPromotionProjection"
  );
  validateOutputPromotionState(record.status, {
    decidedBySubject,
    failureCode,
    targetDatasetVersion
  });
  const requestedAt = readContractTimestamp(
    record.requestedAt,
    "outputPromotionProjection.requestedAt"
  );
  const updatedAt = readContractTimestamp(
    record.updatedAt,
    "outputPromotionProjection.updatedAt"
  );
  if (Date.parse(updatedAt) < Date.parse(requestedAt)) {
    failContract(
      "outputPromotionProjection.updatedAt",
      "must not precede requestedAt"
    );
  }
  return {
    id: readContractString(record.id, "outputPromotionProjection.id"),
    assignmentId: readContractString(
      record.assignmentId,
      "outputPromotionProjection.assignmentId"
    ),
    outputPath: readControlPlaneOutputPath(
      record.outputPath,
      "outputPromotionProjection.outputPath"
    ),
    contentSha256: readContractSha256Digest(
      record.contentSha256,
      "outputPromotionProjection.contentSha256"
    ),
    status: record.status,
    version: readPositiveControlPlaneInteger(
      record.version,
      "outputPromotionProjection.version"
    ),
    requestedBySubject: readContractString(
      record.requestedBySubject,
      "outputPromotionProjection.requestedBySubject"
    ),
    requestedAt,
    updatedAt,
    auditRecordId: readContractString(
      record.auditRecordId,
      "outputPromotionProjection.auditRecordId"
    ),
    ...(decidedBySubject === undefined ? {} : { decidedBySubject }),
    ...(targetDatasetVersion === undefined ? {} : { targetDatasetVersion }),
    ...(failureCode === undefined ? {} : { failureCode })
  };
}

export function isOutputPromotionProjection(
  value: unknown
): value is OutputPromotionProjection {
  return canDecodeContract(() => decodeOutputPromotionProjection(value));
}

export function decodeAssignmentAuditMetadataQuery(
  value: unknown
): AssignmentAuditMetadataQuery {
  const record = readContractRecord(
    value,
    "assignment audit metadata query",
    ["assignmentId", "categories", "limit"],
    ["afterCursor"]
  );
  const limit = readPositiveControlPlaneInteger(
    record.limit,
    "assignmentAuditMetadataQuery.limit"
  );
  if (limit > maximumControlPlaneArrayElements) {
    failContract(
      "assignmentAuditMetadataQuery.limit",
      `must not exceed ${maximumControlPlaneArrayElements}`
    );
  }
  const categories = readAuditCategories(
    record.categories,
    "assignmentAuditMetadataQuery.categories"
  );
  const afterCursor = readOptionalControlPlaneString(
    record,
    "afterCursor",
    "assignmentAuditMetadataQuery"
  );
  return {
    assignmentId: readContractString(
      record.assignmentId,
      "assignmentAuditMetadataQuery.assignmentId"
    ),
    categories,
    limit,
    ...(afterCursor === undefined ? {} : { afterCursor })
  };
}

export function isAssignmentAuditMetadataQuery(
  value: unknown
): value is AssignmentAuditMetadataQuery {
  return canDecodeContract(() => decodeAssignmentAuditMetadataQuery(value));
}

export function decodeAssignmentAuditMetadataRecord(
  value: unknown
): AssignmentAuditMetadataRecord {
  const record = readContractRecord(value, "assignment audit metadata record", [
    "category",
    "action",
    "outcome",
    "correlation"
  ]);
  if (!isAssignmentAuditCategory(record.category)) {
    failContract(
      "assignmentAuditMetadataRecord.category",
      "must be a known audit category"
    );
  }
  if (!isAssignmentAuditOutcome(record.outcome)) {
    failContract(
      "assignmentAuditMetadataRecord.outcome",
      "must be a known audit outcome"
    );
  }
  return {
    category: record.category,
    action: readContractString(
      record.action,
      "assignmentAuditMetadataRecord.action"
    ),
    outcome: record.outcome,
    correlation: decodeAuditCorrelation(record.correlation)
  };
}

export function isAssignmentAuditMetadataRecord(
  value: unknown
): value is AssignmentAuditMetadataRecord {
  return canDecodeContract(() => decodeAssignmentAuditMetadataRecord(value));
}

export function decodeAssignmentAuditMetadataPage(
  value: unknown
): AssignmentAuditMetadataPage {
  const record = readContractRecord(
    value,
    "assignment audit metadata page",
    ["assignmentId", "records"],
    ["nextCursor"]
  );
  const assignmentId = readContractString(
    record.assignmentId,
    "assignmentAuditMetadataPage.assignmentId"
  );
  const records = readControlPlaneDecodedArray(
    record.records,
    "assignmentAuditMetadataPage.records",
    decodeAssignmentAuditMetadataRecord
  );
  let previousTime = -Infinity;
  const seenAuditRecords = new Set<string>();
  for (const item of records) {
    if (item.correlation.assignmentId !== assignmentId) {
      failContract(
        "assignmentAuditMetadataPage.records",
        "contains a foreign assignment"
      );
    }
    const timestamp = Date.parse(item.correlation.occurredAt);
    if (timestamp < previousTime) {
      failContract(
        "assignmentAuditMetadataPage.records",
        "must be ordered by occurrence time"
      );
    }
    if (seenAuditRecords.has(item.correlation.auditRecordId)) {
      failContract(
        "assignmentAuditMetadataPage.records",
        "must not contain duplicate audit records"
      );
    }
    previousTime = timestamp;
    seenAuditRecords.add(item.correlation.auditRecordId);
  }
  const nextCursor = readOptionalControlPlaneString(
    record,
    "nextCursor",
    "assignmentAuditMetadataPage"
  );
  return {
    assignmentId,
    records,
    ...(nextCursor === undefined ? {} : { nextCursor })
  };
}

export function isAssignmentAuditMetadataPage(
  value: unknown
): value is AssignmentAuditMetadataPage {
  return canDecodeContract(() => decodeAssignmentAuditMetadataPage(value));
}

function decodeMergeRequestDetails(
  record: Record<string, unknown>
): Omit<AssignmentMergeRequestProjection, "assignmentId" | "status"> {
  const sourceRevision = readOptionalControlPlaneString(
    record,
    "sourceRevision",
    "assignmentMergeRequestProjection"
  );
  if (
    sourceRevision !== undefined &&
    !gitObjectIdPattern.test(sourceRevision)
  ) {
    failContract(
      "assignmentMergeRequestProjection.sourceRevision",
      "must be a lowercase Git object ID"
    );
  }
  const mergeRequestId = readOptionalControlPlaneString(
    record,
    "mergeRequestId",
    "assignmentMergeRequestProjection"
  );
  const sourceBranch = readOptionalControlPlaneString(
    record,
    "sourceBranch",
    "assignmentMergeRequestProjection"
  );
  const targetBranch = readOptionalControlPlaneString(
    record,
    "targetBranch",
    "assignmentMergeRequestProjection"
  );
  const title = readOptionalControlPlaneString(
    record,
    "title",
    "assignmentMergeRequestProjection"
  );
  const url = Object.hasOwn(record, "url")
    ? readControlPlaneAbsoluteUrl(
        record.url,
        "assignmentMergeRequestProjection.url",
        "https:"
      )
    : undefined;
  const updatedAt = Object.hasOwn(record, "updatedAt")
    ? readContractTimestamp(
        record.updatedAt,
        "assignmentMergeRequestProjection.updatedAt"
      )
    : undefined;
  const auditRecordId = readOptionalControlPlaneString(
    record,
    "auditRecordId",
    "assignmentMergeRequestProjection"
  );
  return {
    ...(sourceRevision === undefined ? {} : { sourceRevision }),
    ...(mergeRequestId === undefined ? {} : { mergeRequestId }),
    ...(sourceBranch === undefined ? {} : { sourceBranch }),
    ...(targetBranch === undefined ? {} : { targetBranch }),
    ...(title === undefined ? {} : { title }),
    ...(url === undefined ? {} : { url }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
    ...(auditRecordId === undefined ? {} : { auditRecordId })
  };
}

function validateOutputPromotionState(
  status: OutputPromotionProjection["status"],
  optional: Pick<
    OutputPromotionProjection,
    "decidedBySubject" | "failureCode" | "targetDatasetVersion"
  >
): void {
  const decided = optional.decidedBySubject !== undefined;
  const targeted = optional.targetDatasetVersion !== undefined;
  const failed = optional.failureCode !== undefined;
  const valid =
    (status === "requested" && !decided && !targeted && !failed) ||
    (status === "rejected" && decided && !targeted && !failed) ||
    (["approved", "promoting", "promoted"].includes(status) &&
      decided &&
      targeted &&
      !failed) ||
    (status === "failed" && decided && targeted && failed);
  if (!valid) {
    failContract(
      "outputPromotionProjection",
      "contains fields inconsistent with its status"
    );
  }
}

function readAuditCategories(
  value: unknown,
  path: string
): AssignmentAuditCategory[] {
  const values = readControlPlaneDecodedArray(value, path, (item) => {
    if (!isAssignmentAuditCategory(item)) {
      failContract(path, "contains an unknown audit category");
    }
    return item;
  });
  if (values.length === 0) {
    failContract(path, "must contain at least one category");
  }
  if (new Set(values).size !== values.length) {
    failContract(path, "must not contain duplicate categories");
  }
  return values;
}
