import {
  canDecodeContract,
  failContract,
  readContractRecord,
  readContractSha256Digest,
  readContractString,
  readContractTimestamp
} from "./decoder.ts";
import {
  decodeAssignmentMergeRequestProjection,
  decodeAssignmentWebSocketTicket,
  decodeOutputPromotionProjection
} from "./v1ControlPlaneDecoder.ts";
import {
  isAssignmentEffectOperation,
  isAssignmentEffectReceiptOutcome,
  type AssignmentEffectReceipt,
  type AssignmentMergeRequestEnsureResult,
  type AssignmentWebSocketTicketResult,
  type OutputPromotionResult
} from "./v1ControlPlaneReceipt.ts";

export function decodeAssignmentEffectReceipt(
  value: unknown
): AssignmentEffectReceipt {
  const record = readContractRecord(value, "assignment effect receipt", [
    "assignmentId",
    "operation",
    "idempotencyKey",
    "requestFingerprint",
    "outcome",
    "auditRecordId",
    "completedAt"
  ]);
  if (!isAssignmentEffectOperation(record.operation)) {
    failContract(
      "assignmentEffectReceipt.operation",
      "must be a known effect operation"
    );
  }
  if (!isAssignmentEffectReceiptOutcome(record.outcome)) {
    failContract(
      "assignmentEffectReceipt.outcome",
      "must be a known receipt outcome"
    );
  }
  return {
    assignmentId: readContractString(
      record.assignmentId,
      "assignmentEffectReceipt.assignmentId"
    ),
    operation: record.operation,
    idempotencyKey: readContractString(
      record.idempotencyKey,
      "assignmentEffectReceipt.idempotencyKey"
    ),
    requestFingerprint: readContractSha256Digest(
      record.requestFingerprint,
      "assignmentEffectReceipt.requestFingerprint"
    ),
    outcome: record.outcome,
    auditRecordId: readContractString(
      record.auditRecordId,
      "assignmentEffectReceipt.auditRecordId"
    ),
    completedAt: readContractTimestamp(
      record.completedAt,
      "assignmentEffectReceipt.completedAt"
    )
  };
}

export function isAssignmentEffectReceipt(
  value: unknown
): value is AssignmentEffectReceipt {
  return canDecodeContract(() => decodeAssignmentEffectReceipt(value));
}

export function decodeAssignmentWebSocketTicketResult(
  value: unknown
): AssignmentWebSocketTicketResult {
  const record = readContractRecord(
    value,
    "assignment WebSocket ticket result",
    ["ticket", "receipt"]
  );
  const ticket = decodeAssignmentWebSocketTicket(record.ticket);
  const receipt = decodeAssignmentEffectReceipt(record.receipt);
  validateEffectResult(receipt, ticket.assignmentId, "websocket-ticket");
  if (
    ticket.auditRecordId !== receipt.auditRecordId ||
    (ticket.outcome === "issued") !== (receipt.outcome === "applied") ||
    Date.parse(receipt.completedAt) < Date.parse(ticket.issuedAt)
  ) {
    failContract(
      "assignmentWebSocketTicketResult",
      "does not match its idempotency receipt"
    );
  }
  return { receipt, ticket };
}

export function isAssignmentWebSocketTicketResult(
  value: unknown
): value is AssignmentWebSocketTicketResult {
  return canDecodeContract(() => decodeAssignmentWebSocketTicketResult(value));
}

export function decodeAssignmentMergeRequestEnsureResult(
  value: unknown
): AssignmentMergeRequestEnsureResult {
  const record = readContractRecord(
    value,
    "assignment merge request ensure result",
    ["projection", "receipt"]
  );
  const projection = decodeAssignmentMergeRequestProjection(record.projection);
  const receipt = decodeAssignmentEffectReceipt(record.receipt);
  validateEffectResult(
    receipt,
    projection.assignmentId,
    "merge-request-ensure"
  );
  if (
    projection.auditRecordId !== undefined &&
    projection.auditRecordId !== receipt.auditRecordId
  ) {
    failContract(
      "assignmentMergeRequestEnsureResult",
      "does not match its idempotency receipt"
    );
  }
  return { projection, receipt };
}

export function isAssignmentMergeRequestEnsureResult(
  value: unknown
): value is AssignmentMergeRequestEnsureResult {
  return canDecodeContract(() =>
    decodeAssignmentMergeRequestEnsureResult(value)
  );
}

export function decodeOutputPromotionResult(
  value: unknown
): OutputPromotionResult {
  const record = readContractRecord(value, "output promotion result", [
    "promotion",
    "receipt"
  ]);
  const promotion = decodeOutputPromotionProjection(record.promotion);
  const receipt = decodeAssignmentEffectReceipt(record.receipt);
  if (
    receipt.operation !== "output-promotion-request" &&
    receipt.operation !== "output-promotion-decision"
  ) {
    failContract(
      "outputPromotionResult.receipt.operation",
      "must be an output promotion operation"
    );
  }
  validateEffectResult(receipt, promotion.assignmentId, receipt.operation);
  if (promotion.auditRecordId !== receipt.auditRecordId) {
    failContract(
      "outputPromotionResult",
      "does not match its idempotency receipt"
    );
  }
  return { promotion, receipt };
}

export function isOutputPromotionResult(
  value: unknown
): value is OutputPromotionResult {
  return canDecodeContract(() => decodeOutputPromotionResult(value));
}

function validateEffectResult(
  receipt: AssignmentEffectReceipt,
  assignmentId: string,
  operation: AssignmentEffectReceipt["operation"]
): void {
  if (
    receipt.assignmentId !== assignmentId ||
    receipt.operation !== operation
  ) {
    failContract(
      "assignmentEffectResult.receipt",
      "does not match the returned effect"
    );
  }
}
