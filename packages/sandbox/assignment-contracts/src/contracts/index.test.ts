import assert from "node:assert/strict";
import test from "node:test";

import {
  assignmentCapabilities,
  assignmentClientCapabilities,
  assignmentLifecycleActions,
  assignmentLifecycleReceiptOutcomes,
  assignmentLifecycleStates,
  assignmentRuntimeSessionStates,
  getAssignmentLifecycleActionTarget,
  isAssignmentCapability,
  isAssignmentLifecycleAction,
  isAssignmentLifecycleActionAllowed,
  isAssignmentLifecycleReceiptOutcome,
  isAssignmentLifecycleState,
  isAssignmentLifecycleTransitionAllowed,
  isAssignmentRuntimeSessionState,
  isTerminalAssignmentLifecycleState,
  type AssignmentGitLabPolicy,
  type AssignmentLifecycleReceipt,
  type AssignmentLifecycleRequest,
  type AssignmentResourceQuota,
  type AuditCorrelationInput
} from "./index.ts";

test("defines the enterprise assignment lifecycle states in order", () => {
  assert.deepEqual(assignmentLifecycleStates, [
    "draft",
    "provisioning",
    "ready",
    "running",
    "paused",
    "closed",
    "retained",
    "deleted"
  ]);
});

test("defines runtime session states explicitly", () => {
  assert.deepEqual(assignmentRuntimeSessionStates, [
    "starting",
    "ready",
    "running",
    "pausing",
    "paused",
    "closing",
    "closed",
    "failed"
  ]);
});

test("allows exactly the documented assignment lifecycle transitions", () => {
  const allowed = new Set([
    "draft:provisioning",
    "provisioning:ready",
    "ready:running",
    "ready:paused",
    "ready:closed",
    "running:paused",
    "running:closed",
    "paused:running",
    "paused:closed",
    "closed:retained",
    "closed:deleted",
    "retained:deleted"
  ]);

  for (const from of assignmentLifecycleStates) {
    for (const to of assignmentLifecycleStates) {
      assert.equal(
        isAssignmentLifecycleTransitionAllowed(from, to),
        allowed.has(`${from}:${to}`),
        `${from}:${to}`
      );
    }
  }
});

test("maps lifecycle actions to state-machine targets", () => {
  assert.equal(getAssignmentLifecycleActionTarget("provision"), "provisioning");
  assert.equal(getAssignmentLifecycleActionTarget("mark-ready"), "ready");
  assert.equal(getAssignmentLifecycleActionTarget("start"), "running");
  assert.equal(getAssignmentLifecycleActionTarget("pause"), "paused");
  assert.equal(getAssignmentLifecycleActionTarget("resume"), "running");
  assert.equal(getAssignmentLifecycleActionTarget("close"), "closed");
  assert.equal(getAssignmentLifecycleActionTarget("retain"), "retained");
  assert.equal(getAssignmentLifecycleActionTarget("delete"), "deleted");
});

test("keeps lifecycle actions bound to their exact source states", () => {
  const allowed = new Set([
    "draft:provision",
    "provisioning:mark-ready",
    "ready:start",
    "ready:pause",
    "ready:close",
    "running:pause",
    "running:close",
    "paused:resume",
    "paused:close",
    "closed:retain",
    "closed:delete",
    "retained:delete"
  ]);

  for (const state of assignmentLifecycleStates) {
    for (const action of assignmentLifecycleActions) {
      assert.equal(
        isAssignmentLifecycleActionAllowed(state, action),
        allowed.has(`${state}:${action}`),
        `${state}:${action}`
      );
    }
  }
});

test("keeps action permissions and transition targets consistent", () => {
  for (const from of assignmentLifecycleStates) {
    for (const action of assignmentLifecycleActions) {
      if (!isAssignmentLifecycleActionAllowed(from, action)) {
        continue;
      }
      assert.equal(
        isAssignmentLifecycleTransitionAllowed(
          from,
          getAssignmentLifecycleActionTarget(action)
        ),
        true,
        `${from}:${action}`
      );
    }
  }
});

