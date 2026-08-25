import {
  canDecodeContract,
  failContract,
  readContractNonNegativeInteger,
  readContractRecord,
  readContractString,
  readContractTimestamp
} from "./decoder.ts";
import {
  isAgentAction,
  isAgentGrantState,
  isAgentLeaseState,
  isRoomEventKind,
  isRoomEventGapReason,
  isRoomLifecycleState,
  isRoomMemberPermission,
  isRoomMemberRole,
  isRoomWorkspaceOperationKind,
  isRoomMemberPermissionAllowed,
  type AgentAction,
  type AgentGrant,
  type AgentLease,
  type Room,
  type RoomEvent,
  type RoomEventGap,
  type RoomEventReplayPage,
  type RoomEventReplayRequest,
  type RoomWorkspaceConflict,
  type RoomWorkspaceMutation,
  type RoomWorkspaceRevision,
  type RoomEventPayload,
  type RoomMember,
  type RoomMemberPermission
} from "./room.ts";

const maxArrayElements = 256;
const maxPayloadFields = 64;
const secretFieldPattern =
  /(?:token|password|secret|credential|apikey|privatekey|authorization|cookie)/iu;

export function decodeRoom(value: unknown): Room {
  const record = readContractRecord(value, "room", [
    "id",
    "assignmentId",
    "state",
    "policyVersion",
    "eventSeq",
    "workspaceGeneration",
    "previewNamespace",
    "version",
    "createdAt",
    "updatedAt"
  ]);
  const state = readRoomState(record.state, "room.state");
  const createdAt = readContractTimestamp(record.createdAt, "room.createdAt");
  const updatedAt = readContractTimestamp(record.updatedAt, "room.updatedAt");
  assertNotBefore(updatedAt, createdAt, "room.updatedAt");
  return {
    id: readContractString(record.id, "room.id"),
    assignmentId: readContractString(record.assignmentId, "room.assignmentId"),
    state,
    policyVersion: readPositiveInteger(
      record.policyVersion,
      "room.policyVersion"
    ),
    eventSeq: readContractNonNegativeInteger(record.eventSeq, "room.eventSeq"),
    workspaceGeneration: readPositiveInteger(
      record.workspaceGeneration,
      "room.workspaceGeneration"
    ),
    previewNamespace: readContractString(
      record.previewNamespace,
      "room.previewNamespace"
    ),
    version: readContractNonNegativeInteger(record.version, "room.version"),
    createdAt,
    updatedAt
  };
}

export function isRoom(value: unknown): value is Room {
  return canDecodeContract(() => decodeRoom(value));
}

export function decodeRoomMember(value: unknown): RoomMember {
  const record = readContractRecord(value, "room member", [
    "id",
    "roomId",
    "oidcSubject",
    "role",
    "permissions",
    "policyVersion",
    "version",
    "joinedAt",
    "updatedAt"
  ]);
  const role = readRoomMemberRole(record.role, "roomMember.role");
  const permissions = readPermissions(
    record.permissions,
    "roomMember.permissions"
  );
  for (const permission of permissions) {
    if (!isRoomMemberPermissionAllowed(role, permission)) {
      failContract(
        "roomMember.permissions",
        `permission ${permission} is not allowed for role ${role}`
      );
    }
  }
  const joinedAt = readContractTimestamp(
    record.joinedAt,
    "roomMember.joinedAt"
  );
  const updatedAt = readContractTimestamp(
    record.updatedAt,
    "roomMember.updatedAt"
  );
  assertNotBefore(updatedAt, joinedAt, "roomMember.updatedAt");
  return {
    id: readContractString(record.id, "roomMember.id"),
    roomId: readContractString(record.roomId, "roomMember.roomId"),
    oidcSubject: readContractString(
      record.oidcSubject,
      "roomMember.oidcSubject"
    ),
    role,
    permissions,
    policyVersion: readPositiveInteger(
      record.policyVersion,
      "roomMember.policyVersion"
    ),
    version: readContractNonNegativeInteger(
      record.version,
      "roomMember.version"
    ),
    joinedAt,
    updatedAt
  };
}

export function isRoomMember(value: unknown): value is RoomMember {
  return canDecodeContract(() => decodeRoomMember(value));
}

