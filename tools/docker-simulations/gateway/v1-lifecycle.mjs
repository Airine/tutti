import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const maximumRequestBodyBytes = 16 * 1024;
const maximumEffects = 1_024;
const actions = new Set([
  "provision",
  "mark-ready",
  "start",
  "pause",
  "resume",
  "close",
  "retain",
  "delete"
]);
const actionTargets = new Map([
  ["provision", "provisioning"],
  ["mark-ready", "ready"],
  ["start", "running"],
  ["pause", "paused"],
  ["resume", "running"],
  ["close", "closed"],
  ["retain", "retained"],
  ["delete", "deleted"]
]);
const allowedActions = new Map([
  ["draft", new Set(["provision"])],
  ["provisioning", new Set(["mark-ready"])],
  ["ready", new Set(["start", "pause", "close"])],
  ["running", new Set(["pause", "close"])],
  ["paused", new Set(["resume", "close"])],
  ["closed", new Set(["retain", "delete"])],
  ["retained", new Set(["delete"])],
  ["deleted", new Set()]
]);

export function createV1LifecycleFixture(config) {
  const assignmentId = readIdentifier(config.assignmentId);
  const oidcSubject = readText(config.oidcSubject, 256);
  const bearerToken = readToken(config.bearerToken);
  const createdAt = new Date().toISOString();
  let assignment = createAssignment(assignmentId, oidcSubject, createdAt);
  const effects = new Map();

  return Object.freeze({
    async handle(request, response, url) {
      const match = /^\/api\/v1\/assignments\/([^/]+)\/lifecycle$/u.exec(
        url.pathname
      );
      if (!match) return false;
      try {
        if (request.method !== "POST" || url.search !== "") {
          throw new FixtureHttpError(400, "invalid_lifecycle_request");
        }
        requireBearer(request, bearerToken);
        if (match[1] !== assignmentId) {
          throw new FixtureHttpError(404, "assignment_not_found");
        }
        const idempotencyKey = readIdempotencyKey(request);
        const input = readLifecycleRequest(
          await readJsonBody(request),
          assignmentId,
          idempotencyKey
        );
        const result = applyLifecycle(input);
        sendJson(response, result.replayed ? 200 : 201, result.body);
      } catch (error) {
        const status = error instanceof FixtureHttpError ? error.status : 500;
        const code =
          error instanceof FixtureHttpError
            ? error.code
            : "lifecycle_fixture_failed";
        sendJson(response, status, { error: code });
      }
      return true;
    }
  });

  function applyLifecycle(input) {
    const fingerprint = fingerprintOf({
      action: input.action,
      assignmentId,
      expectedState: input.expectedState ?? null,
      expectedVersion: input.expectedVersion
    });
    const existing = effects.get(input.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new FixtureHttpError(409, "idempotency_key_conflict");
      }
      return {
        body: {
          assignment: structuredClone(existing.body.assignment),
          receipt: { ...existing.body.receipt, outcome: "replayed" }
        },
        replayed: true
      };
    }
    if (effects.size >= maximumEffects) {
      throw new FixtureHttpError(503, "idempotency_capacity_exceeded");
    }
    if (assignment.version !== input.expectedVersion) {
      throw new FixtureHttpError(409, "assignment_version_conflict");
    }
    if (
      input.expectedState !== undefined &&
      input.expectedState !== assignment.state
    ) {
      throw new FixtureHttpError(409, "assignment_state_conflict");
    }
    if (!allowedActions.get(assignment.state)?.has(input.action)) {
      throw new FixtureHttpError(409, "invalid_lifecycle_transition");
    }

    const fromState = assignment.state;
    const toState = actionTargets.get(input.action);
    const completedAt = new Date().toISOString();
    const auditRecordId = createOpaqueId("audit");
    assignment = mutateAssignment(
      assignment,
      toState,
      completedAt,
      auditRecordId,
      input
    );
    const body = {
      assignment: structuredClone(assignment),
      receipt: {
        action: input.action,
        assignmentId,
        auditRecordId,
        completedAt,
        fromState,
        idempotencyKey: input.idempotencyKey,
        outcome: "applied",
        previousVersion: assignment.version - 1,
        requestFingerprint: fingerprint,
        resultingVersion: assignment.version,
        toState
      }
    };
    effects.set(input.idempotencyKey, {
      body: structuredClone(body),
      fingerprint
    });
    return { body, replayed: false };
  }
}

function createAssignment(assignmentId, oidcSubject, createdAt) {
  return {
    createdAt,
    id: assignmentId,
    policy: {
      capabilities: [
        "agent",
        "files",
        "git",
        "merge-request",
        "preview",
        "terminal",
        "docker"
      ],
      dataset: {
        datasetId: "dataset-lifecycle-demo",
        mountMode: "read-only",
        outputPath: `/workspace/outputs/${assignmentId}`,
        version: "fixture-v1"
      },
      gitLab: {
        projectId: "group/fixed-project",
        sandboxBranch: `sandbox/intern-lifecycle/${assignmentId}`,
        targetBranch: "main"
      },
      idlePauseAfterSeconds: 1_800,
      llmQuota: {
        maxCostUsd: 25,
        maxInputTokens: 1_000_000,
        maxOutputTokens: 250_000,
        maxRequests: 1_000
      },
      modelAllowlist: ["codex-sim"],
      oidcSubject,
      resourceQuota: {
        cpuCores: 2,
        diskMiB: 20_480,
        maxProcesses: 512,
        memoryMiB: 4_096
      },
      retentionDays: 30,
      warmResumeRetentionSeconds: 28_800,
      workspaceImageDigest: `sha256:${"a".repeat(64)}`
    },
    state: "draft",
    updatedAt: createdAt,
    version: 0
  };
}

