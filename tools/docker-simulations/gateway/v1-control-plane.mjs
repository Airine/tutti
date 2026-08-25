import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { posix } from "node:path";

const maximumRequestBodyBytes = 16 * 1024;
const maximumEffects = 1_024;
const maximumPromotions = 1_024;
const knownAuditCategories = new Set([
  "lifecycle",
  "authorization",
  "agent",
  "terminal",
  "git",
  "merge-request",
  "dataset",
  "output-promotion",
  "llm"
]);

export function createV1ControlPlaneFixture(config) {
  const assignmentId = readIdentifier(config.assignmentId);
  const assignmentVersion = readPositiveInteger(config.assignmentVersion);
  const userToken = readToken(config.userToken);
  const adminToken = readToken(config.adminToken);
  const userSubject = readSubject(config.userSubject);
  const adminSubject = readSubject(config.adminSubject);
  if (tokensEqual(userToken, adminToken)) {
    throw new Error("control-plane fixture tokens must be distinct");
  }

  const auditRecords = [];
  const effects = new Map();
  const promotions = new Map();
  let nextPromotionId = 1;

  return Object.freeze({
    async persistAgentEnvironmentIssue(input) {
      const report = readAgentEnvironmentIssueInput(input, assignmentId);
      const completedAt = new Date().toISOString();
      const auditRecordId = createOpaqueId("audit");
      appendAudit({
        action: "report",
        actor: userSubject,
        auditRecordId,
        category: "agent",
        completedAt,
        correlationId: `agent-env-${input.idempotencyKey}`,
        details: report,
        idempotencyKey: input.idempotencyKey
      });
      return {
        body: {
          receipt: {
            assignmentId,
            auditRecordId,
            completedAt,
            idempotencyKey: input.idempotencyKey,
            operation: "agent-environment-issue",
            outcome: "applied"
          }
        },
        status: 201
      };
    },
    async handle(request, response, url) {
      const requestMatch =
        /^\/api\/v1\/assignments\/([^/]+)\/output-promotions$/u.exec(
          url.pathname
        );
      const decisionMatch =
        /^\/api\/v1\/assignments\/([^/]+)\/output-promotions\/([^/]+)\/decision$/u.exec(
          url.pathname
        );
      const auditMatch =
        /^\/api\/v1\/assignments\/([^/]+)\/audit\/query$/u.exec(url.pathname);
      if (!requestMatch && !decisionMatch && !auditMatch) return false;

      try {
        if (url.search !== "" || request.method !== "POST") {
          throw new FixtureHttpError(400, "invalid_control_plane_request");
        }
        if (requestMatch) {
          requireBearer(request, userToken);
          requireAssignment(requestMatch[1], assignmentId);
          const idempotencyKey = readIdempotencyKey(request);
          const input = readPromotionRequest(
            await readJsonBody(request),
            assignmentId,
            assignmentVersion,
            idempotencyKey
          );
          const result = requestPromotion(input);
          sendJson(response, result.replayed ? 200 : 201, result.body);
          return true;
        }
        if (decisionMatch) {
          requireBearer(request, adminToken);
          requireAssignment(decisionMatch[1], assignmentId);
          const idempotencyKey = readIdempotencyKey(request);
          const input = readPromotionDecision(
            await readJsonBody(request),
            assignmentId,
            decisionMatch[2],
            idempotencyKey
          );
          sendJson(response, 200, decidePromotion(input).body);
          return true;
        }

        requireBearer(request, adminToken);
        requireAssignment(auditMatch[1], assignmentId);
        const query = readAuditQuery(await readJsonBody(request), assignmentId);
        sendJson(response, 200, queryAudit(query));
        return true;
      } catch (error) {
        const status = error instanceof FixtureHttpError ? error.status : 500;
        const code =
          error instanceof FixtureHttpError
            ? error.code
            : "control_plane_fixture_failed";
        sendJson(response, status, { error: code });
        return true;
      }
    }
  });

  function requestPromotion(input) {
    const operation = "output-promotion-request";
    const fingerprint = fingerprintOf({
      assignmentId,
      contentSha256: input.contentSha256,
      expectedAssignmentVersion: input.expectedAssignmentVersion,
      outputPath: input.outputPath
    });
    const replay = replayEffect(operation, input.idempotencyKey, fingerprint);
    if (replay) return replay;
    requireEffectCapacity(effects);
    if (promotions.size >= maximumPromotions) {
      throw new FixtureHttpError(503, "promotion_capacity_exceeded");
    }

    const completedAt = new Date().toISOString();
    const auditRecordId = createOpaqueId("audit");
    const promotion = {
      assignmentId,
      auditRecordId,
      contentSha256: input.contentSha256,
      id: `promotion-${nextPromotionId}`,
      outputPath: input.outputPath,
      requestedAt: completedAt,
      requestedBySubject: userSubject,
      status: "requested",
      updatedAt: completedAt,
      version: 1
    };
    nextPromotionId += 1;
    promotions.set(promotion.id, structuredClone(promotion));
    const body = effectResult(
      promotion,
      operation,
      input.idempotencyKey,
      fingerprint,
      auditRecordId,
      completedAt,
      "applied"
    );
    storeEffect(operation, input.idempotencyKey, fingerprint, body);
    appendAudit({
      action: "request",
      actor: userSubject,
      auditRecordId,
      completedAt,
      correlationId: input.correlation.correlationId,
      idempotencyKey: input.idempotencyKey
    });
    return { body, replayed: false };
  }

  function decidePromotion(input) {
    const operation = "output-promotion-decision";
    const fingerprint = fingerprintOf({
      assignmentId,
      decision: input.decision,
      expectedVersion: input.expectedVersion,
      promotionId: input.promotionId
    });
    const replay = replayEffect(operation, input.idempotencyKey, fingerprint);
    if (replay) return replay;
    requireEffectCapacity(effects);

    const current = promotions.get(input.promotionId);
    if (!current) throw new FixtureHttpError(404, "promotion_not_found");
    if (current.version !== input.expectedVersion) {
      throw new FixtureHttpError(409, "promotion_version_conflict");
    }
    if (current.status !== "requested") {
      throw new FixtureHttpError(409, "promotion_not_decidable");
    }

    const completedAt = new Date().toISOString();
    const auditRecordId = createOpaqueId("audit");
    const promotion = {
      ...current,
      auditRecordId,
      decidedBySubject: adminSubject,
      status: input.decision === "approve" ? "approved" : "rejected",
      updatedAt: completedAt,
      version: current.version + 1,
      ...(input.decision === "approve"
        ? {
            targetDatasetVersion: `fixture-promoted-${current.id}-v${current.version + 1}`
          }
        : {})
    };
    promotions.set(promotion.id, structuredClone(promotion));
    const body = effectResult(
      promotion,
      operation,
      input.idempotencyKey,
      fingerprint,
      auditRecordId,
      completedAt,
      "applied"
    );
    storeEffect(operation, input.idempotencyKey, fingerprint, body);
    appendAudit({
      action: input.decision,
      actor: adminSubject,
      auditRecordId,
      completedAt,
      correlationId: input.correlation.correlationId,
      idempotencyKey: input.idempotencyKey,
      datasetVersion: promotion.targetDatasetVersion
    });
    return { body, replayed: false };
  }

  function replayEffect(operation, idempotencyKey, fingerprint) {
    const existing = effects.get(effectKey(operation, idempotencyKey));
    if (!existing) return null;
    if (existing.fingerprint !== fingerprint) {
      throw new FixtureHttpError(409, "idempotency_key_conflict");
    }
    return {
      body: {
        promotion: structuredClone(existing.body.promotion),
        receipt: { ...existing.body.receipt, outcome: "replayed" }
      },
      replayed: true
    };
  }

  function storeEffect(operation, idempotencyKey, fingerprint, body) {
    effects.set(effectKey(operation, idempotencyKey), {
      body: structuredClone(body),
      fingerprint
    });
  }

  function appendAudit(input) {
    auditRecords.push({
      action: input.action,
      category: input.category ?? "output-promotion",
      correlation: {
        assignmentId,
        auditRecordId: input.auditRecordId,
        correlationId: input.correlationId,
        datasetId: "dataset-local-demo",
        datasetVersion: input.datasetVersion ?? "fixture-v1",
        edgeRequestId: createOpaqueId("edge"),
        idempotencyKey: input.idempotencyKey,
        occurredAt: input.completedAt,
        oidcSubject: input.actor
      },
      outcome: "succeeded",
      ...(input.details ? { details: structuredClone(input.details) } : {})
    });
  }

  function queryAudit(query) {
    const start = query.afterCursor ?? 0;
    const matches = auditRecords
      .map((record, index) => ({ index, record }))
      .filter(
        ({ index, record }) =>
          index >= start && query.categories.includes(record.category)
      );
    const selected = matches.slice(0, query.limit);
    const last = selected.at(-1);
    const hasMore = selected.length < matches.length;
    return {
      assignmentId,
      records: selected.map(({ record }) => structuredClone(record)),
      ...(hasMore && last ? { nextCursor: `cursor:${last.index + 1}` } : {})
    };
  }
}

