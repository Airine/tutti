import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeAssignment,
  decodeAssignmentPolicy,
  decodeAuditCorrelation,
  decodeRuntimeSession,
  isAssignment,
  isAssignmentPolicy,
  isAuditCorrelation,
  isRuntimeSession,
  type Assignment,
  type AssignmentPolicy,
  type AuditCorrelation,
  type RuntimeSession
} from "./index.ts";

const workspaceImageDigest = `sha256:${"a".repeat(64)}`;

function createPolicy(): AssignmentPolicy {
  return {
    capabilities: ["agent", "files", "git", "terminal", "docker"],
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
      maxCostUsd: 25.5,
      maxInputTokens: 1_000_000,
      maxOutputTokens: 250_000,
      maxRequests: 1000
    },
    modelAllowlist: ["gpt-5.5", "claude-sonnet-4-5"],
    oidcSubject: "oidc-subject-1",
    resourceQuota: {
      cpuCores: 2.5,
      diskMiB: 20_480,
      maxProcesses: 512,
      memoryMiB: 4096
    },
    retentionDays: 30,
    warmResumeRetentionSeconds: 28_800,
    workspaceImageDigest
  };
}

function createRuntimeSession(): RuntimeSession {
  return {
    assignmentId: "assignment-1",
    generation: 2,
    id: "runtime-1",
    lastActiveAt: "2026-07-11T00:05:00.000Z",
    startedAt: "2026-07-11T00:00:00.000Z",
    state: "running"
  };
}

function createAuditCorrelation(): AuditCorrelation {
  return {
    assignmentId: "assignment-1",
    auditRecordId: "audit-record-1",
    correlationId: "caller-correlation-1",
    datasetId: "dataset-1",
    datasetVersion: "version-1",
    edgeRequestId: "edge-request-1",
    gitLabProjectId: "project-1",
    idempotencyKey: "idempotency-1",
    mergeRequestId: "mr-1",
    model: "gpt-5.5",
    newApiRequestId: "new-api-request-1",
    occurredAt: "2026-07-11T00:06:00.000Z",
    oidcSubject: "oidc-subject-1",
    runtimeSessionId: "runtime-1",
    targetBranch: "main"
  };
}

function createAssignment(): Assignment {
  return {
    createdAt: "2026-07-10T23:00:00.000Z",
    id: "assignment-1",
    lastMutationAudit: createAuditCorrelation(),
    policy: createPolicy(),
    runtimeSession: createRuntimeSession(),
    state: "running",
    updatedAt: "2026-07-11T00:06:00.000Z",
    version: 7
  };
}

test("decodes and defensively copies a complete assignment", () => {
  const source = createAssignment() as MutableAssignmentInput;
  const decoded = decodeAssignment(source);

  assert.deepEqual(decoded, source);
  assert.notStrictEqual(decoded, source);
  assert.notStrictEqual(decoded.policy, source.policy);
  assert.notStrictEqual(decoded.policy.gitLab, source.policy.gitLab);
  assert.notStrictEqual(decoded.policy.dataset, source.policy.dataset);
  assert.notStrictEqual(
    decoded.policy.resourceQuota,
    source.policy.resourceQuota
  );
  assert.notStrictEqual(decoded.policy.llmQuota, source.policy.llmQuota);
  assert.notStrictEqual(
    decoded.policy.modelAllowlist,
    source.policy.modelAllowlist
  );
  assert.notStrictEqual(
    decoded.policy.capabilities,
    source.policy.capabilities
  );
  assert.notStrictEqual(decoded.runtimeSession, source.runtimeSession);
  assert.notStrictEqual(decoded.lastMutationAudit, source.lastMutationAudit);

  source.policy.modelAllowlist[0] = "mutated-model";
  source.policy.capabilities[0] = "preview";
  source.policy.gitLab.targetBranch = "mutated-branch";
  source.runtimeSession.id = "mutated-runtime";
  source.lastMutationAudit.auditRecordId = "mutated-audit";

  assert.equal(decoded.policy.modelAllowlist[0], "gpt-5.5");
  assert.equal(decoded.policy.capabilities[0], "agent");
  assert.equal(decoded.policy.gitLab.targetBranch, "main");
  assert.equal(decoded.runtimeSession?.id, "runtime-1");
  assert.equal(decoded.lastMutationAudit?.auditRecordId, "audit-record-1");
});

