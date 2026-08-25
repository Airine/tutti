import type {
  AssignmentMergeRequestProjection,
  AssignmentWebSocketTicket,
  OutputPromotionProjection
} from "./v1ControlPlane.ts";

export const assignmentEffectOperations = Object.freeze([
  "websocket-ticket",
  "merge-request-ensure",
  "output-promotion-request",
  "output-promotion-decision"
] as const);

export type AssignmentEffectOperation =
  (typeof assignmentEffectOperations)[number];

export const assignmentEffectReceiptOutcomes = Object.freeze([
  "applied",
  "replayed"
] as const);

export type AssignmentEffectReceiptOutcome =
  (typeof assignmentEffectReceiptOutcomes)[number];

const assignmentEffectOperationSet = new Set<string>(
  assignmentEffectOperations
);
const assignmentEffectReceiptOutcomeSet = new Set<string>(
  assignmentEffectReceiptOutcomes
);

export interface AssignmentEffectReceipt {
  readonly assignmentId: string;
  readonly operation: AssignmentEffectOperation;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly outcome: AssignmentEffectReceiptOutcome;
  readonly auditRecordId: string;
  readonly completedAt: string;
}

export interface AssignmentWebSocketTicketResult {
  readonly ticket: AssignmentWebSocketTicket;
  readonly receipt: AssignmentEffectReceipt;
}

export interface AssignmentMergeRequestEnsureResult {
  readonly projection: AssignmentMergeRequestProjection;
  readonly receipt: AssignmentEffectReceipt;
}

export interface OutputPromotionResult {
  readonly promotion: OutputPromotionProjection;
  readonly receipt: AssignmentEffectReceipt;
}

export function isAssignmentEffectOperation(
  value: unknown
): value is AssignmentEffectOperation {
  return typeof value === "string" && assignmentEffectOperationSet.has(value);
}

export function isAssignmentEffectReceiptOutcome(
  value: unknown
): value is AssignmentEffectReceiptOutcome {
  return (
    typeof value === "string" && assignmentEffectReceiptOutcomeSet.has(value)
  );
}