function readPromotionRequest(
  value,
  assignmentId,
  assignmentVersion,
  idempotencyKey
) {
  const record = readExactRecord(value, [
    "assignmentId",
    "outputPath",
    "contentSha256",
    "expectedAssignmentVersion",
    "idempotencyKey",
    "correlation"
  ]);
  if (
    record.assignmentId !== assignmentId ||
    record.idempotencyKey !== idempotencyKey ||
    record.expectedAssignmentVersion !== assignmentVersion ||
    !isOutputPath(record.outputPath, assignmentId) ||
    !isSha256Digest(record.contentSha256)
  ) {
    throw new FixtureHttpError(409, "invalid_promotion_request");
  }
  return {
    ...record,
    correlation: readCorrelation(record.correlation)
  };
}

function readPromotionDecision(
  value,
  assignmentId,
  promotionId,
  idempotencyKey
) {
  const record = readExactRecord(value, [
    "assignmentId",
    "promotionId",
    "decision",
    "expectedVersion",
    "idempotencyKey",
    "correlation"
  ]);
  if (
    record.assignmentId !== assignmentId ||
    !isBoundedText(record.promotionId, 256) ||
    record.promotionId !== promotionId ||
    record.idempotencyKey !== idempotencyKey ||
    !["approve", "reject"].includes(record.decision) ||
    !Number.isSafeInteger(record.expectedVersion) ||
    record.expectedVersion < 1
  ) {
    throw new FixtureHttpError(400, "invalid_promotion_decision");
  }
  return {
    ...record,
    correlation: readCorrelation(record.correlation)
  };
}