export function decodeAgentGrant(value: unknown): AgentGrant {
  const record = readContractRecord(value, "agent grant", [
    "id",
    "roomId",
    "ownerSubject",
    "agentTargetId",
    "allowedActions",
    "state",
    "expiresAt",
    "policyVersion",
    "version",
    "createdAt",
    "updatedAt"
  ]);
  const state = readGrantState(record.state, "agentGrant.state");
  const allowedActions = readActions(
    record.allowedActions,
    "agentGrant.allowedActions"
  );
  const expiresAt = readContractTimestamp(
    record.expiresAt,
    "agentGrant.expiresAt"
  );
  const createdAt = readContractTimestamp(
    record.createdAt,
    "agentGrant.createdAt"
  );
  const updatedAt = readContractTimestamp(
    record.updatedAt,
    "agentGrant.updatedAt"
  );
  assertNotBefore(expiresAt, createdAt, "agentGrant.expiresAt");
  assertNotBefore(updatedAt, createdAt, "agentGrant.updatedAt");
  return {
    id: readContractString(record.id, "agentGrant.id"),
    roomId: readContractString(record.roomId, "agentGrant.roomId"),
    ownerSubject: readContractString(
      record.ownerSubject,
      "agentGrant.ownerSubject"
    ),
    agentTargetId: readContractString(
      record.agentTargetId,
      "agentGrant.agentTargetId"
    ),
    allowedActions,
    state,
    expiresAt,
    policyVersion: readPositiveInteger(
      record.policyVersion,
      "agentGrant.policyVersion"
    ),
    version: readContractNonNegativeInteger(
      record.version,
      "agentGrant.version"
    ),
    createdAt,
    updatedAt
  };
}

export function isAgentGrant(value: unknown): value is AgentGrant {
  return canDecodeContract(() => decodeAgentGrant(value));
}

export function decodeAgentLease(value: unknown): AgentLease {
  const record = readContractRecord(value, "agent lease", [
    "id",
    "grantId",
    "roomId",
    "lessorSubject",
    "lesseeSubject",
    "agentTargetId",
    "state",
    "permittedActions",
    "expiresAt",
    "maxTurns",
    "maxCostUsd",
    "policyVersion",
    "version",
    "createdAt",
    "updatedAt"
  ]);
  const state = readLeaseState(record.state, "agentLease.state");
  const permittedActions = readActions(
    record.permittedActions,
    "agentLease.permittedActions"
  );
  const expiresAt = readContractTimestamp(
    record.expiresAt,
    "agentLease.expiresAt"
  );
  const createdAt = readContractTimestamp(
    record.createdAt,
    "agentLease.createdAt"
  );
  const updatedAt = readContractTimestamp(
    record.updatedAt,
    "agentLease.updatedAt"
  );
  assertNotBefore(expiresAt, createdAt, "agentLease.expiresAt");
  assertNotBefore(updatedAt, createdAt, "agentLease.updatedAt");
  return {
    id: readContractString(record.id, "agentLease.id"),
    grantId: readContractString(record.grantId, "agentLease.grantId"),
    roomId: readContractString(record.roomId, "agentLease.roomId"),
    lessorSubject: readContractString(
      record.lessorSubject,
      "agentLease.lessorSubject"
    ),
    lesseeSubject: readContractString(
      record.lesseeSubject,
      "agentLease.lesseeSubject"
    ),
    agentTargetId: readContractString(
      record.agentTargetId,
      "agentLease.agentTargetId"
    ),
    state,
    permittedActions,
    expiresAt,
    maxTurns: readPositiveInteger(record.maxTurns, "agentLease.maxTurns"),
    maxCostUsd: readPositiveNumber(record.maxCostUsd, "agentLease.maxCostUsd"),
    policyVersion: readPositiveInteger(
      record.policyVersion,
      "agentLease.policyVersion"
    ),
    version: readContractNonNegativeInteger(
      record.version,
      "agentLease.version"
    ),
    createdAt,
    updatedAt
  };
}

export function isAgentLease(value: unknown): value is AgentLease {
  return canDecodeContract(() => decodeAgentLease(value));
}