function mutateAssignment(current, state, timestamp, auditRecordId, input) {
  const runtimeSession = updateRuntimeSession(current, state, timestamp);
  return {
    ...current,
    lastMutationAudit: {
      assignmentId: current.id,
      auditRecordId,
      correlationId: input.correlation.correlationId,
      edgeRequestId: createOpaqueId("edge"),
      idempotencyKey: input.idempotencyKey,
      occurredAt: timestamp,
      oidcSubject: current.policy.oidcSubject
    },
    ...(runtimeSession === undefined ? {} : { runtimeSession }),
    state,
    updatedAt: timestamp,
    version: current.version + 1
  };
}

function updateRuntimeSession(current, state, timestamp) {
  const existing = current.runtimeSession;
  if (state === "running") {
    return {
      assignmentId: current.id,
      generation: existing?.generation ?? 1,
      id: `runtime-${current.id}`,
      lastActiveAt: timestamp,
      startedAt: existing?.startedAt ?? timestamp,
      state: "running"
    };
  }
  if (state === "paused") {
    return {
      assignmentId: current.id,
      generation: existing?.generation ?? 1,
      id: `runtime-${current.id}`,
      lastActiveAt: timestamp,
      startedAt: existing?.startedAt ?? timestamp,
      state: "paused"
    };
  }
  if (state === "closed") {
    return {
      assignmentId: current.id,
      generation: existing?.generation ?? 1,
      id: `runtime-${current.id}`,
      lastActiveAt: existing?.lastActiveAt,
      startedAt: existing?.startedAt ?? timestamp,
      state: "closed",
      stoppedAt: timestamp
    };
  }
  return existing;
}

function readLifecycleRequest(value, assignmentId, idempotencyKey) {
  const record = readRecord(value);
  const keys = Object.keys(record).sort().join(",");
  if (
    ![
      "action,assignmentId,correlation,expectedVersion,idempotencyKey",
      "action,assignmentId,correlation,expectedState,expectedVersion,idempotencyKey"
    ].includes(keys) ||
    record.assignmentId !== assignmentId ||
    record.idempotencyKey !== idempotencyKey ||
    !actions.has(record.action) ||
    !Number.isSafeInteger(record.expectedVersion) ||
    record.expectedVersion < 0
  ) {
    throw new FixtureHttpError(400, "invalid_lifecycle_request");
  }
  if (
    record.expectedState !== undefined &&
    ![
      "draft",
      "provisioning",
      "ready",
      "running",
      "paused",
      "closed",
      "retained",
      "deleted"
    ].includes(record.expectedState)
  ) {
    throw new FixtureHttpError(400, "invalid_lifecycle_request");
  }
  return {
    action: record.action,
    correlation: readCorrelation(record.correlation),
    expectedState: record.expectedState,
    expectedVersion: record.expectedVersion,
    idempotencyKey
  };
}

function readCorrelation(value) {
  const record = readRecord(value);
  const keys = Object.keys(record).sort().join(",");
  if (
    !["correlationId", "callerRequestId,correlationId"].includes(keys) ||
    !isText(record.correlationId, 256) ||
    (record.callerRequestId !== undefined &&
      !isText(record.callerRequestId, 256))
  ) {
    throw new FixtureHttpError(400, "invalid_correlation");
  }
  return {
    correlationId: record.correlationId,
    ...(record.callerRequestId === undefined
      ? {}
      : { callerRequestId: record.callerRequestId })
  };
}

async function readJsonBody(request) {
  if (
    !/^application\/json(?:\s*;|$)/iu.test(
      request.headers["content-type"] ?? ""
    )
  ) {
    throw new FixtureHttpError(415, "json_content_type_required");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumRequestBodyBytes) {
      throw new FixtureHttpError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new FixtureHttpError(400, "invalid_json");
  }
}

function readRecord(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new FixtureHttpError(400, "invalid_lifecycle_request");
  }
  return value;
}

function requireBearer(request, expected) {
  const match = /^Bearer ([A-Za-z0-9._~-]{1,256})$/u.exec(
    request.headers.authorization ?? ""
  );
  if (!match) throw new FixtureHttpError(401, "missing_bearer_token");
  if (!tokensEqual(match[1], expected)) {
    throw new FixtureHttpError(403, "forbidden");
  }
}

function readIdempotencyKey(request) {
  const value = request.headers["idempotency-key"];
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{16,128}$/u.test(value)) {
    throw new FixtureHttpError(400, "invalid_idempotency_key");
  }
  return value;
}

function isText(value, maximumLength) {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > maximumLength ||
    value.trim() !== value
  ) {
    return false;
  }
  return ![...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

function fingerprintOf(value) {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex")}`;
}

function createOpaqueId(prefix) {
  return `${prefix}-${randomBytes(16).toString("hex")}`;
}

function tokensEqual(actual, expected) {
  return timingSafeEqual(
    createHash("sha256").update(actual).digest(),
    createHash("sha256").update(expected).digest()
  );
}

function readIdentifier(value) {
  if (
    typeof value !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value)
  ) {
    throw new Error("invalid lifecycle fixture assignment");
  }
  return value;
}

function readText(value, maximumLength) {
  if (!isText(value, maximumLength)) {
    throw new Error("invalid lifecycle fixture subject");
  }
  return value;
}

function readToken(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid lifecycle fixture token");
  }
  return value;
}

function sendJson(response, status, body) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
    "Content-Type": "application/json"
  });
  response.end(data);
}

class FixtureHttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
