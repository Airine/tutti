import assert from "node:assert/strict";
import test from "node:test";

import {
  agentActions,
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
  isAgentLeaseTransitionAllowed,
  isAgentLeaseWithinGrant,
  isRoom,
  isRoomEvent,
  isRoomEventReplayPage,
  isRoomEventReplayRequest,
  isRoomLifecycleTransitionAllowed,
  isRoomMember,
  isRoomWorkspaceConflict,
  isRoomWorkspaceMutation,
  isRoomWorkspaceRevision,
  permissionsForRoomMemberRole,
  roomEventKinds,
  roomLifecycleStates,
  roomMemberPermissions,
  roomWorkspaceOperationKinds
} from "./index.ts";

const timestamps = {
  created: "2026-07-16T00:00:00.000Z",
  updated: "2026-07-16T00:01:00.000Z",
  expires: "2026-07-16T01:00:00.000Z"
} as const;

function createRoom() {
  return {
    assignmentId: "assignment-1",
    createdAt: timestamps.created,
    eventSeq: 4,
    id: "room-1",
    policyVersion: 2,
    previewNamespace: "room-preview-1",
    state: "active",
    updatedAt: timestamps.updated,
    version: 3,
    workspaceGeneration: 1
  };
}

function createMember() {
  return {
    id: "member-1",
    joinedAt: timestamps.created,
    oidcSubject: "user-1",
    permissions: permissionsForRoomMemberRole("editor"),
    policyVersion: 2,
    role: "editor",
    roomId: "room-1",
    updatedAt: timestamps.updated,
    version: 1
  };
}

function createGrant() {
  return {
    agentTargetId: "agent-target-1",
    allowedActions: ["observe", "prompt", "approve"],
    createdAt: timestamps.created,
    expiresAt: timestamps.expires,
    id: "grant-1",
    ownerSubject: "user-1",
    policyVersion: 2,
    roomId: "room-1",
    state: "active",
    updatedAt: timestamps.updated,
    version: 1
  };
}

function createLease() {
  return {
    agentTargetId: "agent-target-1",
    createdAt: timestamps.created,
    expiresAt: timestamps.expires,
    grantId: "grant-1",
    id: "lease-1",
    lesseeSubject: "user-2",
    lessorSubject: "user-1",
    maxCostUsd: 5,
    maxTurns: 20,
    permittedActions: ["observe", "prompt"],
    policyVersion: 2,
    roomId: "room-1",
    state: "active",
    updatedAt: timestamps.updated,
    version: 1
  };
}

function createEvent() {
  return {
    actorSubject: "user-1",
    correlationId: "corr-1",
    kind: "agent.lease.updated",
    occurredAt: timestamps.updated,
    payload: { leaseId: "lease-1", state: "active", version: 1 },
    policyVersion: 2,
    roomId: "room-1",
    seq: 5
  };
}

test("defines V2 Room states, permissions, actions, and event kinds", () => {
  assert.deepEqual(roomLifecycleStates, [
    "creating",
    "active",
    "paused",
    "closing",
    "closed"
  ]);
  assert.deepEqual(roomMemberPermissions, [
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
  ]);
  assert.deepEqual(agentActions, ["observe", "prompt", "approve", "cancel"]);
  assert.equal(roomEventKinds.includes("room.revoked"), true);
});

test("allows only fail-closed Room and Agent Lease transitions", () => {
  const roomAllowed = new Set([
    "creating:active",
    "creating:closing",
    "active:paused",
    "active:closing",
    "paused:active",
    "paused:closing",
    "closing:closed"
  ]);
  for (const from of roomLifecycleStates) {
    for (const to of roomLifecycleStates) {
      assert.equal(
        isRoomLifecycleTransitionAllowed(from, to),
        roomAllowed.has(`${from}:${to}`),
        `${from}:${to}`
      );
    }
  }
  assert.equal(isAgentLeaseTransitionAllowed("requested", "active"), true);
  assert.equal(isAgentLeaseTransitionAllowed("active", "revoking"), true);
  assert.equal(isAgentLeaseTransitionAllowed("revoking", "active"), false);
  assert.equal(isAgentLeaseTransitionAllowed("revoked", "active"), false);
});

test("decodes Room, member, grant, lease, and replayable event projections", () => {
  const room = decodeRoom(createRoom());
  const member = decodeRoomMember(createMember());
  const grant = decodeAgentGrant(createGrant());
  const lease = decodeAgentLease(createLease());
  const event = decodeRoomEvent(createEvent());

  assert.equal(room.state, "active");
  assert.equal(member.permissions.includes("workspace:write"), true);
  assert.deepEqual(grant.allowedActions, ["observe", "prompt", "approve"]);
  assert.equal(lease.grantId, grant.id);
  assert.equal(isAgentLeaseWithinGrant(lease, grant), true);
  assert.equal(event.seq, 5);
  assert.equal(isRoom(room), true);
  assert.equal(isRoomMember(member), true);
  assert.equal(isAgentGrant(grant), true);
  assert.equal(isAgentLease(lease), true);
  assert.equal(isRoomEvent(event), true);

  const source = createEvent() as { payload: Record<string, unknown> };
  source.payload.leaseId = "mutated";
  assert.equal(event.payload.leaseId, "lease-1");
});

