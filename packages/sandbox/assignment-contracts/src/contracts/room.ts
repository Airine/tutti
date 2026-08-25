export const roomLifecycleStates = Object.freeze([
  "creating",
  "active",
  "paused",
  "closing",
  "closed"
] as const);

export type RoomLifecycleState = (typeof roomLifecycleStates)[number];

export const roomMemberRoles = Object.freeze([
  "owner",
  "editor",
  "agent-operator",
  "viewer"
] as const);

export type RoomMemberRole = (typeof roomMemberRoles)[number];

export const roomMemberPermissions = Object.freeze([
  "room:read",
  "room:manage-members",
  "workspace:read",
  "workspace:write",
  "git:push",
  "preview:read",
  "preview:manage",
  "agent:observe",
  "agent:prompt",
  "agent:approve",
  "agent:grant"
] as const);

export type RoomMemberPermission = (typeof roomMemberPermissions)[number];

export const agentLeaseStates = Object.freeze([
  "requested",
  "active",
  "revoking",
  "revoked",
  "expired"
] as const);

export type AgentLeaseState = (typeof agentLeaseStates)[number];

export const agentGrantStates = Object.freeze(["active", "revoked"] as const);

export type AgentGrantState = (typeof agentGrantStates)[number];

export const agentActions = Object.freeze([
  "observe",
  "prompt",
  "approve",
  "cancel"
] as const);

export type AgentAction = (typeof agentActions)[number];

export const roomEventKinds = Object.freeze([
  "room.updated",
  "member.joined",
  "member.updated",
  "member.removed",
  "agent.grant.updated",
  "agent.lease.updated",
  "agent.activity",
  "workspace.revision",
  "git.updated",
  "preview.updated",
  "room.revoked"
] as const);

export type RoomEventKind = (typeof roomEventKinds)[number];

export const roomEventGapReasons = Object.freeze([
  "retention",
  "compaction",
  "authorization"
] as const);

export type RoomEventGapReason = (typeof roomEventGapReasons)[number];

export const roomWorkspaceOperationKinds = Object.freeze([
  "write",
  "delete",
  "rename"
] as const);

export type RoomWorkspaceOperationKind =
  (typeof roomWorkspaceOperationKinds)[number];

const roomLifecycleStateSet = new Set<string>(roomLifecycleStates);
const roomMemberRoleSet = new Set<string>(roomMemberRoles);
const roomMemberPermissionSet = new Set<string>(roomMemberPermissions);
const agentLeaseStateSet = new Set<string>(agentLeaseStates);
const agentGrantStateSet = new Set<string>(agentGrantStates);
const agentActionSet = new Set<string>(agentActions);
const roomEventKindSet = new Set<string>(roomEventKinds);
const roomEventGapReasonSet = new Set<string>(roomEventGapReasons);
const roomWorkspaceOperationKindSet = new Set<string>(
  roomWorkspaceOperationKinds
);

const rolePermissions: Readonly<
  Record<RoomMemberRole, readonly RoomMemberPermission[]>
> = {
  owner: roomMemberPermissions,
  editor: Object.freeze([
    "room:read",
    "workspace:read",
    "workspace:write",
    "git:push",
    "preview:read",
    "preview:manage"
  ] as const),
  "agent-operator": Object.freeze([
    "room:read",
    "workspace:read",
    "preview:read",
    "agent:observe",
    "agent:prompt",
    "agent:approve"
  ] as const),
  viewer: Object.freeze([
    "room:read",
    "workspace:read",
    "preview:read",
    "agent:observe"
  ] as const)
};

const roomLifecycleTransitions: ReadonlyMap<
  RoomLifecycleState,
  ReadonlySet<RoomLifecycleState>
> = new Map([
  ["creating", new Set(["active", "closing"])],
  ["active", new Set(["paused", "closing"])],
  ["paused", new Set(["active", "closing"])],
  ["closing", new Set(["closed"])],
  ["closed", new Set()]
]);

const agentLeaseTransitions: ReadonlyMap<
  AgentLeaseState,
  ReadonlySet<AgentLeaseState>
> = new Map([
  ["requested", new Set(["active", "revoked", "expired"])],
  ["active", new Set(["revoking", "revoked", "expired"])],
  ["revoking", new Set(["revoked"])],
  ["revoked", new Set()],
  ["expired", new Set()]
]);