test("exposes strict decoders and matching guards for every aggregate", () => {
  assert.deepEqual(decodeAssignmentPolicy(createPolicy()), createPolicy());
  assert.deepEqual(
    decodeRuntimeSession(createRuntimeSession()),
    createRuntimeSession()
  );
  assert.deepEqual(
    decodeAuditCorrelation(createAuditCorrelation()),
    createAuditCorrelation()
  );
  assert.equal(isAssignment(createAssignment()), true);
  assert.equal(isAssignmentPolicy(createPolicy()), true);
  assert.equal(isRuntimeSession(createRuntimeSession()), true);
  assert.equal(isAuditCorrelation(createAuditCorrelation()), true);
  assert.equal(isAssignment({}), false);
  assert.equal(isAssignmentPolicy(null), false);
  assert.equal(isRuntimeSession("runtime"), false);
  assert.equal(isAuditCorrelation([]), false);
});

test("rejects unknown fields recursively", () => {
  const cases: Array<(input: MutableAssignmentInput) => void> = [
    (input) => {
      input.extra = true;
    },
    (input) => {
      input.policy.extra = true;
    },
    (input) => {
      input.policy.gitLab.extra = true;
    },
    (input) => {
      input.policy.dataset.extra = true;
    },
    (input) => {
      input.policy.resourceQuota.extra = true;
    },
    (input) => {
      input.policy.llmQuota.extra = true;
    },
    (input) => {
      input.runtimeSession.extra = true;
    },
    (input) => {
      input.lastMutationAudit.extra = true;
    },
    (input) => {
      input.policy.modelAllowlist.extra = true;
    }
  ];

  for (const mutate of cases) {
    const input = createAssignment() as MutableAssignmentInput;
    mutate(input);
    assert.throws(() => decodeAssignment(input), /unsupported/u);
  }
});

test("requires pinned images and canonical logical output paths", () => {
  for (const digest of [
    "workspace:latest",
    `sha256:${"A".repeat(64)}`,
    `sha256:${"a".repeat(63)}`
  ]) {
    const policy = createPolicy() as MutablePolicyInput;
    policy.workspaceImageDigest = digest;
    assert.throws(
      () => decodeAssignmentPolicy(policy),
      /lowercase sha256 digest/u
    );
  }

  for (const outputPath of [
    "/",
    "workspace/outputs",
    "/workspace/../secret",
    "/workspace//outputs",
    "/workspace\\outputs",
    "/workspace/outputs/"
  ]) {
    const policy = createPolicy() as MutablePolicyInput;
    policy.dataset.outputPath = outputPath;
    assert.throws(
      () => decodeAssignmentPolicy(policy),
      /canonical absolute non-root logical path/u
    );
  }
});

test("requires nonempty unique model and capability allowlists", () => {
  const emptyModels = createPolicy() as MutablePolicyInput;
  emptyModels.modelAllowlist = [];
  assert.throws(
    () => decodeAssignmentPolicy(emptyModels),
    /at least one value/u
  );

  const duplicateModels = createPolicy() as MutablePolicyInput;
  duplicateModels.modelAllowlist = ["gpt-5.5", "gpt-5.5"];
  assert.throws(() => decodeAssignmentPolicy(duplicateModels), /duplicated/u);

  const emptyCapabilities = createPolicy() as MutablePolicyInput;
  emptyCapabilities.capabilities = [];
  assert.throws(
    () => decodeAssignmentPolicy(emptyCapabilities),
    /at least one capability/u
  );

  const duplicateCapabilities = createPolicy() as MutablePolicyInput;
  duplicateCapabilities.capabilities = ["agent", "agent"];
  assert.throws(
    () => decodeAssignmentPolicy(duplicateCapabilities),
    /duplicated/u
  );

  const unknownCapability = createPolicy() as MutablePolicyInput;
  unknownCapability.capabilities = ["host-docker-socket"];
  assert.throws(
    () => decodeAssignmentPolicy(unknownCapability),
    /known capability/u
  );
});