test("does not let a lease widen or outlive its grant", () => {
  const grant = decodeAgentGrant(createGrant());
  const lease = decodeAgentLease(createLease());
  assert.equal(
    isAgentLeaseWithinGrant(
      { ...lease, permittedActions: [...agentActions] },
      grant
    ),
    false
  );
  assert.equal(
    isAgentLeaseWithinGrant(
      { ...lease, expiresAt: "2026-07-16T02:00:00.000Z" },
      grant
    ),
    false
  );
  assert.equal(
    isAgentLeaseWithinGrant({ ...lease, roomId: "room-2" }, grant),
    false
  );
  assert.equal(
    isAgentLeaseWithinGrant(lease, { ...grant, state: "revoked" }),
    false
  );
  assert.equal(
    isAgentLeaseWithinGrant({ ...lease, lessorSubject: "user-3" }, grant),
    false
  );
  assert.equal(
    isAgentLeaseWithinGrant({ ...lease, policyVersion: 3 }, grant),
    false
  );
});

test("makes replay cursors and sequence gaps explicit", () => {
  const request = decodeRoomEventReplayRequest({
    afterSeq: 4,
    limit: 64,
    policyVersion: 2,
    roomId: "room-1"
  });
  const gap = decodeRoomEventGap({
    fromSeq: 6,
    reason: "retention",
    roomId: "room-1",
    toSeq: 7
  });
  const page = decodeRoomEventReplayPage({
    afterSeq: 4,
    events: [createEvent()],
    gaps: [gap],
    hasMore: true,
    nextSeq: 7,
    policyVersion: 2,
    roomId: "room-1"
  });
  assert.equal(request.afterSeq, 4);
  assert.equal(page.nextSeq, 7);
  assert.equal(page.gaps[0]?.reason, "retention");
  assert.equal(isRoomEventReplayRequest(request), true);
  assert.equal(isRoomEventReplayPage(page), true);

  assert.throws(
    () =>
      decodeRoomEventReplayPage({
        ...page,
        events: [createEvent(), createEvent()]
      }),
    /strictly ordered/u
  );
  assert.throws(
    () => decodeRoomEventGap({ ...gap, toSeq: 5 }),
    /must not precede/u
  );
  assert.throws(
    () =>
      decodeRoomEventReplayPage({ ...page, gaps: [{ ...gap, fromSeq: 5 }] }),
    /overlaps/u
  );
  assert.throws(
    () => decodeRoomEventReplayRequest({ ...request, limit: 257 }),
    /must not exceed/u
  );
  assert.throws(
    () =>
      decodeRoomEventReplayPage({
        ...page,
        events: [{ ...createEvent(), seq: 6 }],
        gaps: [],
        nextSeq: 6
      }),
    /explicitly cover/u
  );
  assert.throws(
    () => decodeRoomEventReplayPage({ ...page, gaps: [], nextSeq: 7 }),
    /last explicitly covered/u
  );
  assert.throws(
    () =>
      decodeRoomEventReplayPage({
        ...page,
        events: [{ ...createEvent(), policyVersion: 3 }]
      }),
    /newer policy/u
  );
});

test("decodes V2 workspace revisions, mutations, and conflicts", () => {
  assert.deepEqual(roomWorkspaceOperationKinds, ["write", "delete", "rename"]);

  const revision = decodeRoomWorkspaceRevision({
    actorSubject: "user-1",
    changedPaths: ["/workspace/index.html", "/workspace/src/app.ts"],
    occurredAt: timestamps.updated,
    revision: 5,
    roomId: "room-1"
  });
  const write = decodeRoomWorkspaceMutation({
    baseRevision: 4,
    contentSha256: `sha256:${"a".repeat(64)}`,
    idempotencyKey: "mutation-1",
    operation: "write",
    path: "/workspace/src/app.ts",
    policyVersion: 2,
    roomId: "room-1"
  });
  const rename = decodeRoomWorkspaceMutation({
    baseRevision: 5,
    idempotencyKey: "mutation-2",
    operation: "rename",
    path: "/workspace/src/app.ts",
    policyVersion: 2,
    roomId: "room-1",
    targetPath: "/workspace/src/main.ts"
  });
  const deletion = decodeRoomWorkspaceMutation({
    baseRevision: 6,
    idempotencyKey: "mutation-3",
    operation: "delete",
    path: "/workspace/src/main.ts",
    policyVersion: 2,
    roomId: "room-1"
  });
  const conflict = decodeRoomWorkspaceConflict({
    actualRevision: 5,
    detectedAt: timestamps.updated,
    expectedRevision: 4,
    path: "/workspace/src/app.ts",
    roomId: "room-1"
  });

  assert.equal(revision.changedPaths.length, 2);
  assert.equal(write.contentSha256, `sha256:${"a".repeat(64)}`);
  assert.equal(rename.targetPath, "/workspace/src/main.ts");
  assert.equal(deletion.operation, "delete");
  assert.equal(conflict.actualRevision, 5);
  assert.equal(isRoomWorkspaceRevision(revision), true);
  assert.equal(isRoomWorkspaceMutation(write), true);
  assert.equal(isRoomWorkspaceConflict(conflict), true);
});

