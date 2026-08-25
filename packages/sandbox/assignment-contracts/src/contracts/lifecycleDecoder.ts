import {
  canDecodeContract,
  decodeAssignment,
  failContract,
  readContractNonNegativeInteger,
  readContractRecord,
  readContractSha256Digest,
  readContractString,
  readContractTimestamp
} from "./decoder.ts";
import {
  getAssignmentLifecycleActionTarget,
  isAssignmentLifecycleAction,
  isAssignmentLifecycleActionAllowed,
  isAssignmentLifecycleReceiptOutcome,
  isAssignmentLifecycleState,
  isAssignmentLifecycleTransitionAllowed,
  type AssignmentLifecycleReceipt,
  type AssignmentLifecycleRequest,
  type AssignmentLifecycleResult,
  type AssignmentLifecycleState,
  type AuditCorrelationInput
} from "./index.ts";

export function decodeAuditCorrelationInput(
  value: unknown
): AuditCorrelationInput {
  const record = readContractRecord(
    value,
    "audit correlation input",
    ["correlationId"],
    ["callerRequestId"]
  );
  const callerRequestId = readOptionalString(
    record,
    "callerRequestId",
    "correlation"
  );
  return {
    correlationId: readContractString(
      record.correlationId,
      "correlation.correlationId"
    ),
    ...(callerRequestId === undefined ? {} : { callerRequestId })
  };
}

export function isAuditCorrelationInput(
  value: unknown
): value is AuditCorrelationInput {
  return canDecodeContract(() => decodeAuditCorrelationInput(value));
}

export function decodeAssignmentLifecycleRequest(
  value: unknown
): AssignmentLifecycleRequest {
  const record = readContractRecord(
    value,
    "assignment lifecycle request",
    [
      "assignmentId",
      "action",
      "idempotencyKey",
      "correlation",
      "expectedVersion"
    ],
    ["expectedState"]
  );
  const action = record.action;
  if (!isAssignmentLifecycleAction(action)) {
    failContract("lifecycleRequest.action", "must be a known lifecycle action");
  }
  const expectedState = readOptionalLifecycleState(
    record,
    "expectedState",
    "lifecycleRequest"
  );
  if (
    expectedState !== undefined &&
    !isAssignmentLifecycleActionAllowed(expectedState, action)
  ) {
    failContract(
      "lifecycleRequest.expectedState",
      `does not allow lifecycle action ${action}`
    );
  }

  return {
    assignmentId: readContractString(
      record.assignmentId,
      "lifecycleRequest.assignmentId"
    ),
    action,
    idempotencyKey: readContractString(
      record.idempotencyKey,
      "lifecycleRequest.idempotencyKey"
    ),
    correlation: decodeAuditCorrelationInput(record.correlation),
    expectedVersion: readContractNonNegativeInteger(
      record.expectedVersion,
      "lifecycleRequest.expectedVersion"
    ),
    ...(expectedState === undefined ? {} : { expectedState })
  };
}

export function isAssignmentLifecycleRequest(
  value: unknown
): value is AssignmentLifecycleRequest {
  return canDecodeContract(() => decodeAssignmentLifecycleRequest(value));
}