test("rejects nonpositive, nonfinite, fractional, and unsafe quota values", () => {
  const cases: Array<(input: MutablePolicyInput) => void> = [
    (input) => {
      input.resourceQuota.cpuCores = 0;
    },
    (input) => {
      input.resourceQuota.cpuCores = Number.POSITIVE_INFINITY;
    },
    (input) => {
      input.resourceQuota.memoryMiB = 1.5;
    },
    (input) => {
      input.resourceQuota.diskMiB = Number.MAX_SAFE_INTEGER + 1;
    },
    (input) => {
      input.resourceQuota.maxProcesses = -1;
    },
    (input) => {
      input.llmQuota.maxRequests = 0;
    },
    (input) => {
      input.llmQuota.maxInputTokens = 1.5;
    },
    (input) => {
      input.llmQuota.maxOutputTokens = Number.NaN;
    },
    (input) => {
      input.llmQuota.maxCostUsd = Number.POSITIVE_INFINITY;
    },
    (input) => {
      input.idlePauseAfterSeconds = 0;
    },
    (input) => {
      input.warmResumeRetentionSeconds = 1.5;
    },
    (input) => {
      input.retentionDays = -1;
    }
  ];

  for (const mutate of cases) {
    const policy = createPolicy() as MutablePolicyInput;
    mutate(policy);
    assert.throws(() => decodeAssignmentPolicy(policy), /positive/u);
  }
});

test("requires every materialized quota and lifecycle duration", () => {
  const paths = [
    ["resourceQuota", "maxProcesses"],
    ["llmQuota", "maxRequests"],
    ["llmQuota", "maxInputTokens"],
    ["llmQuota", "maxOutputTokens"],
    ["llmQuota", "maxCostUsd"],
    [null, "idlePauseAfterSeconds"],
    [null, "warmResumeRetentionSeconds"],
    [null, "retentionDays"]
  ] as const;

  for (const [parent, key] of paths) {
    const policy = createPolicy() as MutablePolicyInput;
    if (parent === null) {
      delete policy[key];
    } else {
      delete policy[parent][key];
    }
    assert.throws(
      () => decodeAssignmentPolicy(policy),
      new RegExp(`missing required field ${key}`, "u")
    );
  }
});

test("rejects malformed and inconsistent runtime session metadata", () => {
  const invalidCases: RuntimeSession[] = [
    { ...createRuntimeSession(), generation: 0 },
    { ...createRuntimeSession(), state: "closed" },
    {
      ...createRuntimeSession(),
      failureCode: "runner-failed",
      state: "running"
    },
    {
      ...createRuntimeSession(),
      state: "failed",
      stoppedAt: "2026-07-11T00:06:00.000Z"
    },
    {
      ...createRuntimeSession(),
      lastActiveAt: "2026-07-10T23:59:59.000Z"
    },
    {
      ...createRuntimeSession(),
      state: "closed",
      stoppedAt: "2026-07-10T23:59:59.000Z"
    }
  ];

  for (const runtimeSession of invalidCases) {
    assert.throws(() => decodeRuntimeSession(runtimeSession));
  }

  assert.deepEqual(
    decodeRuntimeSession({
      ...createRuntimeSession(),
      failureCode: "runner-failed",
      state: "failed",
      stoppedAt: "2026-07-11T00:06:00.000Z"
    }),
    {
      ...createRuntimeSession(),
      failureCode: "runner-failed",
      state: "failed",
      stoppedAt: "2026-07-11T00:06:00.000Z"
    }
  );
});

test("rejects invalid timestamps, foreign nested assignment IDs, and versions", () => {
  const malformedTimestamp = createAssignment() as MutableAssignmentInput;
  malformedTimestamp.updatedAt = "2026-07-11";
  assert.throws(() => decodeAssignment(malformedTimestamp), /RFC 3339/u);

  const impossibleTimestamp = createAssignment() as MutableAssignmentInput;
  impossibleTimestamp.updatedAt = "2026-02-31T00:00:00.000Z";
  assert.throws(() => decodeAssignment(impossibleTimestamp), /RFC 3339/u);

  const reversedTimestamp = createAssignment() as MutableAssignmentInput;
  reversedTimestamp.updatedAt = "2026-07-10T22:00:00.000Z";
  assert.throws(() => decodeAssignment(reversedTimestamp), /must not precede/u);

  const foreignRuntime = createAssignment() as MutableAssignmentInput;
  foreignRuntime.runtimeSession.assignmentId = "assignment-2";
  assert.throws(() => decodeAssignment(foreignRuntime), /must match/u);

  const foreignAudit = createAssignment() as MutableAssignmentInput;
  foreignAudit.lastMutationAudit.assignmentId = "assignment-2";
  assert.throws(() => decodeAssignment(foreignAudit), /must match/u);

  for (const version of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const input = createAssignment() as MutableAssignmentInput;
    input.version = version;
    assert.throws(() => decodeAssignment(input), /non-negative safe integer/u);
  }
});