function readAuditQuery(value, assignmentId) {
  const record = readRecord(value);
  const keys = Object.keys(record).sort().join(",");
  if (
    ![
      "assignmentId,categories,limit",
      "afterCursor,assignmentId,categories,limit"
    ].includes(keys) ||
    record.assignmentId !== assignmentId ||
    !Array.isArray(record.categories) ||
    record.categories.length < 1 ||
    record.categories.length > 256 ||
    new Set(record.categories).size !== record.categories.length ||
    record.categories.some((category) => !knownAuditCategories.has(category)) ||
    !Number.isSafeInteger(record.limit) ||
    record.limit < 1 ||
    record.limit > 256
  ) {
    throw new FixtureHttpError(400, "invalid_audit_query");
  }
  let afterCursor;
  if (record.afterCursor !== undefined) {
    if (typeof record.afterCursor !== "string") {
      throw new FixtureHttpError(400, "invalid_audit_query");
    }
    const match = /^cursor:(0|[1-9]\d{0,6})$/u.exec(record.afterCursor);
    if (!match) throw new FixtureHttpError(400, "invalid_audit_query");
    afterCursor = Number(match[1]);
  }
  return {
    afterCursor,
    categories: [...record.categories],
    limit: record.limit
  };
}

function readCorrelation(value) {
  const record = readRecord(value);
  const keys = Object.keys(record).sort().join(",");
  if (
    !["correlationId", "callerRequestId,correlationId"].includes(keys) ||
    !isBoundedText(record.correlationId, 256) ||
    (record.callerRequestId !== undefined &&
      !isBoundedText(record.callerRequestId, 256))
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

function effectResult(
  promotion,
  operation,
  idempotencyKey,
  requestFingerprint,
  auditRecordId,
  completedAt,
  outcome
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
      requestFingerprint
    }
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

function readExactRecord(value, keys) {
  const record = readRecord(value);
  if (Object.keys(record).sort().join(",") !== [...keys].sort().join(",")) {
    throw new FixtureHttpError(400, "invalid_control_plane_request");
  }
  return record;
}

function readRecord(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new FixtureHttpError(400, "invalid_control_plane_request");
  }
  return value;
}

function requireBearer(request, expected) {
  const authorization = request.headers.authorization ?? "";
  const match = /^Bearer ([A-Za-z0-9._~-]{1,256})$/u.exec(authorization);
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

function requireAssignment(actual, expected) {
  if (actual !== expected) {
    throw new FixtureHttpError(404, "assignment_not_found");
  }
}

function isOutputPath(value, assignmentId) {
  const prefix = `/workspace/outputs/${assignmentId}/`;
  return (
    isBoundedText(value, 2_048) &&
    value.startsWith(prefix) &&
    value !== prefix &&
    posix.normalize(value) === value &&
    !value.endsWith("/") &&
    !value.includes("//")
  );
}

function isSha256Digest(value) {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
}

function isBoundedText(value, maximumLength) {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > maximumLength ||
    value.trim() !== value
  ) {
    return false;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) return false;
  }
  return true;
}

