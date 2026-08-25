export const assignmentLifecycleStates = [
  "draft",
  "provisioning",
  "ready",
  "running",
  "paused",
  "closed",
  "retained",
  "deleted"
] as const;

export type AssignmentLifecycleState =
  (typeof assignmentLifecycleStates)[number];

const assignmentLifecycleStateSet = new Set<string>(assignmentLifecycleStates);

export const assignmentRuntimeSessionStates = [
  "starting",
  "ready",
  "running",
  "pausing",
  "paused",
  "closing",
  "closed",
  "failed"
] as const;

export type AssignmentRuntimeSessionState =
  (typeof assignmentRuntimeSessionStates)[number];

const assignmentRuntimeSessionStateSet = new Set<string>(
  assignmentRuntimeSessionStates
);

export const assignmentLifecycleActions = [
  "provision",
  "mark-ready",
  "start",
  "pause",
  "resume",
  "close",
  "retain",
  "delete"
] as const;

export type AssignmentLifecycleAction =
  (typeof assignmentLifecycleActions)[number];

const assignmentLifecycleActionSet = new Set<string>(
  assignmentLifecycleActions
);

export const assignmentClientCapabilities = [
  "agent",
  "files",
  "git",
  "merge-request",
  "preview",
  "terminal"
] as const;

export type AssignmentClientCapability =
  (typeof assignmentClientCapabilities)[number];

export const assignmentCapabilities = [
  ...assignmentClientCapabilities,
  "docker"
] as const;

export type AssignmentCapability = (typeof assignmentCapabilities)[number];

const assignmentCapabilitySet = new Set<string>(assignmentCapabilities);

export interface AssignmentGitLabPolicy {
  readonly projectId: string;
  readonly targetBranch: string;
  readonly sandboxBranch: string;
}

export interface AssignmentDatasetPolicy {
  readonly datasetId: string;
  readonly version: string;
  readonly mountMode: "read-only";
  readonly outputPath: string;
}

export interface AssignmentResourceQuota {
  readonly cpuCores: number;
  readonly memoryMiB: number;
  readonly diskMiB: number;
  readonly maxProcesses: number;
}

export interface AssignmentLlmQuota {
  readonly maxRequests: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxCostUsd: number;
}

export interface AssignmentPolicy {
  readonly oidcSubject: string;
  readonly gitLab: AssignmentGitLabPolicy;
  readonly workspaceImageDigest: string;
  readonly dataset: AssignmentDatasetPolicy;
  readonly modelAllowlist: readonly string[];
  readonly resourceQuota: AssignmentResourceQuota;
  readonly llmQuota: AssignmentLlmQuota;
  readonly capabilities: readonly AssignmentCapability[];
  readonly idlePauseAfterSeconds: number;
  readonly warmResumeRetentionSeconds: number;
  readonly retentionDays: number;
}

export interface RuntimeSession {
  readonly id: string;
  readonly assignmentId: string;
  readonly state: AssignmentRuntimeSessionState;
  readonly generation: number;
  readonly startedAt?: string;
  readonly lastActiveAt?: string;
  readonly stoppedAt?: string;
  readonly failureCode?: string;
}

export interface AuditCorrelation {
  /** Server-generated immutable audit record identifier. */
  readonly auditRecordId: string;
  /** Untrusted end-to-end trace hint; never an audit-record identity. */
  readonly correlationId: string;
  readonly assignmentId: string;
  readonly oidcSubject: string;
  readonly runtimeSessionId?: string;
  /** Request identifier assigned at the authenticated edge. */
  readonly edgeRequestId?: string;
  readonly gitLabProjectId?: string;
  readonly targetBranch?: string;
  readonly mergeRequestId?: string;
  readonly datasetId?: string;
  readonly datasetVersion?: string;
  readonly model?: string;
  /** Authoritative request identifier returned by the LLM proxy/New API. */
  readonly newApiRequestId?: string;
  readonly idempotencyKey?: string;
  readonly occurredAt: string;
}