test("keeps workspace mutations bounded to logical paths and CAS semantics", () => {
  const validWrite = {
    baseRevision: 4,
    contentSha256: `sha256:${"a".repeat(64)}`,
    idempotencyKey: "mutation-1",
    operation: "write",
    path: "/workspace/src/app.ts",
    policyVersion: 2,
    roomId: "room-1"
  };
  const invalidMutations = [
    { ...validWrite, path: "workspace/src/app.ts" },
    { ...validWrite, path: "/etc/passwd" },
    { ...validWrite, path: "/workspace" },
    { ...validWrite, path: "/workspace/../secrets.txt" },
    { ...validWrite, path: "/workspace/src/" },
    { ...validWrite, contentSha256: undefined },
    { ...validWrite, operation: "rename", targetPath: undefined },
    {
      ...validWrite,
      operation: "rename",
      targetPath: "/workspace/src/main.ts"
    },
    {
      baseRevision: 4,
      idempotencyKey: "mutation-rename-same",
      operation: "rename",
      path: "/workspace/src/app.ts",
      policyVersion: 2,
      roomId: "room-1",
      targetPath: "/workspace/src/app.ts"
    },
    { ...validWrite, operation: "delete" },
    { ...validWrite, operation: "delete", targetPath: "/workspace/other.ts" },
    { ...validWrite, operation: "unknown" },
    { ...validWrite, extra: true }
  ];
  for (const input of invalidMutations) {
    assert.throws(
      () => decodeRoomWorkspaceMutation(input),
      /logical path|string|required|not allowed|allowed only|known|unsupported|differ/u
    );
  }

  for (const actualRevision of [3, 4]) {
    assert.throws(
      () =>
        decodeRoomWorkspaceConflict({
          actualRevision,
          detectedAt: timestamps.updated,
          expectedRevision: 4,
          path: "/workspace/src/app.ts",
          roomId: "room-1"
        }),
      /must follow/u
    );
  }

  for (const changedPaths of [
    [],
    ["/workspace/src/app.ts", "/workspace/src/app.ts"]
  ]) {
    assert.throws(
      () =>
        decodeRoomWorkspaceRevision({
          actorSubject: "user-1",
          changedPaths,
          occurredAt: timestamps.updated,
          revision: 5,
          roomId: "room-1"
        }),
      /at least one|duplicate/u
    );
  }
});

test("rejects privilege escalation, unknown fields, and unsafe Room payloads", () => {
  const invalidMembers = [
    { ...createMember(), permissions: ["agent:prompt"] },
    { ...createMember(), permissions: ["workspace:read", "workspace:read"] },
    { ...createMember(), extra: true }
  ];
  for (const input of invalidMembers) {
    assert.throws(
      () => decodeRoomMember(input),
      /Room|permission|unsupported|duplicated/u
    );
  }

  const invalidEvents = [
    { ...createEvent(), kind: "unknown.event" },
    { ...createEvent(), seq: 0 },
    { ...createEvent(), payload: { accessToken: "secret" } },
    { ...createEvent(), payload: { nested: { value: true } } },
    { ...createEvent(), payload: { value: Number.MAX_SAFE_INTEGER + 1 } },
    { ...createEvent(), extra: true }
  ];
  for (const input of invalidEvents) {
    assert.throws(
      () => decodeRoomEvent(input),
      /Room|known|positive|forbidden|scalar|unsupported/u
    );
  }

  const invalidLeases = [
    { ...createLease(), maxTurns: 0 },
    { ...createLease(), expiresAt: "2026-07-15T00:00:00.000Z" },
    { ...createLease(), state: "closed" },
    { ...createLease(), permittedActions: ["prompt", "prompt"] }
  ];
  for (const input of invalidLeases) {
    assert.throws(
      () => decodeAgentLease(input),
      /lease|positive|precede|known|duplicated/u
    );
  }
});

test("rejects prototype pollution and sparse permission arrays", () => {
  const member = createMember() as unknown as { permissions: string[] };
  const sparse = [] as unknown as string[];
  sparse.length = 1;
  member.permissions = sparse;
  assert.throws(() => decodeRoomMember(member), /sparse|plain array/u);

  const polluted = Object.create({ inherited: true }) as Record<
    string,
    unknown
  >;
  Object.assign(polluted, createRoom());
  assert.throws(() => decodeRoom(polluted), /plain object/u);
});