export function decodeRoomEvent(value: unknown): RoomEvent {
  const record = readContractRecord(value, "room event", [
    "roomId",
    "seq",
    "policyVersion",
    "actorSubject",
    "correlationId",
    "kind",
    "payload",
    "occurredAt"
  ]);
  const seq = readPositiveInteger(record.seq, "roomEvent.seq");
  const kind = readEventKind(record.kind, "roomEvent.kind");
  return {
    roomId: readContractString(record.roomId, "roomEvent.roomId"),
    seq,
    policyVersion: readPositiveInteger(
      record.policyVersion,
      "roomEvent.policyVersion"
    ),
    actorSubject: readContractString(
      record.actorSubject,
      "roomEvent.actorSubject"
    ),
    correlationId: readContractString(
      record.correlationId,
      "roomEvent.correlationId"
    ),
    kind,
    payload: readPayload(record.payload),
    occurredAt: readContractTimestamp(record.occurredAt, "roomEvent.occurredAt")
  };
}

export function isRoomEvent(value: unknown): value is RoomEvent {
  return canDecodeContract(() => decodeRoomEvent(value));
}

export function decodeRoomEventReplayRequest(
  value: unknown
): RoomEventReplayRequest {
  const record = readContractRecord(value, "Room event replay request", [
    "roomId",
    "afterSeq",
    "limit",
    "policyVersion"
  ]);
  const limit = readPositiveInteger(
    record.limit,
    "roomEventReplayRequest.limit"
  );
  if (limit > maxArrayElements) {
    failContract(
      "roomEventReplayRequest.limit",
      `must not exceed ${maxArrayElements}`
    );
  }
  return {
    roomId: readContractString(record.roomId, "roomEventReplayRequest.roomId"),
    afterSeq: readContractNonNegativeInteger(
      record.afterSeq,
      "roomEventReplayRequest.afterSeq"
    ),
    limit,
    policyVersion: readPositiveInteger(
      record.policyVersion,
      "roomEventReplayRequest.policyVersion"
    )
  };
}

export function isRoomEventReplayRequest(
  value: unknown
): value is RoomEventReplayRequest {
  return canDecodeContract(() => decodeRoomEventReplayRequest(value));
}

export function decodeRoomEventGap(value: unknown): RoomEventGap {
  const record = readContractRecord(value, "Room event gap", [
    "roomId",
    "fromSeq",
    "toSeq",
    "reason"
  ]);
  const fromSeq = readPositiveInteger(record.fromSeq, "roomEventGap.fromSeq");
  const toSeq = readPositiveInteger(record.toSeq, "roomEventGap.toSeq");
  if (toSeq < fromSeq) {
    failContract("roomEventGap.toSeq", "must not precede fromSeq");
  }
  if (!isRoomEventGapReason(record.reason)) {
    failContract("roomEventGap.reason", "must be a known gap reason");
  }
  return {
    roomId: readContractString(record.roomId, "roomEventGap.roomId"),
    fromSeq,
    toSeq,
    reason: record.reason
  };
}

export function isRoomEventGap(value: unknown): value is RoomEventGap {
  return canDecodeContract(() => decodeRoomEventGap(value));
}

export function decodeRoomEventReplayPage(value: unknown): RoomEventReplayPage {
  const record = readContractRecord(value, "Room event replay page", [
    "roomId",
    "afterSeq",
    "events",
    "gaps",
    "nextSeq",
    "hasMore",
    "policyVersion"
  ]);
  if (typeof record.hasMore !== "boolean") {
    failContract("roomEventReplayPage.hasMore", "must be a boolean");
  }
  const roomId = readContractString(
    record.roomId,
    "roomEventReplayPage.roomId"
  );
  const events = readDecodedArray(
    record.events,
    "roomEventReplayPage.events",
    decodeRoomEvent
  );
  const gaps = readDecodedArray(
    record.gaps,
    "roomEventReplayPage.gaps",
    decodeRoomEventGap
  );
  const afterSeq = readContractNonNegativeInteger(
    record.afterSeq,
    "roomEventReplayPage.afterSeq"
  );
  const nextSeq = readContractNonNegativeInteger(
    record.nextSeq,
    "roomEventReplayPage.nextSeq"
  );
  const policyVersion = readPositiveInteger(
    record.policyVersion,
    "roomEventReplayPage.policyVersion"
  );
  if (nextSeq < afterSeq) {
    failContract("roomEventReplayPage.nextSeq", "must not move backwards");
  }
  let previousSeq = 0;
  for (const event of events) {
    if (event.roomId !== roomId) {
      failContract("roomEventReplayPage.events", "contains a foreign Room");
    }
    if (event.seq <= previousSeq) {
      failContract("roomEventReplayPage.events", "must be strictly ordered");
    }
    if (event.policyVersion > policyVersion) {
      failContract(
        "roomEventReplayPage.events",
        "contains an event from a newer policy version"
      );
    }
    previousSeq = event.seq;
  }
  let previousGapTo = 0;
  for (const gap of gaps) {
    if (gap.roomId !== roomId) {
      failContract("roomEventReplayPage.gaps", "contains a foreign Room");
    }
    if (gap.fromSeq <= previousGapTo) {
      failContract("roomEventReplayPage.gaps", "must be strictly ordered");
    }
    if (
      events.some((event) => event.seq >= gap.fromSeq && event.seq <= gap.toSeq)
    ) {
      failContract("roomEventReplayPage.gaps", "overlaps a replayed event");
    }
    previousGapTo = gap.toSeq;
  }
  const replayRanges = [
    ...events.map((event) => ({ from: event.seq, to: event.seq })),
    ...gaps.map((gap) => ({ from: gap.fromSeq, to: gap.toSeq }))
  ].sort((left, right) => left.from - right.from);
  let coveredThrough = afterSeq;
  for (const range of replayRanges) {
    if (range.from !== coveredThrough + 1) {
      failContract(
        "roomEventReplayPage",
        "must explicitly cover every sequence after afterSeq"
      );
    }
    coveredThrough = range.to;
  }
  if (coveredThrough !== nextSeq) {
    failContract(
      "roomEventReplayPage.nextSeq",
      "must equal the last explicitly covered sequence"
    );
  }
  return {
    roomId,
    afterSeq,
    events,
    gaps,
    nextSeq,
    hasMore: record.hasMore,
    policyVersion
  };
}

