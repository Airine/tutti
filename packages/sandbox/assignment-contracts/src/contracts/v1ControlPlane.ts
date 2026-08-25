import type { AuditCorrelation, AuditCorrelationInput } from "./index.ts";

export const assignmentWebSocketChannels = Object.freeze([
  "events",
  "terminal"
] as const);

export type AssignmentWebSocketChannel =
  (typeof assignmentWebSocketChannels)[number];

export const assignmentWebSocketTicketOutcomes = Object.freeze([
  "issued",
  "replayed"
] as const);

export type AssignmentWebSocketTicketOutcome =
  (typeof assignmentWebSocketTicketOutcomes)[number];

export const assignmentMergeRequestStatuses = Object.freeze([
  "unavailable",
  "open",
  "closed",
  "merged"
] as const);

export type AssignmentMergeRequestStatus =
  (typeof assignmentMergeRequestStatuses)[number];

export const outputPromotionStatuses = Object.freeze([
  "requested",
  "approved",
  "rejected",
  "promoting",
  "promoted",
  "failed"
] as const);

export type OutputPromotionStatus = (typeof outputPromotionStatuses)[number];

export const outputPromotionDecisions = Object.freeze([
  "approve",
  "reject"
] as const);

export type OutputPromotionDecision = (typeof outputPromotionDecisions)[number];

export const assignmentAuditCategories = Object.freeze([
  "lifecycle",
  "authorization",
  "agent",
  "terminal",
  "git",
  "merge-request",
  "dataset",
  "output-promotion",
  "llm"
] as const);

export type AssignmentAuditCategory =
  (typeof assignmentAuditCategories)[number];

export const assignmentAuditOutcomes = Object.freeze([
  "succeeded",
  "denied",
  "failed"
] as const);

export type AssignmentAuditOutcome = (typeof assignmentAuditOutcomes)[number];

const assignmentWebSocketChannelSet = new Set<string>(
  assignmentWebSocketChannels
);
const assignmentWebSocketTicketOutcomeSet = new Set<string>(
  assignmentWebSocketTicketOutcomes
);
const assignmentMergeRequestStatusSet = new Set<string>(
  assignmentMergeRequestStatuses
);
const outputPromotionStatusSet = new Set<string>(outputPromotionStatuses);
const outputPromotionDecisionSet = new Set<string>(outputPromotionDecisions);
const assignmentAuditCategorySet = new Set<string>(assignmentAuditCategories);
const assignmentAuditOutcomeSet = new Set<string>(assignmentAuditOutcomes);

/**
 * Requests a one-shot, assignment-scoped WebSocket URL. The authenticated edge
 * derives the actor and never accepts a daemon capability or bearer credential
 * in this payload.
 */
export interface AssignmentWebSocketTicketRequest {
  readonly assignmentId: string;
  readonly channel: AssignmentWebSocketChannel;
  readonly idempotencyKey: string;
  readonly correlation: AuditCorrelationInput;
  readonly sessionId?: string;
  readonly afterSeq?: number;
}

export interface AssignmentWebSocketTicket {
  readonly assignmentId: string;
  readonly ticketId: string;
  readonly channel: AssignmentWebSocketChannel;
  readonly url: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly policyVersion: number;
  readonly outcome: AssignmentWebSocketTicketOutcome;
  readonly auditRecordId: string;
  readonly sessionId?: string;
  readonly afterSeq?: number;
}

/**
 * Intentionally contains no project, branch, title, URL, or GitLab identity.
 * Those values are derived from the materialized Assignment policy.
 */
export interface AssignmentMergeRequestEnsureRequest {
  readonly assignmentId: string;
  readonly idempotencyKey: string;
  readonly correlation: AuditCorrelationInput;
}

export interface AssignmentMergeRequestProjection {
  readonly assignmentId: string;
  readonly status: AssignmentMergeRequestStatus;
  readonly sourceRevision?: string;
  readonly mergeRequestId?: string;
  readonly sourceBranch?: string;
  readonly targetBranch?: string;
  readonly title?: string;
  readonly url?: string;
  readonly updatedAt?: string;
  readonly auditRecordId?: string;
}

export interface OutputPromotionRequest {
  readonly assignmentId: string;
  readonly outputPath: string;
  readonly contentSha256: string;
  readonly expectedAssignmentVersion: number;
  readonly idempotencyKey: string;
  readonly correlation: AuditCorrelationInput;
}

export interface OutputPromotionDecisionRequest {
  readonly assignmentId: string;
  readonly promotionId: string;
  readonly decision: OutputPromotionDecision;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly correlation: AuditCorrelationInput;
}

export interface OutputPromotionProjection {
  readonly id: string;
  readonly assignmentId: string;
  readonly outputPath: string;
  readonly contentSha256: string;
  readonly status: OutputPromotionStatus;
  readonly version: number;
  readonly requestedBySubject: string;
  readonly requestedAt: string;
  readonly updatedAt: string;
  readonly auditRecordId: string;
  readonly decidedBySubject?: string;
  readonly targetDatasetVersion?: string;
  readonly failureCode?: string;
}

export interface AssignmentAuditMetadataQuery {
  readonly assignmentId: string;
  readonly categories: readonly AssignmentAuditCategory[];
  readonly limit: number;
  readonly afterCursor?: string;
}

export interface AssignmentAuditMetadataRecord {
  readonly category: AssignmentAuditCategory;
  readonly action: string;
  readonly outcome: AssignmentAuditOutcome;
  readonly correlation: AuditCorrelation;
}

export interface AssignmentAuditMetadataPage {
  readonly assignmentId: string;
  readonly records: readonly AssignmentAuditMetadataRecord[];
  readonly nextCursor?: string;
}

export function isAssignmentWebSocketChannel(
  value: unknown
): value is AssignmentWebSocketChannel {
  return typeof value === "string" && assignmentWebSocketChannelSet.has(value);
}

export function isAssignmentWebSocketTicketOutcome(
  value: unknown
): value is AssignmentWebSocketTicketOutcome {
  return (
    typeof value === "string" && assignmentWebSocketTicketOutcomeSet.has(value)
  );
}

export function isAssignmentMergeRequestStatus(
  value: unknown
): value is AssignmentMergeRequestStatus {
  return (
    typeof value === "string" && assignmentMergeRequestStatusSet.has(value)
  );
}

export function isOutputPromotionStatus(
  value: unknown
): value is OutputPromotionStatus {
  return typeof value === "string" && outputPromotionStatusSet.has(value);
}

export function isOutputPromotionDecision(
  value: unknown
): value is OutputPromotionDecision {
  return typeof value === "string" && outputPromotionDecisionSet.has(value);
}

export function isAssignmentAuditCategory(
  value: unknown
): value is AssignmentAuditCategory {
  return typeof value === "string" && assignmentAuditCategorySet.has(value);
}

export function isAssignmentAuditOutcome(
  value: unknown
): value is AssignmentAuditOutcome {
  return typeof value === "string" && assignmentAuditOutcomeSet.has(value);
}