test("defines durable idempotency receipt outcomes", () => {
  assert.deepEqual(assignmentLifecycleReceiptOutcomes, ["applied", "replayed"]);
});

test("separates caller trace hints from authoritative audit records", () => {
  const request = {
    action: "pause",
    assignmentId: "assignment-1",
    correlation: {
      correlationId: "correlation-1",
      callerRequestId: "caller-request-1"
    },
    expectedState: "running",
    expectedVersion: 7,
    idempotencyKey: "idempotency-1"
  } satisfies AssignmentLifecycleRequest;
  const receipt = {
    action: request.action,
    assignmentId: request.assignmentId,
    auditRecordId: "audit-record-1",
    completedAt: "2026-07-11T00:00:00.000Z",
    fromState: "running",
    idempotencyKey: request.idempotencyKey,
    outcome: "applied",
    previousVersion: request.expectedVersion,
    requestFingerprint: `sha256:${"b".repeat(64)}`,
    resultingVersion: 8,
    toState: "paused"
  } satisfies AssignmentLifecycleReceipt;

  assert.equal(request.expectedVersion, receipt.previousVersion);
  assert.equal(receipt.resultingVersion, 8);
  assert.notEqual(receipt.auditRecordId, request.correlation.correlationId);
  assert.equal("oidcSubject" in request.correlation, false);
  assert.equal("edgeRequestId" in request.correlation, false);
  assert.equal("newApiRequestId" in request.correlation, false);
  assert.equal("occurredAt" in request.correlation, false);
});

test("guards every public enum from unknown input", () => {
  assert.equal(isAssignmentLifecycleState("running"), true);
  assert.equal(isAssignmentLifecycleState("unknown"), false);
  assert.equal(isAssignmentLifecycleState(1), false);
  assert.equal(isAssignmentRuntimeSessionState("starting"), true);
  assert.equal(isAssignmentRuntimeSessionState("provisioning"), false);
  assert.equal(isAssignmentLifecycleAction("resume"), true);
  assert.equal(isAssignmentLifecycleAction(null), false);
  assert.equal(isAssignmentCapability("terminal"), true);
  assert.equal(isAssignmentCapability("docker-socket"), false);
  assert.equal(isAssignmentLifecycleReceiptOutcome("replayed"), true);
  assert.equal(isAssignmentLifecycleReceiptOutcome("conflict"), false);
});

test("identifies only deleted as the final lifecycle state", () => {
  assert.equal(isTerminalAssignmentLifecycleState("deleted"), true);
  assert.equal(isTerminalAssignmentLifecycleState("closed"), false);
  assert.equal(isTerminalAssignmentLifecycleState("retained"), false);
});

test("derives assignment capabilities from the client-visible projection", () => {
  assert.deepEqual(assignmentCapabilities, [
    ...assignmentClientCapabilities,
    "docker"
  ]);
  assert.equal(assignmentCapabilities.at(-1), "docker");
});

const callerCorrelation = {
  correlationId: "correlation-1",
  callerRequestId: "caller-request-1",
  // @ts-expect-error New API request IDs are authoritative proxy output.
  newApiRequestId: "forged-upstream-request"
} satisfies AuditCorrelationInput;

const fixedGitLabPolicy = {
  projectId: "project-1",
  sandboxBranch: "sandbox/user/assignment-1",
  targetBranch: "main",
  // @ts-expect-error Merge-request state is not fixed assignment policy.
  mergeRequestId: "mr-1"
} satisfies AssignmentGitLabPolicy;

// @ts-expect-error Materialized resource policy requires a PID limit.
const incompleteResourceQuota: AssignmentResourceQuota = {
  cpuCores: 2,
  diskMiB: 20_480,
  memoryMiB: 4096
};

void [callerCorrelation, fixedGitLabPolicy, incompleteResourceQuota];