function fingerprintOf(value) {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex")}`;
}

function effectKey(operation, idempotencyKey) {
  return `${operation}\0${idempotencyKey}`;
}

function requireEffectCapacity(effects) {
  if (effects.size >= maximumEffects) {
    throw new FixtureHttpError(503, "idempotency_capacity_exceeded");
  }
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
    throw new Error("invalid control-plane fixture assignment");
  }
  return value;
}

function readPositiveInteger(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("invalid control-plane fixture assignment version");
  }
  return value;
}

function readToken(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid control-plane fixture token");
  }
  return value;
}

function readSubject(value) {
  if (!isBoundedText(value, 256)) {
    throw new Error("invalid control-plane fixture subject");
  }
  return value;
}

function readAgentEnvironmentIssueInput(input, assignmentId) {
  if (
    !input ||
    input.assignmentId !== assignmentId ||
    typeof input.idempotencyKey !== "string" ||
    !input.report
  ) {
    throw new FixtureHttpError(400, "invalid_agent_environment_issue");
  }
  const report = input.report;
  const keys = [
    "adapterInstalled",
    "adapterRequiredVersion",
    "adapterTarget",
    "adapterVersion",
    "accountPresent",
    "apiEndpoint",
    "authenticated",
    "availabilityStatus",
    "cliInstalled",
    "cliPath",
    "cliVersion",
    "consentGiven",
    "networkApiStatus",
    "networkProxyConfigured",
    "networkProxyReachable",
    "networkRegistryReachable",
    "provider",
    "proxyUrl",
    "reasonCode",
    "registryEndpoint",
    "clientTimestamp"
  ];
  if (
    Object.keys(report).sort().join(",") !== [...keys].sort().join(",") ||
    report.consentGiven !== true ||
    !Number.isSafeInteger(report.clientTimestamp) ||
    report.clientTimestamp < 0
  ) {
    throw new FixtureHttpError(400, "invalid_agent_environment_issue");
  }
  for (const [key, value] of Object.entries(report)) {
    if (key === "clientTimestamp") continue;
    if (key.startsWith("networkProxy") || key === "networkRegistryReachable") {
      if (value !== null && typeof value !== "boolean") {
        throw new FixtureHttpError(400, "invalid_agent_environment_issue");
      }
      continue;
    }
    if (typeof value !== "string" && typeof value !== "boolean") {
      throw new FixtureHttpError(400, "invalid_agent_environment_issue");
    }
    if (typeof value === "string" && !isBoundedDiagnosticText(value, 2_048)) {
      throw new FixtureHttpError(400, "invalid_agent_environment_issue");
    }
  }
  return structuredClone(report);
}

function isBoundedDiagnosticText(value, maximumLength) {
  if (
    typeof value !== "string" ||
    value.length > maximumLength ||
    value.trim() !== value
  ) {
    return false;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) return false;
  }
  return true;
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