export function decodeAssignmentLifecycleReceipt(
  value: unknown
): AssignmentLifecycleReceipt {
  const record = readContractRecord(value, "assignment lifecycle receipt", [
    "assignmentId",
    "action",
    "idempotencyKey",
    "requestFingerprint",
    "outcome",
    "fromState",
    "toState",
    "previousVersion",
    "resultingVersion",
    "auditRecordId",
    "completedAt"
  ]);
  const action = record.action;
  if (!isAssignmentLifecycleAction(action)) {
    failContract("lifecycleReceipt.action", "must be a known lifecycle action");
  }
  const outcome = record.outcome;
  if (!isAssignmentLifecycleReceiptOutcome(outcome)) {
    failContract("lifecycleReceipt.outcome", "must be a known receipt outcome");
  }
  const fromState = readLifecycleState(
    record.fromState,
    "lifecycleReceipt.fromState"
  );
  const toState = readLifecycleState(
    record.toState,
    "lifecycleReceipt.toState"
  );
  validateReceiptTransition(action, fromState, toState);

  const previousVersion = readContractNonNegativeInteger(
    record.previousVersion,
    "lifecycleReceipt.previousVersion"
  );
  const resultingVersion = readContractNonNegativeInteger(
    record.resultingVersion,
    "lifecycleReceipt.resultingVersion"
  );
  if (resultingVersion !== previousVersion + 1) {
    failContract(
      "lifecycleReceipt.resultingVersion",
      "must increment previousVersion exactly once"
    );
  }

  return {
    assignmentId: readContractString(
      record.assignmentId,
      "lifecycleReceipt.assignmentId"
    ),
    action,
    idempotencyKey: readContractString(
      record.idempotencyKey,
      "lifecycleReceipt.idempotencyKey"
    ),
    requestFingerprint: readContractSha256Digest(
      record.requestFingerprint,
      "lifecycleReceipt.requestFingerprint"
    ),
    outcome,
    fromState,
    toState,
    previousVersion,
    resultingVersion,
    auditRecordId: readContractString(
      record.auditRecordId,
      "lifecycleReceipt.auditRecordId"
    ),
    completedAt: readContractTimestamp(
      record.completedAt,
      "lifecycleReceipt.completedAt"
    )
  };
}

export function isAssignmentLifecycleReceipt(
  value: unknown
): value is AssignmentLifecycleReceipt {
  return canDecodeContract(() => decodeAssignmentLifecycleReceipt(value));
}

export function decodeAssignmentLifecycleResult(
  value: unknown
): AssignmentLifecycleResult {
  const record = readContractRecord(value, "assignment lifecycle result", [
    "assignment",
    "receipt"
  ]);
  const assignment = decodeAssignment(record.assignment);
  const receipt = decodeAssignmentLifecycleReceipt(record.receipt);
  if (assignment.id !== receipt.assignmentId) {
    failContract(
      "lifecycleResult.assignment.id",
      "must match receipt.assignmentId"
    );
  }
  if (assignment.state !== receipt.toState) {
    failContract(
      "lifecycleResult.assignment.state",
      "must match receipt.toState"
    );
  }
  if (assignment.version !== receipt.resultingVersion) {
    failContract(
      "lifecycleResult.assignment.version",
      "must match receipt.resultingVersion"
    );
  }
  if (assignment.lastMutationAudit !== undefined) {
    if (assignment.lastMutationAudit.auditRecordId !== receipt.auditRecordId) {
      failContract(
        "lifecycleResult.assignment.lastMutationAudit.auditRecordId",
        "must match receipt.auditRecordId"
      );
    }
    if (
      assignment.lastMutationAudit.idempotencyKey !== receipt.idempotencyKey
    ) {
      failContract(
        "lifecycleResult.assignment.lastMutationAudit.idempotencyKey",
        "must match receipt.idempotencyKey"
      );
    }
  }
  return { assignment, receipt };
}

export function isAssignmentLifecycleResult(
  value: unknown
): value is AssignmentLifecycleResult {
  return canDecodeContract(() => decodeAssignmentLifecycleResult(value));
}

function validateReceiptTransition(
  action: AssignmentLifecycleReceipt["action"],
  fromState: AssignmentLifecycleState,
  toState: AssignmentLifecycleState
): void {
  if (!isAssignmentLifecycleActionAllowed(fromState, action)) {
    failContract(
      "lifecycleReceipt.fromState",
      `does not allow lifecycle action ${action}`
    );
  }
  if (
    getAssignmentLifecycleActionTarget(action) !== toState ||
    !isAssignmentLifecycleTransitionAllowed(fromState, toState)
  ) {
    failContract(
      "lifecycleReceipt.toState",
      `is not the target of lifecycle action ${action}`
    );
  }
}

function readLifecycleState(
  value: unknown,
  path: string
): AssignmentLifecycleState {
  if (!isAssignmentLifecycleState(value)) {
    failContract(path, "must be a known lifecycle state");
  }
  return value;
}

function readOptionalLifecycleState(
  record: Record<string, unknown>,
  key: string,
  path: string
): AssignmentLifecycleState | undefined {
  return Object.hasOwn(record, key)
    ? readLifecycleState(record[key], `${path}.${key}`)
    : undefined;
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
  path: string
): string | undefined {
  return Object.hasOwn(record, key)
    ? readContractString(record[key], `${path}.${key}`)
    : undefined;
}
