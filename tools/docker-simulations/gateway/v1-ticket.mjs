import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const maximumRequestBodyBytes = 16 * 1024;
const maximumEffects = 1_024;
const ticketLifetimeMs = 30_000;
const channels = new Set(["events", "terminal"]);

export function createV1TicketFixture(config) {
  const assignmentId = readIdentifier(config.assignmentId);
  const bearerToken = readToken(config.bearerToken);
  const policyVersion = readPositiveInteger(config.policyVersion);
  const issueWebSocketTicket =
    typeof config.issueWebSocketTicket === "function"
      ? config.issueWebSocketTicket
      : null;
  const authorize =
    typeof config.authorize === "function" ? config.authorize : null;
  const effects = new Map();

  return Object.freeze({
    async handle(request, response, url) {
      const match = /^\/api\/v1\/assignments\/([^/]+)\/ws-ticket-v1$/u.exec(
        url.pathname
      );
      if (!match) return false;
      try {
        if (request.method !== "POST" || url.search !== "") {
          throw new FixtureHttpError(400, "invalid_ticket_request");
        }
        if (match[1] !== assignmentId) {
          throw new FixtureHttpError(404, "assignment_not_found");
        }
        if (authorize) {
          await authorize(request, assignmentId);
        } else {
          requireBearer(request, bearerToken);
        }
        const idempotencyKey = readIdempotencyKey(request);
        const input = readTicketRequest(
          await readJsonBody(request),
          assignmentId,
          idempotencyKey
        );
        const result = issueTicket(input);
        sendJson(response, result.replayed ? 200 : 201, result.body);
      } catch (error) {
        const expectedError =
          error instanceof FixtureHttpError || isBoundedHttpError(error);
        const status = expectedError ? error.status : 500;
        const code = expectedError ? error.code : "ticket_fixture_failed";
        sendJson(response, status, { error: code });
      }
      return true;
    }
  });

  function issueTicket(input) {
    const fingerprint = fingerprintOf({
      afterSeq: input.afterSeq ?? null,
      assignmentId,
      channel: input.channel,
      sessionId: input.sessionId ?? null
    });
    const existing = effects.get(input.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new FixtureHttpError(409, "idempotency_key_conflict");
      }
      return {
        body: {
          receipt: { ...existing.body.receipt, outcome: "replayed" },
          ticket: { ...existing.body.ticket, outcome: "replayed" }
        },
        replayed: true
      };
    }
    if (effects.size >= maximumEffects) {
      throw new FixtureHttpError(503, "idempotency_capacity_exceeded");
    }
    const issuedAt = new Date();
    const issued = issueWebSocketTicket?.(assignmentId, input.channel, {
      ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId })
    });
    const expiresAt = issued
      ? normalizeIssuedTicketExpiry(issued.expiresAt, issuedAt)
      : new Date(issuedAt.getTime() + ticketLifetimeMs);
    const auditRecordId = createOpaqueId("audit");
    const ticketId = issued
      ? normalizeIssuedTicketText(issued.ticket, "ticket")
      : createOpaqueId("ticket");
    const ticketUrl = issued
      ? normalizeIssuedTicketUrl(issued.websocketUrl)
      : `wss://gateway.example.test/ws/${assignmentId}/${input.channel}?ticket=${ticketId}`;
    const body = {
      receipt: {
        assignmentId,
        auditRecordId,
        completedAt: issuedAt.toISOString(),
        idempotencyKey: input.idempotencyKey,
        operation: "websocket-ticket",
        outcome: "applied",
        requestFingerprint: fingerprint
      },
      ticket: {
        assignmentId,
        auditRecordId,
        channel: input.channel,
        expiresAt: expiresAt.toISOString(),
        issuedAt: issuedAt.toISOString(),
        outcome: "issued",
        policyVersion,
        ticketId,
        url: ticketUrl,
        ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId })
      }
    };
    effects.set(input.idempotencyKey, {
      body: structuredClone(body),
      fingerprint
    });
    return { body, replayed: false };
  }
}

function isBoundedHttpError(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    Number.isSafeInteger(value.status) &&
    value.status >= 400 &&
    value.status <= 599 &&
    typeof value.code === "string" &&
    /^[a-z][a-z0-9_]{0,63}$/u.test(value.code)
  );
}

function normalizeIssuedTicketExpiry(value, issuedAt) {
  const expiresAt = new Date(value);
  if (
    !Number.isFinite(expiresAt.getTime()) ||
    expiresAt.getTime() <= issuedAt.getTime() ||
    expiresAt.getTime() - issuedAt.getTime() > 60_000
  ) {
    throw new FixtureHttpError(502, "invalid_ticket_issuer_response");
  }
  return expiresAt;
}

function normalizeIssuedTicketText(value, field) {
  if (!isText(value, 256)) {
    throw new FixtureHttpError(502, `invalid_ticket_issuer_${field}`);
  }
  return value;
}

function normalizeIssuedTicketUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new FixtureHttpError(502, "invalid_ticket_issuer_url");
  }
  if (
    !["ws:", "wss:"].includes(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== ""
  ) {
    throw new FixtureHttpError(502, "invalid_ticket_issuer_url");
  }
  return url.toString();
}

function readTicketRequest(value, assignmentId, idempotencyKey) {
  const record = readRecord(value);
  const keys = Object.keys(record).sort().join(",");
  if (
    ![
      "assignmentId,channel,correlation,idempotencyKey",
      "afterSeq,assignmentId,channel,correlation,idempotencyKey",
      "assignmentId,channel,correlation,idempotencyKey,sessionId",
      "afterSeq,assignmentId,channel,correlation,idempotencyKey,sessionId"
    ].includes(keys) ||
    record.assignmentId !== assignmentId ||
    record.idempotencyKey !== idempotencyKey ||
    !channels.has(record.channel)
  ) {
    throw new FixtureHttpError(400, "invalid_ticket_request");
  }
  const hasSession = record.sessionId !== undefined;
  if ((record.channel === "terminal") !== hasSession) {
    throw new FixtureHttpError(400, "invalid_ticket_session_scope");
  }
  if (
    (hasSession && !isText(record.sessionId, 256)) ||
    (record.afterSeq !== undefined &&
      (!Number.isSafeInteger(record.afterSeq) || record.afterSeq < 0))
  ) {
    throw new FixtureHttpError(400, "invalid_ticket_request");
  }
  return {
    afterSeq: record.afterSeq,
    channel: record.channel,
    correlation: readCorrelation(record.correlation),
    idempotencyKey,
    ...(hasSession ? { sessionId: record.sessionId } : {})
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
  return record;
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
    throw new FixtureHttpError(400, "invalid_ticket_request");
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
    throw new Error("invalid ticket fixture assignment");
  }
  return value;
}

function readPositiveInteger(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("invalid ticket fixture policy version");
  }
  return value;
}

function readToken(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid ticket fixture token");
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