export interface Room {
  readonly id: string;
  readonly assignmentId: string;
  readonly state: RoomLifecycleState;
  readonly policyVersion: number;
  readonly eventSeq: number;
  readonly workspaceGeneration: number;
  readonly previewNamespace: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RoomMember {
  readonly id: string;
  readonly roomId: string;
  readonly oidcSubject: string;
  readonly role: RoomMemberRole;
  readonly permissions: readonly RoomMemberPermission[];
  readonly policyVersion: number;
  readonly version: number;
  readonly joinedAt: string;
  readonly updatedAt: string;
}

export interface AgentGrant {
  readonly id: string;
  readonly roomId: string;
  readonly ownerSubject: string;
  readonly agentTargetId: string;
  readonly allowedActions: readonly AgentAction[];
  readonly state: AgentGrantState;
  readonly expiresAt: string;
  readonly policyVersion: number;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentLease {
  readonly id: string;
  readonly grantId: string;
  readonly roomId: string;
  readonly lessorSubject: string;
  readonly lesseeSubject: string;
  readonly agentTargetId: string;
  readonly state: AgentLeaseState;
  readonly permittedActions: readonly AgentAction[];
  readonly expiresAt: string;
  readonly maxTurns: number;
  readonly maxCostUsd: number;
  readonly policyVersion: number;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type RoomEventPayloadScalar = string | number | boolean | null;
export type RoomEventPayload = Readonly<Record<string, RoomEventPayloadScalar>>;

export interface RoomEvent {
  readonly roomId: string;
  readonly seq: number;
  readonly policyVersion: number;
  readonly actorSubject: string;
  readonly correlationId: string;
  readonly kind: RoomEventKind;
  readonly payload: RoomEventPayload;
  readonly occurredAt: string;
}

export interface RoomEventReplayRequest {
  readonly roomId: string;
  readonly afterSeq: number;
  readonly limit: number;
  readonly policyVersion: number;
}

export interface RoomEventGap {
  readonly roomId: string;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly reason: RoomEventGapReason;
}

export interface RoomEventReplayPage {
  readonly roomId: string;
  readonly afterSeq: number;
  readonly events: readonly RoomEvent[];
  readonly gaps: readonly RoomEventGap[];
  readonly nextSeq: number;
  readonly hasMore: boolean;
  readonly policyVersion: number;
}

export interface RoomWorkspaceRevision {
  readonly roomId: string;
  readonly revision: number;
  readonly changedPaths: readonly string[];
  readonly actorSubject: string;
  readonly occurredAt: string;
}

/**
 * A mutation carries only a logical path and content digest. The private
 * service obtains actor identity from authentication and content through its
 * bounded file/runner channel; raw file bytes are not part of this contract.
 */
export interface RoomWorkspaceMutation {
  readonly roomId: string;
  readonly baseRevision: number;
  readonly policyVersion: number;
  readonly operation: RoomWorkspaceOperationKind;
  readonly path: string;
  readonly targetPath?: string;
  readonly contentSha256?: string;
  readonly idempotencyKey: string;
}

export interface RoomWorkspaceConflict {
  readonly roomId: string;
  readonly path: string;
  readonly expectedRevision: number;
  readonly actualRevision: number;
  readonly detectedAt: string;
}

/**
 * Checks the immutable scope and capability relationship before a private
 * service accepts a delegated lease. Revoked/expired grants or leases are
 * never usable, even if their identifiers still match.
 */
export function isAgentLeaseWithinGrant(
  lease: AgentLease,
  grant: AgentGrant
): boolean {
  return (
    grant.state === "active" &&
    (lease.state === "requested" || lease.state === "active") &&
    lease.roomId === grant.roomId &&
    lease.grantId === grant.id &&
    lease.lessorSubject === grant.ownerSubject &&
    lease.agentTargetId === grant.agentTargetId &&
    lease.policyVersion === grant.policyVersion &&
    lease.permittedActions.every((action) =>
      grant.allowedActions.includes(action)
    ) &&
    Date.parse(lease.expiresAt) <= Date.parse(grant.expiresAt)
  );
}

export function isRoomLifecycleState(
  value: unknown
): value is RoomLifecycleState {
  return typeof value === "string" && roomLifecycleStateSet.has(value);
}

export function isRoomMemberRole(value: unknown): value is RoomMemberRole {
  return typeof value === "string" && roomMemberRoleSet.has(value);
}

export function isRoomMemberPermission(
  value: unknown
): value is RoomMemberPermission {
  return typeof value === "string" && roomMemberPermissionSet.has(value);
}

export function isAgentLeaseState(value: unknown): value is AgentLeaseState {
  return typeof value === "string" && agentLeaseStateSet.has(value);
}

export function isAgentGrantState(value: unknown): value is AgentGrantState {
  return typeof value === "string" && agentGrantStateSet.has(value);
}

export function isAgentAction(value: unknown): value is AgentAction {
  return typeof value === "string" && agentActionSet.has(value);
}

export function isRoomEventKind(value: unknown): value is RoomEventKind {
  return typeof value === "string" && roomEventKindSet.has(value);
}

export function isRoomEventGapReason(
  value: unknown
): value is RoomEventGapReason {
  return typeof value === "string" && roomEventGapReasonSet.has(value);
}

export function isRoomWorkspaceOperationKind(
  value: unknown
): value is RoomWorkspaceOperationKind {
  return typeof value === "string" && roomWorkspaceOperationKindSet.has(value);
}

export function permissionsForRoomMemberRole(
  role: RoomMemberRole
): readonly RoomMemberPermission[] {
  return rolePermissions[role];
}

export function isRoomMemberPermissionAllowed(
  role: RoomMemberRole,
  permission: RoomMemberPermission
): boolean {
  return rolePermissions[role]?.includes(permission) ?? false;
}

export function isRoomLifecycleTransitionAllowed(
  from: RoomLifecycleState,
  to: RoomLifecycleState
): boolean {
  return roomLifecycleTransitions.get(from)?.has(to) ?? false;
}

export function isAgentLeaseTransitionAllowed(
  from: AgentLeaseState,
  to: AgentLeaseState
): boolean {
  return agentLeaseTransitions.get(from)?.has(to) ?? false;
}