export function isRoomEventReplayPage(
  value: unknown
): value is RoomEventReplayPage {
  return canDecodeContract(() => decodeRoomEventReplayPage(value));
}

export function decodeRoomWorkspaceRevision(
  value: unknown
): RoomWorkspaceRevision {
  const record = readContractRecord(value, "Room workspace revision", [
    "roomId",
    "revision",
    "changedPaths",
    "actorSubject",
    "occurredAt"
  ]);
  return {
    roomId: readContractString(record.roomId, "roomWorkspaceRevision.roomId"),
    revision: readPositiveInteger(
      record.revision,
      "roomWorkspaceRevision.revision"
    ),
    changedPaths: readLogicalPaths(
      record.changedPaths,
      "roomWorkspaceRevision.changedPaths"
    ),
    actorSubject: readContractString(
      record.actorSubject,
      "roomWorkspaceRevision.actorSubject"
    ),
    occurredAt: readContractTimestamp(
      record.occurredAt,
      "roomWorkspaceRevision.occurredAt"
    )
  };
}

export function isRoomWorkspaceRevision(
  value: unknown
): value is RoomWorkspaceRevision {
  return canDecodeContract(() => decodeRoomWorkspaceRevision(value));
}

export function decodeRoomWorkspaceMutation(
  value: unknown
): RoomWorkspaceMutation {
  const record = readContractRecord(
    value,
    "Room workspace mutation",
    [
      "roomId",
      "baseRevision",
      "policyVersion",
      "operation",
      "path",
      "idempotencyKey"
    ],
    ["targetPath", "contentSha256"]
  );
  if (!isRoomWorkspaceOperationKind(record.operation)) {
    failContract(
      "roomWorkspaceMutation.operation",
      "must be a known workspace operation"
    );
  }
  const path = readLogicalPath(record.path, "roomWorkspaceMutation.path");
  const targetPath = readOptionalLogicalPath(
    record,
    "targetPath",
    "roomWorkspaceMutation"
  );
  const contentSha256 = readOptionalSha256(
    record,
    "contentSha256",
    "roomWorkspaceMutation"
  );
  if (record.operation === "rename") {
    if (targetPath === undefined) {
      failContract(
        "roomWorkspaceMutation.targetPath",
        "is required for rename"
      );
    }
    if (contentSha256 !== undefined) {
      failContract(
        "roomWorkspaceMutation.contentSha256",
        "is not allowed for rename"
      );
    }
    if (targetPath === path) {
      failContract("roomWorkspaceMutation.targetPath", "must differ from path");
    }
  } else {
    if (targetPath !== undefined) {
      failContract(
        "roomWorkspaceMutation.targetPath",
        "is allowed only for rename"
      );
    }
    if (record.operation === "write" && contentSha256 === undefined) {
      failContract(
        "roomWorkspaceMutation.contentSha256",
        "is required for write"
      );
    }
    if (record.operation === "delete" && contentSha256 !== undefined) {
      failContract(
        "roomWorkspaceMutation.contentSha256",
        "is not allowed for delete"
      );
    }
  }
  return {
    roomId: readContractString(record.roomId, "roomWorkspaceMutation.roomId"),
    baseRevision: readContractNonNegativeInteger(
      record.baseRevision,
      "roomWorkspaceMutation.baseRevision"
    ),
    policyVersion: readPositiveInteger(
      record.policyVersion,
      "roomWorkspaceMutation.policyVersion"
    ),
    operation: record.operation,
    path,
    ...(targetPath === undefined ? {} : { targetPath }),
    ...(contentSha256 === undefined ? {} : { contentSha256 }),
    idempotencyKey: readContractString(
      record.idempotencyKey,
      "roomWorkspaceMutation.idempotencyKey"
    )
  };
}

