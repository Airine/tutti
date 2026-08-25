import { DatabaseSync } from "node:sqlite";
const maximumEffects = 1_024;
const maximumAuditRecords = 16_384;

import {
  actionTargets,
  allowedActions,
  createOpaqueId,
  fingerprintOf,
  readAuditQuery,
  readAgentEnvironmentIssue,
  readLifecycleRequest,
  readMergeRequest,
  readPromotionDecision,
  readPromotionRequest,
  tokensEqual,
  ControlPlaneError,
} from "./contracts.mjs";
export function createControlPlaneStore({
  databasePath,
  serviceToken,
  userSubject,
  adminSubject,
}) {
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS assignments (
      id TEXT PRIMARY KEY, state TEXT NOT NULL, version INTEGER NOT NULL,
      policy_json TEXT NOT NULL, runtime_session_json TEXT,
      last_mutation_audit_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS effects (
      assignment_id TEXT NOT NULL, operation TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL, body_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (assignment_id, operation, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS promotions (id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL, projection_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit_records (seq INTEGER PRIMARY KEY AUTOINCREMENT, assignment_id TEXT NOT NULL, category TEXT NOT NULL, record_json TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  seedAssignment("assignment-lifecycle-demo", "draft", 0, userSubject);
  seedAssignment("assignment-local-demo", "ready", 1, userSubject);

  return Object.freeze({
    recordAgentEnvironmentIssue,
    applyLifecycle,
    requestPromotion,
    decidePromotion,
    ensureMergeRequest,
    queryAudit,
    requireInternalActor,
  });

  function recordAgentEnvironmentIssue(
    assignmentId,
    value,
    idempotencyKey,
    actor,
  ) {
    const input = readAgentEnvironmentIssue(
      value,
      assignmentId,
      idempotencyKey,
    );
    return withTransaction(() => {
      requireAssignment(assignmentId);
      const fingerprint = fingerprintOf({ assignmentId, report: input.report });
      const replay = findEffect(
        assignmentId,
        "agent-environment-issue",
        idempotencyKey,
        fingerprint,
      );
      if (replay) return replay;
      requireEffectCapacity(assignmentId, "agent-environment-issue");
      const completedAt = new Date().toISOString();
      const auditRecordId = createOpaqueId("audit");
      const body = {
        receipt: {
          assignmentId,
          auditRecordId,
          completedAt,
          idempotencyKey,
          operation: "agent-environment-issue",
          outcome: "applied",
          requestFingerprint: fingerprint,
        },
      };
      storeEffect(
        assignmentId,
        "agent-environment-issue",
        idempotencyKey,
        fingerprint,
        body,
        completedAt,
      );
      appendAudit({
        action: "report",
        actor,
        auditRecordId,
        assignmentId,
        category: "agent",
        completedAt,
        correlationId: `agent-env-${idempotencyKey}`,
        details: input.report,
        idempotencyKey,
      });
      return { body, replayed: false };
    });
  }

  function applyLifecycle(assignmentId, value, idempotencyKey, actor) {
    const input = readLifecycleRequest(value, assignmentId, idempotencyKey);
    return withTransaction(() => {
      const assignment = requireAssignment(assignmentId);
      const fingerprint = fingerprintOf({
        action: input.action,
        assignmentId,
        expectedState: input.expectedState ?? null,
        expectedVersion: input.expectedVersion,
      });
      const replay = findEffect(
        assignmentId,
        "assignment-lifecycle",
        idempotencyKey,
        fingerprint,
      );
      if (replay) return replay;
      requireEffectCapacity(assignmentId, "assignment-lifecycle");
      if (assignment.version !== input.expectedVersion) {
        throw new ControlPlaneError(409, "assignment_version_conflict");
      }
      if (
        input.expectedState !== undefined &&
        input.expectedState !== assignment.state
      ) {
        throw new ControlPlaneError(409, "assignment_state_conflict");
      }
      if (!allowedActions.get(assignment.state)?.has(input.action)) {
        throw new ControlPlaneError(409, "invalid_lifecycle_transition");
      }
      const completedAt = new Date().toISOString();
      const toState = actionTargets.get(input.action);
      const auditRecordId = createOpaqueId("audit");
      const nextAssignment = mutateAssignment(
        assignment,
        toState,
        completedAt,
        auditRecordId,
        input,
        actor,
      );
      updateAssignment(nextAssignment);
      const body = {
        assignment: nextAssignment,
        receipt: {
          action: input.action,
          assignmentId,
          auditRecordId,
          completedAt,
          fromState: assignment.state,
          idempotencyKey,
          outcome: "applied",
          previousVersion: assignment.version,
          requestFingerprint: fingerprint,
          resultingVersion: nextAssignment.version,
          toState,
        },
      };
      storeEffect(
        assignmentId,
        "assignment-lifecycle",
        idempotencyKey,
        fingerprint,
        body,
        completedAt,
      );
      appendAudit({
        action: input.action,
        actor,
        auditRecordId,
        assignmentId,
        category: "lifecycle",
        completedAt,
        correlationId: input.correlation.correlationId,
        idempotencyKey,
      });
      return { body, replayed: false };
    });
  }

  function requestPromotion(assignmentId, value, idempotencyKey, actor) {
    const assignment = requireAssignment(assignmentId);
    const input = readPromotionRequest(
      value,
      assignmentId,
      assignment.version,
      idempotencyKey,
    );
    return withTransaction(() => {
      const fingerprint = fingerprintOf({
        assignmentId,
        contentSha256: input.contentSha256,
        expectedAssignmentVersion: input.expectedAssignmentVersion,
        outputPath: input.outputPath,
      });
      const replay = findEffect(
        assignmentId,
        "output-promotion-request",
        idempotencyKey,
        fingerprint,
      );
      if (replay) return replay;
      requireEffectCapacity(assignmentId, "output-promotion-request");
      const completedAt = new Date().toISOString();
      const auditRecordId = createOpaqueId("audit");
      const promotion = {
        assignmentId,
        auditRecordId,
        contentSha256: input.contentSha256,
        id: createOpaqueId("promotion"),
        outputPath: input.outputPath,
        requestedAt: completedAt,
        requestedBySubject: actor,
        status: "requested",
        updatedAt: completedAt,
        version: 1,
      };
      const body = effectResult(
        promotion,
        "output-promotion-request",
        idempotencyKey,
        fingerprint,
        auditRecordId,
        completedAt,
        "applied",
      );
      database
        .prepare(
          "INSERT INTO promotions (id, assignment_id, projection_json) VALUES (?, ?, ?)",
        )
        .run(promotion.id, assignmentId, JSON.stringify(promotion));
      storeEffect(
        assignmentId,
        "output-promotion-request",
        idempotencyKey,
        fingerprint,
        body,
        completedAt,
      );
      appendAudit({
        action: "request",
        actor,
        auditRecordId,
        assignmentId,
        category: "output-promotion",
        completedAt,
        correlationId: input.correlation.correlationId,
        idempotencyKey,
      });
      return { body, replayed: false };
    });
  }

  function decidePromotion(
    assignmentId,
    promotionId,
    value,
    idempotencyKey,
    actor,
  ) {
    const input = readPromotionDecision(
      value,
      assignmentId,
      promotionId,
      idempotencyKey,
    );
    return withTransaction(() => {
      const row = database
        .prepare("SELECT projection_json FROM promotions WHERE id = ?")
        .get(promotionId);
      if (!row) throw new ControlPlaneError(404, "promotion_not_found");
      const current = JSON.parse(row.projection_json);
      if (current.assignmentId !== assignmentId) {
        throw new ControlPlaneError(404, "promotion_not_found");
      }
      const fingerprint = fingerprintOf({
        assignmentId,
        decision: input.decision,
        expectedVersion: input.expectedVersion,
        promotionId,
      });
      const replay = findEffect(
        assignmentId,
        "output-promotion-decision",
        idempotencyKey,
        fingerprint,
      );
      if (replay) return replay;
      requireEffectCapacity(assignmentId, "output-promotion-decision");
      if (current.version !== input.expectedVersion) {
        throw new ControlPlaneError(409, "promotion_version_conflict");
      }
      if (current.status !== "requested") {
        throw new ControlPlaneError(409, "promotion_not_decidable");
      }
      const completedAt = new Date().toISOString();
      const auditRecordId = createOpaqueId("audit");
      const promotion = {
        ...current,
        auditRecordId,
        decidedBySubject: actor,
        status: input.decision === "approve" ? "approved" : "rejected",
        updatedAt: completedAt,
        version: current.version + 1,
        ...(input.decision === "approve"
          ? {
              targetDatasetVersion: `fixture-promoted-${current.id}-v${current.version + 1}`,
            }
          : {}),
      };
      database
        .prepare("UPDATE promotions SET projection_json = ? WHERE id = ?")
        .run(JSON.stringify(promotion), promotionId);
      const body = effectResult(
        promotion,
        "output-promotion-decision",
        idempotencyKey,
        fingerprint,
        auditRecordId,
        completedAt,
        "applied",
      );
      storeEffect(
        assignmentId,
        "output-promotion-decision",
        idempotencyKey,
        fingerprint,
        body,
        completedAt,
      );
      appendAudit({
        action: input.decision,
        actor,
        auditRecordId,
        assignmentId,
        category: "output-promotion",
        completedAt,
        correlationId: input.correlation.correlationId,
        datasetVersion: promotion.targetDatasetVersion,
        idempotencyKey,
      });
      return { body, replayed: false };
    });
  }

  function ensureMergeRequest(assignmentId, value, idempotencyKey, actor) {
    const assignment = requireAssignment(assignmentId);
    const input = readMergeRequest(
      value,
      assignment,
      assignmentId,
      idempotencyKey,
    );
    return withTransaction(() => {
      const fingerprint = input.requestFingerprint;
      const replay = findEffect(
        assignmentId,
        "merge-request-ensure",
        idempotencyKey,
        fingerprint,
      );
      if (replay) return replay;
      requireEffectCapacity(assignmentId, "merge-request-ensure");
      const completedAt = new Date().toISOString();
      const auditRecordId = createOpaqueId("audit");
      const projection = {
        assignmentId,
        auditRecordId,
        mergeRequestId: String(input.mergeRequest.id),
        sourceBranch: input.mergeRequest.sourceBranch,
        sourceRevision: input.mergeRequest.sourceRevision,
        status: "open",
        targetBranch: input.mergeRequest.targetBranch,
        title: input.mergeRequest.title,
        updatedAt: completedAt,
        url: `https://gitlab.example.test/tutti/sandbox/-/merge_requests/${input.mergeRequest.id}`,
      };
      const body = {
        projection,
        receipt: {
          assignmentId,
          auditRecordId,
          completedAt,
          idempotencyKey,
          operation: "merge-request-ensure",
          outcome: "applied",
          requestFingerprint: fingerprint,
        },
      };
      storeEffect(
        assignmentId,
        "merge-request-ensure",
        idempotencyKey,
        fingerprint,
        body,
        completedAt,
      );
      appendAudit({
        action: "ensure",
        actor,
        assignmentId,
        auditRecordId,
        category: "merge-request",
        completedAt,
        correlationId: input.correlation.correlationId,
        gitLabProjectId: assignment.policy.gitLab.projectId,
        idempotencyKey,
        mergeRequestId: String(input.mergeRequest.id),
        targetBranch: input.mergeRequest.targetBranch,
      });
      return { body, replayed: false };
    });
  }

  function queryAudit(assignmentId, value) {
    const query = readAuditQuery(value, assignmentId);
    const rows = database
      .prepare(
        "SELECT seq, category, record_json FROM audit_records WHERE assignment_id = ? AND seq > ? ORDER BY seq ASC",
      )
      .all(assignmentId, query.afterCursor ?? 0);
    const matches = rows.filter((row) =>
      query.categories.includes(row.category),
    );
    const selected = matches.slice(0, query.limit);
    const hasMore = matches.length > selected.length;
    const last = selected.at(-1);
    return {
      assignmentId,
      records: selected.map((row) => JSON.parse(row.record_json)),
      ...(hasMore && last ? { nextCursor: `cursor:${last.seq + 1}` } : {}),
    };
  }

  function mutateAssignment(
    current,
    state,
    timestamp,
    auditRecordId,
    input,
    actor,
  ) {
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
        oidcSubject: actor,
      },
      ...(runtimeSession === undefined ? {} : { runtimeSession }),
      state,
      updatedAt: timestamp,
      version: current.version + 1,
    };
  }

  function updateRuntimeSession(current, state, timestamp) {
    const existing = current.runtimeSession;
    if (state === "running" || state === "paused") {
      return {
        assignmentId: current.id,
        generation: existing?.generation ?? 1,
        id: `runtime-${current.id}`,
        lastActiveAt: timestamp,
        startedAt: existing?.startedAt ?? timestamp,
        state,
      };
    }
    if (state === "closed") {
      return {
        assignmentId: current.id,
        generation: existing?.generation ?? 1,
        id: `runtime-${current.id}`,
        ...(existing?.lastActiveAt
          ? { lastActiveAt: existing.lastActiveAt }
          : {}),
        startedAt: existing?.startedAt ?? timestamp,
        state: "closed",
        stoppedAt: timestamp,
      };
    }
    return existing;
  }

  function seedAssignment(id, state, version, subject) {
    if (database.prepare("SELECT 1 FROM assignments WHERE id = ?").get(id)) {
      return;
    }
    const timestamp = new Date().toISOString();
    const policy = createPolicy(id, subject);
    database
      .prepare(
        "INSERT INTO assignments (id, state, version, policy_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, state, version, JSON.stringify(policy), timestamp, timestamp);
  }

  function createPolicy(id, subject) {
    return {
      capabilities: [
        "agent",
        "files",
        "git",
        "merge-request",
        "preview",
        "terminal",
        "docker",
      ],
      dataset: {
        datasetId: `dataset-${id}`,
        mountMode: "read-only",
        outputPath: `/workspace/outputs/${id}`,
        version: "fixture-v1",
      },
      gitLab: {
        projectId: "group/fixed-project",
        sandboxBranch: `sandbox/intern-local/${id}`,
        targetBranch: "main",
      },
      idlePauseAfterSeconds: 1_800,
      llmQuota: {
        maxCostUsd: 25,
        maxInputTokens: 1_000_000,
        maxOutputTokens: 250_000,
        maxRequests: 1_000,
      },
      modelAllowlist: ["codex-sim"],
      oidcSubject: subject,
      resourceQuota: {
        cpuCores: 2,
        diskMiB: 20_480,
        maxProcesses: 512,
        memoryMiB: 4_096,
      },
      retentionDays: 30,
      warmResumeRetentionSeconds: 28_800,
      workspaceImageDigest: `sha256:${"a".repeat(64)}`,
    };
  }

  function requireAssignment(id) {
    const row = database
      .prepare(
        "SELECT id, state, version, policy_json, runtime_session_json, last_mutation_audit_json, created_at, updated_at FROM assignments WHERE id = ?",
      )
      .get(id);
    if (!row) throw new ControlPlaneError(404, "assignment_not_found");
    return {
      createdAt: row.created_at,
      id: row.id,
      ...(row.last_mutation_audit_json
        ? { lastMutationAudit: JSON.parse(row.last_mutation_audit_json) }
        : {}),
      policy: JSON.parse(row.policy_json),
      ...(row.runtime_session_json
        ? { runtimeSession: JSON.parse(row.runtime_session_json) }
        : {}),
      state: row.state,
      updatedAt: row.updated_at,
      version: row.version,
    };
  }

  function updateAssignment(assignment) {
    database
      .prepare(
        "UPDATE assignments SET state = ?, version = ?, policy_json = ?, runtime_session_json = ?, last_mutation_audit_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        assignment.state,
        assignment.version,
        JSON.stringify(assignment.policy),
        assignment.runtimeSession
          ? JSON.stringify(assignment.runtimeSession)
          : null,
        assignment.lastMutationAudit
          ? JSON.stringify(assignment.lastMutationAudit)
          : null,
        assignment.updatedAt,
        assignment.id,
      );
  }

  function findEffect(assignmentId, operation, idempotencyKey, fingerprint) {
    const row = database
      .prepare(
        "SELECT fingerprint, body_json FROM effects WHERE assignment_id = ? AND operation = ? AND idempotency_key = ?",
      )
      .get(assignmentId, operation, idempotencyKey);
    if (!row) return null;
    if (row.fingerprint !== fingerprint) {
      throw new ControlPlaneError(409, "idempotency_key_conflict");
    }
    const body = JSON.parse(row.body_json);
    body.receipt.outcome = "replayed";
    return { body, replayed: true };
  }

  function storeEffect(
    assignmentId,
    operation,
    idempotencyKey,
    fingerprint,
    body,
    createdAt,
  ) {
    database
      .prepare(
        "INSERT INTO effects (assignment_id, operation, idempotency_key, fingerprint, body_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        assignmentId,
        operation,
        idempotencyKey,
        fingerprint,
        JSON.stringify(body),
        createdAt,
      );
  }

  function requireEffectCapacity(assignmentId, operation) {
    const row = database
      .prepare(
        "SELECT COUNT(*) AS count FROM effects WHERE assignment_id = ? AND operation = ?",
      )
      .get(assignmentId, operation);
    if (row.count >= maximumEffects) {
      throw new ControlPlaneError(503, "idempotency_capacity_exceeded");
    }
  }

  function appendAudit({
    action,
    actor,
    auditRecordId,
    assignmentId,
    category,
    completedAt,
    correlationId,
    datasetVersion,
    gitLabProjectId,
    idempotencyKey,
    mergeRequestId,
    targetBranch,
    details,
  }) {
    const count = database
      .prepare("SELECT COUNT(*) AS count FROM audit_records")
      .get();
    if (count.count >= maximumAuditRecords) {
      throw new ControlPlaneError(503, "audit_capacity_exceeded");
    }
    const record = {
      action,
      category,
      correlation: {
        assignmentId,
        auditRecordId,
        correlationId,
        ...(datasetVersion ? { datasetId: `dataset-${assignmentId}` } : {}),
        ...(datasetVersion ? { datasetVersion } : {}),
        edgeRequestId: createOpaqueId("edge"),
        ...(gitLabProjectId ? { gitLabProjectId } : {}),
        idempotencyKey,
        ...(mergeRequestId ? { mergeRequestId } : {}),
        occurredAt: completedAt,
        oidcSubject: actor,
        ...(targetBranch ? { targetBranch } : {}),
      },
      outcome: "succeeded",
      ...(details ? { details } : {}),
    };
    database
      .prepare(
        "INSERT INTO audit_records (assignment_id, category, record_json, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(assignmentId, category, JSON.stringify(record), completedAt);
  }

  function effectResult(
    promotion,
    operation,
    idempotencyKey,
    requestFingerprint,
    auditRecordId,
    completedAt,
    outcome,
  ) {
    return {
      promotion: structuredClone(promotion),
      receipt: {
        assignmentId: promotion.assignmentId,
        auditRecordId,
        completedAt,
        idempotencyKey,
        operation,
        outcome,
        requestFingerprint,
      },
    };
  }

  function requireInternalActor(request, role) {
    const match = /^Bearer ([A-Za-z0-9._~-]{1,256})$/u.exec(
      request.headers.authorization ?? "",
    );
    if (!match) throw new ControlPlaneError(401, "missing_service_token");
    if (!tokensEqual(match[1], serviceToken)) {
      throw new ControlPlaneError(403, "forbidden");
    }
    const actor = request.headers["x-actor-subject"];
    if (typeof actor !== "string" || actor.length > 256) {
      throw new ControlPlaneError(400, "missing_actor_subject");
    }
    const expected = role === "admin" ? adminSubject : userSubject;
    if (!tokensEqual(actor, expected)) {
      throw new ControlPlaneError(403, "forbidden");
    }
    return actor;
  }

  function withTransaction(callback) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
}
