import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeAssignmentLifecycleReceipt,
  decodeAssignmentLifecycleRequest,
  decodeAssignmentLifecycleResult,
  decodeAuditCorrelationInput,
  isAssignmentLifecycleReceipt,
  isAssignmentLifecycleRequest,
  isAssignmentLifecycleResult,
  isAuditCorrelationInput,
  type Assignment,
  type AssignmentLifecycleReceipt,
  type AssignmentLifecycleRequest,
  type AssignmentLifecycleResult,
  type AuditCorrelationInput
} from "./index.ts";

function createCorrelationInput(): AuditCorrelationInput {
  return {
    callerRequestId: "caller-request-1",
    correlationId: "correlation-1"
  };
}

function createLifecycleRequest(): AssignmentLifecycleRequest {
  return {
    action: "pause",
    assignmentId: "assignment-1",
    correlation: createCorrelationInput(),
    expectedState: "running",
    expectedVersion: 7,
    idempotencyKey: "idempotency-1"
  };
}

function createLifecycleReceipt(): AssignmentLifecycleReceipt {
  return {
    action: "pause",
    assignmentId: "assignment-1",
    auditRecordId: "private-format-audit-record-1",
    completedAt: "2026-07-11T00:06:00.000Z",
    fromState: "running",
    idempotencyKey: "idempotency-1",
    outcome: "applied",
    previousVersion: 7,
    requestFingerprint: `sha256:${"b".repeat(64)}`,
    resultingVersion: 8,
    toState: "paused"
  };
}

function createAssignment(): Assignment {
  return {
    createdAt: "2026-07-10T23:00:00.000Z",
    id: "assignment-1",
    lastMutationAudit: {
      assignmentId: "assignment-1",
      auditRecordId: "private-format-audit-record-1",
      correlationId: "correlation-1",
      idempotencyKey: "idempotency-1",
      occurredAt: "2026-07-11T00:06:00.000Z",
      oidcSubject: "oidc-subject-1"
    },
    policy: {
      capabilities: ["agent"],
      dataset: {
        datasetId: "dataset-1",
        mountMode: "read-only",
        outputPath: "/workspace/outputs/assignment-1",
        version: "version-1"
      },
      gitLab: {
        projectId: "project-1",
        sandboxBranch: "sandbox/user/assignment-1",
        targetBranch: "main"
      },
      idlePauseAfterSeconds: 1800,
      llmQuota: {
        maxCostUsd: 25,
        maxInputTokens: 1_000_000,
        maxOutputTokens: 250_000,
        maxRequests: 1000
      },
      modelAllowlist: ["gpt-5.5"],
      oidcSubject: "oidc-subject-1",
      resourceQuota: {
        cpuCores: 2,
        diskMiB: 20_480,
        maxProcesses: 512,
        memoryMiB: 4096
      },
      retentionDays: 30,
      warmResumeRetentionSeconds: 28_800,
      workspaceImageDigest: `sha256:${"a".repeat(64)}`
    },
    state: "paused",
    updatedAt: "2026-07-11T00:06:00.000Z",
    version: 8
  };
}

function createLifecycleResult(): AssignmentLifecycleResult {
  return {
    assignment: createAssignment(),
    receipt: createLifecycleReceipt()
  };
}

test("decodes optional-minimal caller correlation and lifecycle request", () => {
  assert.deepEqual(decodeAuditCorrelationInput({ correlationId: "trace-1" }), {
    correlationId: "trace-1"
  });
  assert.deepEqual(
    decodeAssignmentLifecycleRequest({
      action: "start",
      assignmentId: "assignment-1",
      correlation: { correlationId: "trace-1" },
      expectedVersion: 0,
      idempotencyKey: "start-1"
    }),
    {
      action: "start",
      assignmentId: "assignment-1",
      correlation: { correlationId: "trace-1" },
      expectedVersion: 0,
      idempotencyKey: "start-1"
    }
  );
});

test("decodes and defensively copies lifecycle request, receipt, and result", () => {
  const request = createLifecycleRequest();
  const decodedRequest = decodeAssignmentLifecycleRequest(request);
  assert.deepEqual(decodedRequest, request);
  assert.notStrictEqual(decodedRequest, request);
  assert.notStrictEqual(decodedRequest.correlation, request.correlation);

  const receipt = createLifecycleReceipt();
  const decodedReceipt = decodeAssignmentLifecycleReceipt(receipt);
  assert.deepEqual(decodedReceipt, receipt);
  assert.notStrictEqual(decodedReceipt, receipt);

  const result = createLifecycleResult();
  const decodedResult = decodeAssignmentLifecycleResult(result);
  assert.deepEqual(decodedResult, result);
  assert.notStrictEqual(decodedResult, result);
  assert.notStrictEqual(decodedResult.assignment, result.assignment);
  assert.notStrictEqual(
    decodedResult.assignment.policy,
    result.assignment.policy
  );
  assert.notStrictEqual(
    decodedResult.assignment.policy.modelAllowlist,
    result.assignment.policy.modelAllowlist
  );
  assert.notStrictEqual(decodedResult.receipt, result.receipt);
});

test("exposes strict lifecycle aggregate guards for unknown input", () => {
  assert.equal(isAuditCorrelationInput(createCorrelationInput()), true);
  assert.equal(isAssignmentLifecycleRequest(createLifecycleRequest()), true);
  assert.equal(isAssignmentLifecycleReceipt(createLifecycleReceipt()), true);
  assert.equal(isAssignmentLifecycleResult(createLifecycleResult()), true);
  assert.equal(isAuditCorrelationInput(null), false);
  assert.equal(isAssignmentLifecycleRequest({}), false);
  assert.equal(isAssignmentLifecycleReceipt("receipt"), false);
  assert.equal(isAssignmentLifecycleResult([]), false);
});