test("rejects bounded-string and array abuse", () => {
  const controlCharacter = createPolicy() as MutablePolicyInput;
  controlCharacter.oidcSubject = "subject\nforged-log-line";
  assert.throws(() => decodeAssignmentPolicy(controlCharacter), /control/u);

  const unpairedSurrogate = createPolicy() as MutablePolicyInput;
  unpairedSurrogate.oidcSubject = "subject\ud800";
  assert.throws(
    () => decodeAssignmentPolicy(unpairedSurrogate),
    /well-formed Unicode/u
  );

  const oversizedString = createPolicy() as MutablePolicyInput;
  oversizedString.oidcSubject = "a".repeat(4097);
  assert.throws(() => decodeAssignmentPolicy(oversizedString), /UTF-8 bytes/u);

  const oversizedUtf8 = createPolicy() as MutablePolicyInput;
  oversizedUtf8.oidcSubject = "\u{1f680}".repeat(1100);
  assert.throws(() => decodeAssignmentPolicy(oversizedUtf8), /UTF-8 bytes/u);

  const tooManyCodePoints = createPolicy() as MutablePolicyInput;
  tooManyCodePoints.oidcSubject = "a".repeat(2049);
  assert.throws(
    () => decodeAssignmentPolicy(tooManyCodePoints),
    /code points/u
  );

  const oversizedArray = createPolicy() as MutablePolicyInput;
  oversizedArray.modelAllowlist = Array.from(
    { length: 257 },
    (_, index) => `model-${index}`
  );
  assert.throws(() => decodeAssignmentPolicy(oversizedArray), /at most 256/u);
});

test("rejects accessors, custom prototypes, and symbol-key extensions", () => {
  const accessor = createPolicy() as MutablePolicyInput;
  Object.defineProperty(accessor, "oidcSubject", {
    enumerable: true,
    get() {
      return "forged-subject";
    }
  });
  assert.throws(() => decodeAssignmentPolicy(accessor), /plain data field/u);

  const customPrototype = createPolicy() as MutablePolicyInput;
  Object.setPrototypeOf(customPrototype, { inherited: true });
  assert.throws(() => decodeAssignmentPolicy(customPrototype), /plain object/u);

  const symbolExtension = createPolicy() as MutablePolicyInput;
  Object.assign(symbolExtension, { [Symbol("secret")]: true });
  assert.throws(() => decodeAssignmentPolicy(symbolExtension), /unsupported/u);
});

interface MutableAssignmentInput {
  [key: string]: unknown;
  createdAt: string;
  extra?: unknown;
  id: string;
  lastMutationAudit: MutableAuditInput;
  policy: MutablePolicyInput;
  runtimeSession: MutableRuntimeInput;
  state: string;
  updatedAt: string;
  version: number;
}

interface MutablePolicyInput {
  [key: string]: unknown;
  capabilities: string[] & { extra?: unknown };
  dataset: MutableDatasetInput;
  extra?: unknown;
  gitLab: MutableGitLabInput;
  idlePauseAfterSeconds?: number;
  llmQuota: MutableLlmQuotaInput;
  modelAllowlist: string[] & { extra?: unknown };
  oidcSubject: string;
  resourceQuota: MutableResourceQuotaInput;
  retentionDays?: number;
  warmResumeRetentionSeconds?: number;
  workspaceImageDigest: string;
}

interface MutableGitLabInput {
  [key: string]: unknown;
  extra?: unknown;
  projectId: string;
  sandboxBranch: string;
  targetBranch: string;
}

interface MutableDatasetInput {
  [key: string]: unknown;
  datasetId: string;
  extra?: unknown;
  mountMode: string;
  outputPath: string;
  version: string;
}

interface MutableResourceQuotaInput {
  [key: string]: unknown;
  cpuCores: number;
  diskMiB: number;
  extra?: unknown;
  maxProcesses?: number;
  memoryMiB: number;
}

interface MutableLlmQuotaInput {
  [key: string]: unknown;
  extra?: unknown;
  maxCostUsd?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxRequests?: number;
}

interface MutableRuntimeInput {
  [key: string]: unknown;
  assignmentId: string;
  extra?: unknown;
  generation: number;
  id: string;
  lastActiveAt: string;
  startedAt: string;
  state: string;
}

interface MutableAuditInput {
  [key: string]: unknown;
  assignmentId: string;
  auditRecordId: string;
  correlationId: string;
  datasetId: string;
  datasetVersion: string;
  edgeRequestId: string;
  extra?: unknown;
  gitLabProjectId: string;
  idempotencyKey: string;
  mergeRequestId: string;
  model: string;
  newApiRequestId: string;
  occurredAt: string;
  oidcSubject: string;
  runtimeSessionId: string;
  targetBranch: string;
}