/**
 * Correlation fields accepted from an untrusted command caller. The
 * authoritative service derives assignment, actor, runtime, and time fields
 * from authentication and server state when it creates AuditCorrelation.
 */
export interface AuditCorrelationInput {
  readonly correlationId: string;
  /** Optional untrusted caller request trace; the edge derives its own ID. */
  readonly callerRequestId?: string;
}

export interface Assignment {
  readonly id: string;
  readonly state: AssignmentLifecycleState;
  readonly policy: AssignmentPolicy;
  readonly runtimeSession?: RuntimeSession;
  readonly lastMutationAudit?: AuditCorrelation;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AssignmentLifecycleRequest {
  readonly assignmentId: string;
  readonly action: AssignmentLifecycleAction;
  readonly idempotencyKey: string;
  readonly correlation: AuditCorrelationInput;
  /**
   * Optimistic-concurrency token for the assignment version observed by the
   * caller. A state-only precondition cannot detect an ABA transition such as
   * running -> paused -> running.
   */
  readonly expectedVersion: number;
  /** Optional diagnostic precondition; servers must still compare version. */
  readonly expectedState?: AssignmentLifecycleState;
}

export const assignmentLifecycleReceiptOutcomes = [
  "applied",
  "replayed"
] as const;

export type AssignmentLifecycleReceiptOutcome =
  (typeof assignmentLifecycleReceiptOutcomes)[number];

const assignmentLifecycleReceiptOutcomeSet = new Set<string>(
  assignmentLifecycleReceiptOutcomes
);

/**
 * Durable result metadata for an idempotent lifecycle command. The request
 * fingerprint is generated by the authoritative service from the normalized,
 * authorized payload. Reusing a key with another fingerprint is a conflict;
 * reusing it with the same fingerprint returns the original result as a
 * `replayed` receipt.
 */
export interface AssignmentLifecycleReceipt {
  readonly assignmentId: string;
  readonly action: AssignmentLifecycleAction;
  readonly idempotencyKey: string;
  /** Lowercase SHA-256 of the normalized, authorized effect inputs. */
  readonly requestFingerprint: string;
  readonly outcome: AssignmentLifecycleReceiptOutcome;
  readonly fromState: AssignmentLifecycleState;
  readonly toState: AssignmentLifecycleState;
  readonly previousVersion: number;
  readonly resultingVersion: number;
  /** References the server-generated AuditCorrelation.auditRecordId. */
  readonly auditRecordId: string;
  readonly completedAt: string;
}

export interface AssignmentLifecycleResult {
  readonly assignment: Assignment;
  readonly receipt: AssignmentLifecycleReceipt;
}

const lifecycleTransitions: ReadonlyMap<
  AssignmentLifecycleState,
  ReadonlySet<AssignmentLifecycleState>
> = new Map([
  ["draft", new Set(["provisioning"])],
  ["provisioning", new Set(["ready"])],
  ["ready", new Set(["running", "paused", "closed"])],
  ["running", new Set(["paused", "closed"])],
  ["paused", new Set(["running", "closed"])],
  ["closed", new Set(["retained", "deleted"])],
  ["retained", new Set(["deleted"])],
  ["deleted", new Set()]
]);

const lifecycleActionTargets: ReadonlyMap<
  AssignmentLifecycleAction,
  AssignmentLifecycleState
> = new Map([
  ["provision", "provisioning"],
  ["mark-ready", "ready"],
  ["start", "running"],
  ["pause", "paused"],
  ["resume", "running"],
  ["close", "closed"],
  ["retain", "retained"],
  ["delete", "deleted"]
]);

const lifecycleActionsByState: ReadonlyMap<
  AssignmentLifecycleState,
  ReadonlySet<AssignmentLifecycleAction>
> = new Map([
  ["draft", new Set(["provision"])],
  ["provisioning", new Set(["mark-ready"])],
  ["ready", new Set(["start", "pause", "close"])],
  ["running", new Set(["pause", "close"])],
  ["paused", new Set(["resume", "close"])],
  ["closed", new Set(["retain", "delete"])],
  ["retained", new Set(["delete"])],
  ["deleted", new Set()]
]);

export function isAssignmentLifecycleState(
  value: unknown
): value is AssignmentLifecycleState {
  return typeof value === "string" && assignmentLifecycleStateSet.has(value);
}

export function isAssignmentRuntimeSessionState(
  value: unknown
): value is AssignmentRuntimeSessionState {
  return (
    typeof value === "string" && assignmentRuntimeSessionStateSet.has(value)
  );
}

export function isAssignmentLifecycleAction(
  value: unknown
): value is AssignmentLifecycleAction {
  return typeof value === "string" && assignmentLifecycleActionSet.has(value);
}

export function isAssignmentCapability(
  value: unknown
): value is AssignmentCapability {
  return typeof value === "string" && assignmentCapabilitySet.has(value);
}

export function isAssignmentLifecycleReceiptOutcome(
  value: unknown
): value is AssignmentLifecycleReceiptOutcome {
  return (
    typeof value === "string" && assignmentLifecycleReceiptOutcomeSet.has(value)
  );
}

export function isTerminalAssignmentLifecycleState(
  state: AssignmentLifecycleState
): boolean {
  return state === "deleted";
}

export function getAssignmentLifecycleActionTarget(
  action: AssignmentLifecycleAction
): AssignmentLifecycleState {
  const target = lifecycleActionTargets.get(action);

  if (!target) {
    throw new Error(`Unknown assignment lifecycle action: ${action}`);
  }

  return target;
}

export function isAssignmentLifecycleTransitionAllowed(
  from: AssignmentLifecycleState,
  to: AssignmentLifecycleState
): boolean {
  return lifecycleTransitions.get(from)?.has(to) ?? false;
}

export function isAssignmentLifecycleActionAllowed(
  from: AssignmentLifecycleState,
  action: AssignmentLifecycleAction
): boolean {
  return lifecycleActionsByState.get(from)?.has(action) ?? false;
}

export {
  decodeAssignment,
  decodeAssignmentPolicy,
  decodeAuditCorrelation,
  decodeRuntimeSession,
  isAssignment,
  isAssignmentPolicy,
  isAuditCorrelation,
  isRuntimeSession
} from "./decoder.ts";

export {
  decodeAssignmentLifecycleReceipt,
  decodeAssignmentLifecycleRequest,
  decodeAssignmentLifecycleResult,
  decodeAuditCorrelationInput,
  isAssignmentLifecycleReceipt,
  isAssignmentLifecycleRequest,
  isAssignmentLifecycleResult,
  isAuditCorrelationInput
} from "./lifecycleDecoder.ts";

export {
  agentActions,
  agentGrantStates,
  agentLeaseStates,
  isAgentAction,
  isAgentGrantState,
  isAgentLeaseState,
  isAgentLeaseTransitionAllowed,
  isAgentLeaseWithinGrant,
  isRoomEventKind,
  isRoomEventGapReason,
  isRoomLifecycleState,
  isRoomLifecycleTransitionAllowed,
  isRoomMemberPermission,
  isRoomMemberPermissionAllowed,
  isRoomMemberRole,
  isRoomWorkspaceOperationKind,
  permissionsForRoomMemberRole,
  roomEventKinds,
  roomEventGapReasons,
  roomLifecycleStates,
  roomMemberPermissions,
  roomMemberRoles,
  roomWorkspaceOperationKinds
} from "./room.ts";

export {
  decodeAgentGrant,
  decodeAgentLease,
  decodeRoom,
  decodeRoomEvent,
  decodeRoomEventGap,
  decodeRoomEventReplayPage,
  decodeRoomEventReplayRequest,
  decodeRoomMember,
  decodeRoomWorkspaceConflict,
  decodeRoomWorkspaceMutation,
  decodeRoomWorkspaceRevision,
  isAgentGrant,
  isAgentLease,
  isRoom,
  isRoomEvent,
  isRoomEventGap,
  isRoomEventReplayPage,
  isRoomEventReplayRequest,
  isRoomMember,
  isRoomWorkspaceConflict,
  isRoomWorkspaceMutation,
  isRoomWorkspaceRevision
} from "./roomDecoder.ts";

export type {
  AgentAction,
  AgentGrant,
  AgentGrantState,
  AgentLease,
  AgentLeaseState,
  Room,
  RoomEvent,
  RoomEventGap,
  RoomEventGapReason,
  RoomEventKind,
  RoomEventPayload,
  RoomEventPayloadScalar,
  RoomEventReplayPage,
  RoomEventReplayRequest,
  RoomLifecycleState,
  RoomMember,
  RoomMemberPermission,
  RoomMemberRole,
  RoomWorkspaceConflict,
  RoomWorkspaceMutation,
  RoomWorkspaceOperationKind,
  RoomWorkspaceRevision
} from "./room.ts";

export {
  assignmentAuditCategories,
  assignmentAuditOutcomes,
  assignmentMergeRequestStatuses,
  assignmentWebSocketChannels,
  assignmentWebSocketTicketOutcomes,
  isAssignmentAuditCategory,
  isAssignmentAuditOutcome,
  isAssignmentMergeRequestStatus,
  isAssignmentWebSocketChannel,
  isAssignmentWebSocketTicketOutcome,
  isOutputPromotionDecision,
  isOutputPromotionStatus,
  outputPromotionDecisions,
  outputPromotionStatuses
} from "./v1ControlPlane.ts";

export {
  decodeAssignmentAuditMetadataPage,
  decodeAssignmentAuditMetadataQuery,
  decodeAssignmentAuditMetadataRecord,
  decodeAssignmentMergeRequestEnsureRequest,
  decodeAssignmentMergeRequestProjection,
  decodeAssignmentWebSocketTicket,
  decodeAssignmentWebSocketTicketRequest,
  decodeOutputPromotionDecisionRequest,
  decodeOutputPromotionProjection,
  decodeOutputPromotionRequest,
  isAssignmentAuditMetadataPage,
  isAssignmentAuditMetadataQuery,
  isAssignmentAuditMetadataRecord,
  isAssignmentMergeRequestEnsureRequest,
  isAssignmentMergeRequestProjection,
  isAssignmentWebSocketTicket,
  isAssignmentWebSocketTicketRequest,
  isOutputPromotionDecisionRequest,
  isOutputPromotionProjection,
  isOutputPromotionRequest
} from "./v1ControlPlaneDecoder.ts";

export type {
  AssignmentAuditCategory,
  AssignmentAuditMetadataPage,
  AssignmentAuditMetadataQuery,
  AssignmentAuditMetadataRecord,
  AssignmentAuditOutcome,
  AssignmentMergeRequestEnsureRequest,
  AssignmentMergeRequestProjection,
  AssignmentMergeRequestStatus,
  AssignmentWebSocketChannel,
  AssignmentWebSocketTicket,
  AssignmentWebSocketTicketOutcome,
  AssignmentWebSocketTicketRequest,
  OutputPromotionDecision,
  OutputPromotionDecisionRequest,
  OutputPromotionProjection,
  OutputPromotionRequest,
  OutputPromotionStatus
} from "./v1ControlPlane.ts";

export {
  assignmentEffectOperations,
  assignmentEffectReceiptOutcomes,
  isAssignmentEffectOperation,
  isAssignmentEffectReceiptOutcome
} from "./v1ControlPlaneReceipt.ts";

export {
  decodeAssignmentEffectReceipt,
  decodeAssignmentMergeRequestEnsureResult,
  decodeAssignmentWebSocketTicketResult,
  decodeOutputPromotionResult,
  isAssignmentEffectReceipt,
  isAssignmentMergeRequestEnsureResult,
  isAssignmentWebSocketTicketResult,
  isOutputPromotionResult
} from "./v1ControlPlaneReceiptDecoder.ts";

export type {
  AssignmentEffectOperation,
  AssignmentEffectReceipt,
  AssignmentEffectReceiptOutcome,
  AssignmentMergeRequestEnsureResult,
  AssignmentWebSocketTicketResult,
  OutputPromotionResult
} from "./v1ControlPlaneReceipt.ts";