export function isRoomWorkspaceMutation(
  value: unknown
): value is RoomWorkspaceMutation {
  return canDecodeContract(() => decodeRoomWorkspaceMutation(value));
}

export function decodeRoomWorkspaceConflict(
  value: unknown
): RoomWorkspaceConflict {
  const record = readContractRecord(value, "Room workspace conflict", [
    "roomId",
    "path",
    "expectedRevision",
    "actualRevision",
    "detectedAt"
  ]);
  const expectedRevision = readContractNonNegativeInteger(
    record.expectedRevision,
    "roomWorkspaceConflict.expectedRevision"
  );
  const actualRevision = readContractNonNegativeInteger(
    record.actualRevision,
    "roomWorkspaceConflict.actualRevision"
  );
  if (actualRevision <= expectedRevision) {
    failContract(
      "roomWorkspaceConflict.actualRevision",
      "must follow expectedRevision"
    );
  }
  return {
    roomId: readContractString(record.roomId, "roomWorkspaceConflict.roomId"),
    path: readLogicalPath(record.path, "roomWorkspaceConflict.path"),
    expectedRevision,
    actualRevision,
    detectedAt: readContractTimestamp(
      record.detectedAt,
      "roomWorkspaceConflict.detectedAt"
    )
  };
}

export function isRoomWorkspaceConflict(
  value: unknown
): value is RoomWorkspaceConflict {
  return canDecodeContract(() => decodeRoomWorkspaceConflict(value));
}

function readRoomState(value: unknown, path: string) {
  if (!isRoomLifecycleState(value)) {
    failContract(path, "must be a known Room lifecycle state");
  }
  return value;
}

function readRoomMemberRole(value: unknown, path: string) {
  if (!isRoomMemberRole(value)) {
    failContract(path, "must be a known Room member role");
  }
  return value;
}

function readGrantState(value: unknown, path: string) {
  if (!isAgentGrantState(value)) {
    failContract(path, "must be a known Agent grant state");
  }
  return value;
}

function readLeaseState(value: unknown, path: string) {
  if (!isAgentLeaseState(value)) {
    failContract(path, "must be a known Agent lease state");
  }
  return value;
}

function readEventKind(value: unknown, path: string) {
  if (!isRoomEventKind(value)) {
    failContract(path, "must be a known Room event kind");
  }
  return value;
}

function readPermissions(value: unknown, path: string): RoomMemberPermission[] {
  const values = readStringArray(value, path);
  const result: RoomMemberPermission[] = [];
  const seen = new Set<RoomMemberPermission>();
  for (const [index, item] of values.entries()) {
    if (!isRoomMemberPermission(item)) {
      failContract(`${path}[${index}]`, "must be a known Room permission");
    }
    if (seen.has(item))
      failContract(`${path}[${index}]`, "must not be duplicated");
    seen.add(item);
    result.push(item);
  }
  if (result.length === 0)
    failContract(path, "must contain at least one permission");
  return result;
}

function readActions(value: unknown, path: string): AgentAction[] {
  const values = readStringArray(value, path);
  const result: AgentAction[] = [];
  const seen = new Set<AgentAction>();
  for (const [index, item] of values.entries()) {
    if (!isAgentAction(item)) {
      failContract(`${path}[${index}]`, "must be a known Agent action");
    }
    if (seen.has(item))
      failContract(`${path}[${index}]`, "must not be duplicated");
    seen.add(item);
    result.push(item);
  }
  if (result.length === 0)
    failContract(path, "must contain at least one action");
  return result;
}