test("rejects unknown fields in every lifecycle aggregate", () => {
  const correlation = createCorrelationInput();
  Object.assign(correlation, { edgeRequestId: "forged-edge-request" });
  assert.throws(() => decodeAuditCorrelationInput(correlation), /unsupported/u);

  const request = createLifecycleRequest();
  Object.assign(request, { extra: true });
  assert.throws(
    () => decodeAssignmentLifecycleRequest(request),
    /unsupported/u
  );

  const receipt = createLifecycleReceipt();
  Object.assign(receipt, { extra: true });
  assert.throws(
    () => decodeAssignmentLifecycleReceipt(receipt),
    /unsupported/u
  );

  const result = createLifecycleResult();
  Object.assign(result, { extra: true });
  assert.throws(() => decodeAssignmentLifecycleResult(result), /unsupported/u);
});

test("rejects invalid lifecycle request preconditions", () => {
  const invalidCases: Array<(request: AssignmentLifecycleRequest) => void> = [
    (request) => {
      Object.assign(request, { action: "unknown" });
    },
    (request) => {
      Object.assign(request, { expectedVersion: -1 });
    },
    (request) => {
      Object.assign(request, { expectedState: "unknown" });
    },
    (request) => {
      Object.assign(request, { action: "resume", expectedState: "running" });
    }
  ];

  for (const mutate of invalidCases) {
    const request = createLifecycleRequest();
    mutate(request);
    assert.throws(() => decodeAssignmentLifecycleRequest(request));
  }
});

test("rejects inconsistent receipt action, state, fingerprint, and version", () => {
  const invalidCases: Array<(receipt: AssignmentLifecycleReceipt) => void> = [
    (receipt) => {
      Object.assign(receipt, { action: "unknown" });
    },
    (receipt) => {
      Object.assign(receipt, { outcome: "conflict" });
    },
    (receipt) => {
      Object.assign(receipt, { fromState: "unknown" });
    },
    (receipt) => {
      Object.assign(receipt, { action: "resume" });
    },
    (receipt) => {
      Object.assign(receipt, { toState: "running" });
    },
    (receipt) => {
      Object.assign(receipt, { resultingVersion: 9 });
    },
    (receipt) => {
      Object.assign(receipt, {
        requestFingerprint: `sha256:${"B".repeat(64)}`
      });
    },
    (receipt) => {
      Object.assign(receipt, { requestFingerprint: "sha256:short" });
    }
  ];

  for (const mutate of invalidCases) {
    const receipt = createLifecycleReceipt();
    mutate(receipt);
    assert.throws(() => decodeAssignmentLifecycleReceipt(receipt));
  }
});

test("rejects lifecycle result snapshots inconsistent with their receipt", () => {
  const invalidCases: Array<(result: AssignmentLifecycleResult) => void> = [
    (result) => {
      Object.assign(result.assignment, { id: "assignment-2" });
    },
    (result) => {
      Object.assign(result.assignment, { state: "running" });
    },
    (result) => {
      Object.assign(result.assignment, { version: 9 });
    },
    (result) => {
      Object.assign(result.assignment.lastMutationAudit ?? {}, {
        auditRecordId: "audit-record-from-another-mutation"
      });
    },
    (result) => {
      Object.assign(result.assignment.lastMutationAudit ?? {}, {
        idempotencyKey: "idempotency-from-another-mutation"
      });
    }
  ];

  for (const mutate of invalidCases) {
    const result = createLifecycleResult();
    mutate(result);
    assert.throws(() => decodeAssignmentLifecycleResult(result), /must match/u);
  }
});

test("rejects sparse arrays, getter elements, and whitespace-only strings", () => {
  const sparseResult = createLifecycleResult();
  const sparseModels: string[] = [];
  sparseModels.length = 1;
  Object.assign(sparseResult.assignment.policy, {
    modelAllowlist: sparseModels
  });
  assert.throws(() => decodeAssignmentLifecycleResult(sparseResult), /sparse/u);

  const getterResult = createLifecycleResult();
  const getterModels = ["placeholder"];
  Object.defineProperty(getterModels, "0", {
    enumerable: true,
    get() {
      return "gpt-5.5";
    }
  });
  Object.assign(getterResult.assignment.policy, {
    modelAllowlist: getterModels
  });
  assert.throws(
    () => decodeAssignmentLifecycleResult(getterResult),
    /plain data entries/u
  );

  const whitespaceRequest = createLifecycleRequest();
  Object.assign(whitespaceRequest, { idempotencyKey: "   " });
  assert.throws(
    () => decodeAssignmentLifecycleRequest(whitespaceRequest),
    /non-empty string/u
  );

  const whitespaceReceipt = createLifecycleReceipt();
  Object.assign(whitespaceReceipt, { auditRecordId: "\t" });
  assert.throws(
    () => decodeAssignmentLifecycleReceipt(whitespaceReceipt),
    /non-empty string/u
  );
});

const canonicalRequest =
  createLifecycleRequest() satisfies AssignmentLifecycleRequest;
const canonicalReceipt =
  createLifecycleReceipt() satisfies AssignmentLifecycleReceipt;
const canonicalResult =
  createLifecycleResult() satisfies AssignmentLifecycleResult;

void [canonicalRequest, canonicalReceipt, canonicalResult];