function readStringArray(value: unknown, path: string): string[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maxArrayElements
  ) {
    failContract(
      path,
      `must be a plain array with at most ${maxArrayElements} entries`
    );
  }
  const result: string[] = [];
  const expected = new Set(
    Array.from({ length: value.length }, (_, i) => String(i))
  );
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue;
    if (typeof key !== "string" || !expected.delete(key)) {
      failContract(path, "contains unsupported or sparse entries");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      failContract(path, "must contain plain data entries");
    }
    result[Number(key)] = readContractString(
      descriptor.value,
      `${path}[${key}]`
    );
  }
  if (expected.size > 0) failContract(path, "must not be sparse");
  return result;
}

function readLogicalPaths(value: unknown, path: string): string[] {
  const values = readStringArray(value, path);
  const result = values.map((item, index) =>
    readLogicalPath(item, `${path}[${index}]`)
  );
  if (result.length === 0) {
    failContract(path, "must contain at least one logical path");
  }
  if (new Set(result).size !== result.length) {
    failContract(path, "must not contain duplicate logical paths");
  }
  return result;
}

function readLogicalPath(value: unknown, path: string): string {
  const result = readContractString(value, path);
  const segments = result.split("/");
  if (
    result === "/" ||
    result === "/workspace" ||
    !result.startsWith("/workspace/") ||
    result.endsWith("/") ||
    result.includes("\\") ||
    segments
      .slice(1)
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    failContract(path, "must be a canonical absolute logical path");
  }
  return result;
}

function readOptionalLogicalPath(
  record: Record<string, unknown>,
  key: string,
  path: string
): string | undefined {
  return Object.hasOwn(record, key)
    ? readLogicalPath(record[key], `${path}.${key}`)
    : undefined;
}

function readOptionalSha256(
  record: Record<string, unknown>,
  key: string,
  path: string
): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = readContractString(record[key], `${path}.${key}`);
  if (!/^sha256:[a-f0-9]{64}$/u.test(value)) {
    failContract(`${path}.${key}`, "must be a lowercase sha256 digest");
  }
  return value;
}

function readDecodedArray<T>(
  value: unknown,
  path: string,
  decode: (value: unknown) => T
): T[] {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maxArrayElements
  ) {
    failContract(
      path,
      `must be a plain array with at most ${maxArrayElements} entries`
    );
  }
  const result: T[] = [];
  const expected = new Set(
    Array.from({ length: value.length }, (_, i) => String(i))
  );
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue;
    if (typeof key !== "string" || !expected.delete(key)) {
      failContract(path, "contains unsupported or sparse entries");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      failContract(path, "must contain plain data entries");
    }
    result[Number(key)] = decode(descriptor.value);
  }
  if (expected.size > 0) failContract(path, "must not be sparse");
  return result;
}

function readPayload(value: unknown): RoomEventPayload {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    failContract("roomEvent.payload", "must be a plain object");
  }
  const result: Record<string, string | number | boolean | null> = {};
  const keys = Reflect.ownKeys(value);
  if (keys.length > maxPayloadFields) {
    failContract(
      "roomEvent.payload",
      `must contain at most ${maxPayloadFields} fields`
    );
  }
  for (const key of keys) {
    if (typeof key !== "string" || secretFieldPattern.test(key)) {
      failContract("roomEvent.payload", "contains a forbidden field");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
      failContract(`roomEvent.payload.${key}`, "must be a plain data field");
    }
    const item = descriptor.value;
    if (item === null || typeof item === "boolean") {
      result[key] = item;
    } else if (typeof item === "string") {
      result[key] = readContractString(item, `roomEvent.payload.${key}`);
    } else if (typeof item === "number" && Number.isSafeInteger(item)) {
      result[key] = item;
    } else {
      failContract(
        `roomEvent.payload.${key}`,
        "must be a null, boolean, string, or safe integer scalar"
      );
    }
  }
  return result;
}

function readPositiveInteger(value: unknown, path: string): number {
  const result = readContractNonNegativeInteger(value, path);
  if (result === 0) failContract(path, "must be positive");
  return result;
}

function readPositiveNumber(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    failContract(path, "must be a finite positive number");
  }
  return value;
}

function assertNotBefore(later: string, earlier: string, path: string): void {
  if (Date.parse(later) < Date.parse(earlier)) {
    failContract(path, "must not precede the earlier timestamp");
  }
}
