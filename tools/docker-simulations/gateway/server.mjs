#!/usr/bin/env node
import { createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { URL } from "node:url";
import {
  createLegacyAssignmentWebSocketProxy,
  LegacyWebSocketProxyError
} from "./legacy-websocket-proxy.mjs";
import { createPreviewProxy } from "./preview-proxy.mjs";
import { createTuttidHttpProxy } from "./tuttid-http-proxy.mjs";
import {
  createGatewayUserAuthenticator,
  GatewayUserAuthError
} from "./user-auth.mjs";
import { createV1GatewayFixtures } from "./v1-fixtures.mjs";

const port = readPort(process.env.PORT ?? "8080");
const publicPort = readPort(process.env.PUBLIC_PORT ?? String(port));
const publicBaseUrl = readOptionalPublicBaseUrl(process.env.PUBLIC_BASE_URL);
const oidcIssuer = process.env.OIDC_ISSUER ?? "http://localhost:8081";
const oidcJwksUrl =
  process.env.OIDC_JWKS_URL ?? `${oidcIssuer}/.well-known/jwks.json`;
const oidcClientId = process.env.OIDC_CLIENT_ID ?? "tutti-enterprise-local";
const runnerdUrl = process.env.RUNNERD_URL ?? "http://localhost:8082";
const gitlabBrokerUrl =
  process.env.GITLAB_BROKER_URL ?? "http://localhost:8083";
const juicefsUrl = process.env.JUICEFS_URL ?? "http://localhost:9002";
const llmProxyUrl = process.env.LLM_PROXY_URL ?? "http://localhost:8085";
const previewUpstreamUrl = readOptionalInternalUrl(
  process.env.PREVIEW_UPSTREAM_URL
);
const previewRunnerUrl = readOptionalInternalUrl(
  process.env.PREVIEW_RUNNER_URL
);
const previewRunnerToken =
  process.env.PREVIEW_RUNNER_TOKEN === undefined
    ? null
    : readFixtureToken(process.env.PREVIEW_RUNNER_TOKEN);
if (previewUpstreamUrl && previewRunnerUrl) {
  throw new Error("Gateway preview must use either runner or legacy upstream");
}
if ((previewRunnerUrl === null) !== (previewRunnerToken === null)) {
  throw new Error("incomplete Gateway preview runner configuration");
}
const tuttidUrl = process.env.TUTTID_URL ?? "http://localhost:8086";
const fixtureBearerToken = readFixtureToken(
  process.env.FIXTURE_BEARER_TOKEN ?? "fixture"
);
const fixtureAdminBearerToken = readFixtureToken(
  process.env.FIXTURE_ADMIN_BEARER_TOKEN ?? "fixture-admin-token"
);
const gitlabBrokerToken = readFixtureToken(
  process.env.GITLAB_BROKER_TOKEN ?? "fixture-gitlab-broker-token"
);
const tuttidToken = readFixtureToken(
  process.env.TUTTID_TOKEN ?? "fixture-tuttid-token"
);
const tuttidProtocol = readTuttidProtocol(
  process.env.TUTTID_PROTOCOL ?? "fixture"
);
const terminalRunnerUrl = readOptionalInternalUrl(
  process.env.TERMINAL_RUNNER_URL
);
const terminalRunnerToken =
  process.env.TERMINAL_RUNNER_TOKEN === undefined
    ? null
    : readFixtureToken(process.env.TERMINAL_RUNNER_TOKEN);
if ((terminalRunnerUrl === null) !== (terminalRunnerToken === null)) {
  throw new Error("incomplete Gateway terminal runner configuration");
}
const assignmentSessionCookieName = "__Host-tutti-sandbox-session";
const assignmentSessionCookieSecret = readSessionCookieSecret(
  process.env.SESSION_COOKIE_SECRET ??
    "fixture-session-cookie-secret-at-least-32-bytes"
);
const controlPlaneUrl =
  process.env.CONTROL_PLANE_URL ?? "http://localhost:8087";
const controlPlaneToken = readFixtureToken(
  process.env.CONTROL_PLANE_TOKEN ?? "fixture-control-plane-token"
);
const ticketTtlMs = readTicketTtl(process.env.TICKET_TTL_MS ?? "30000");
const llmTokenSecret = readLlmTokenSecret(
  process.env.LLM_TOKEN_SECRET ?? "fixture-llm-token-secret-32-bytes"
);
const llmTokenTtlMs = readTicketTtl(process.env.LLM_TOKEN_TTL_MS ?? "30000");
const previewTicketTtlMs = readTicketTtl(
  process.env.PREVIEW_TICKET_TTL_MS ?? "30000"
);
const minimumClientVersion = readSemanticVersion(
  process.env.MINIMUM_CLIENT_VERSION ?? "0.0.0"
);
const assignmentOidcSubject = readOidcSubject(
  process.env.ASSIGNMENT_OIDC_SUBJECT ?? "intern-local"
);
const maximumRequestBodyBytes = 16 * 1024;
const maximumTickets = 1_024;
const maximumMergeRequestEffects = 1_024;
const allowedTicketRoutes = new Set(["events", "terminal"]);
const assignments = new Map([
  [
    "assignment-local-demo",
    {
      assignmentRoot: "/assignments/assignment-local-demo",
      capabilities: [
        "agent",
        "files",
        "git",
        "merge-request",
        "preview",
        "terminal"
      ],
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      oidcSubject: assignmentOidcSubject,
      workspaceId: "workspace-local-demo"
    }
  ]
]);
const mergeRequestEffects = new Map();
const mergeRequestByAssignment = new Map();
const userAuthenticator = createGatewayUserAuthenticator({
  audience: oidcClientId,
  cookieName: assignmentSessionCookieName,
  cookieSecret: assignmentSessionCookieSecret,
  fixtureToken: fixtureBearerToken,
  issuer: oidcIssuer,
  jwksUrl: oidcJwksUrl
});
const previewProxy =
  previewRunnerUrl || previewUpstreamUrl
    ? createPreviewProxy({
        assignmentId: "assignment-local-demo",
        publicBaseUrl: publicGatewayUrl(),
        ticketSecret:
          process.env.PREVIEW_TICKET_SECRET ?? assignmentSessionCookieSecret,
        ticketTtlMs: previewTicketTtlMs,
        upstreamBaseUrl: previewRunnerUrl ?? previewUpstreamUrl,
        ...(previewRunnerUrl
          ? {
              upstreamAuthorization: `Bearer ${previewRunnerToken}`,
              upstreamPathPrefix:
                "/assignments/assignment-local-demo/preview/ports"
            }
          : {})
      })
    : null;
const webSocketProxy = createLegacyAssignmentWebSocketProxy({
  hasAssignment: (assignmentId) => assignments.has(assignmentId),
  maximumTickets,
  ...(publicBaseUrl ? { publicBaseUrl } : {}),
  publicPort,
  ...(terminalRunnerUrl
    ? {
        terminalUpstreamBaseUrl: terminalRunnerUrl,
        terminalUpstreamProtocol: "runner",
        terminalUpstreamToken: terminalRunnerToken
      }
    : {}),
  ticketTtlMs,
  upstreamBaseUrl: tuttidUrl,
  upstreamProtocol: tuttidProtocol,
  upstreamToken: tuttidToken
});
const v1Fixtures = createV1GatewayFixtures({
  adminToken: fixtureAdminBearerToken,
  authorizeUser: (request, assignmentId) =>
    authenticateAssignmentUser(request, assignmentId, {
      allowCookie: false
    }),
  controlPlaneToken,
  controlPlaneUrl:
    process.env.CONTROL_PLANE_URL === undefined ? undefined : controlPlaneUrl,
  userToken: fixtureBearerToken,
  ...(tuttidProtocol === "daemon"
    ? {
        issueWebSocketTicket: (assignmentId, channel, scope) =>
          webSocketProxy.issueTicket(assignmentId, channel, scope)
      }
    : {})
});
const tuttidHttpProxy =
  tuttidProtocol === "daemon"
    ? createTuttidHttpProxy({
        assignmentId: "assignment-local-demo",
        authenticate: (request, assignmentId) =>
          authenticateAssignmentUser(request, assignmentId),
        ...(terminalRunnerUrl
          ? {
              terminalUpstreamBaseUrl: terminalRunnerUrl,
              terminalUpstreamToken: terminalRunnerToken
            }
          : {}),
        upstreamBaseUrl: tuttidUrl,
        upstreamToken: tuttidToken
      })
    : null;
function sendJson(response, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    ...extraHeaders,
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
    "Content-Type": "application/json"
  });
  response.end(data);
}

async function requireUserAuth(request, response, assignmentId) {
  try {
    await authenticateAssignmentUser(request, assignmentId, {
      allowCookie: false
    });
  } catch (error) {
    if (error instanceof GatewayUserAuthError) {
      sendJson(response, error.status, { error: error.code });
      return false;
    }
    sendJson(response, 503, { error: "identity_unavailable" });
    return false;
  }
  return true;
}

async function authenticateAssignmentUser(request, assignmentId, options) {
  const identity = await userAuthenticator.authenticate(
    request,
    assignmentId,
    options
  );
  const assignment = assignments.get(assignmentId);
  if (!assignment || identity.subject !== assignment.oidcSubject) {
    throw new GatewayUserAuthError(404, "assignment_not_found");
  }
  return identity;
}

async function resolveAuthenticatedAssignment(request) {
  const identity = await userAuthenticator.authenticate(request, "bootstrap", {
    allowCookie: false
  });
  const matches = [...assignments.entries()].filter(
    ([, assignment]) => assignment.oidcSubject === identity.subject
  );
  if (matches.length !== 1) {
    throw new GatewayUserAuthError(404, "assignment_not_found");
  }
  return matches[0];
}

async function readJsonBody(request) {
  if (
    !/^application\/json(?:\s*;|$)/iu.test(
      request.headers["content-type"] ?? ""
    )
  ) {
    throw new HttpError(415, "json_content_type_required");
  }
  const chunks = [];
  let bytes = 0;
  let tooLarge = false;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumRequestBodyBytes) {
      tooLarge = true;
    } else {
      chunks.push(chunk);
    }
  }
  if (tooLarge) throw new HttpError(413, "request_too_large");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

function readResolveInput(value) {
  const input = readRecord(value, "invalid_request");
  const keys = Object.keys(input);
  if (
    keys.some((key) => key !== "assignmentId") ||
    keys.length > 1 ||
    (input.assignmentId !== undefined &&
      (typeof input.assignmentId !== "string" || input.assignmentId === ""))
  ) {
    throw new HttpError(400, "invalid_request");
  }
  return input.assignmentId ?? "assignment-local-demo";
}

function readTicketInput(value) {
  const input = readRecord(value, "invalid_ticket_request");
  if (
    Object.keys(input).sort().join(",") !== "route" ||
    typeof input.route !== "string" ||
    !allowedTicketRoutes.has(input.route)
  ) {
    throw new HttpError(400, "invalid_ticket_request");
  }
  return input.route;
}

function readPreviewResolveInput(value) {
  const input = readRecord(value, "invalid_preview_request");
  const keys = Object.keys(input).sort().join(",");
  if (
    !["", "path", "path,port", "port"].includes(keys) ||
    typeof input.port !== "number" ||
    !Number.isSafeInteger(input.port) ||
    input.port < 1 ||
    input.port > 65_535 ||
    (input.path !== undefined && typeof input.path !== "string")
  ) {
    throw new HttpError(400, "invalid_preview_request");
  }
  return { path: input.path ?? "", port: input.port };
}

function readMergeRequestEnsureInput(
  value,
  expectedAssignmentId,
  expectedIdempotencyKey
) {
  const input = readRecord(value, "invalid_merge_request_intent");
  if (
    Object.keys(input).sort().join(",") !==
      "assignmentId,correlation,idempotencyKey" ||
    input.assignmentId !== expectedAssignmentId ||
    input.idempotencyKey !== expectedIdempotencyKey
  ) {
    throw new HttpError(400, "invalid_merge_request_intent");
  }
  const correlation = readRecord(
    input.correlation,
    "invalid_merge_request_intent"
  );
  const correlationKeys = Object.keys(correlation).sort().join(",");
  if (
    !["correlationId", "callerRequestId,correlationId"].includes(
      correlationKeys
    ) ||
    !isBoundedContractText(correlation.correlationId, 256) ||
    (correlation.callerRequestId !== undefined &&
      !isBoundedContractText(correlation.callerRequestId, 256))
  ) {
    throw new HttpError(400, "invalid_merge_request_intent");
  }
  return {
    correlationId: correlation.correlationId
  };
}

function readIdempotencyKey(request) {
  const value = request.headers["idempotency-key"];
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{16,128}$/u.test(value)) {
    throw new HttpError(400, "invalid_idempotency_key");
  }
  return value;
}

async function requestMergeRequestEnsure(assignmentId, idempotencyKey) {
  let upstream;
  try {
    upstream = await fetch(
      `${gitlabBrokerUrl}/assignments/${assignmentId}/git/mr/ensure`,
      {
        body: "{}",
        headers: {
          Authorization: `Bearer ${gitlabBrokerToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey
        },
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10_000)
      }
    );
  } catch {
    throw new HttpError(502, "gitlab_broker_unavailable");
  }
  const body = await readBoundedUpstreamJson(upstream);
  if (upstream.status === 409 && body.error === "idempotency_key_conflict") {
    throw new HttpError(409, "idempotency_key_conflict");
  }
  if (![200, 201].includes(upstream.status)) {
    throw new HttpError(502, "invalid_gitlab_broker_response");
  }
  return {
    body: normalizeMergeRequestEnsureResponse(
      body,
      assignmentId,
      idempotencyKey,
      upstream.status
    ),
    status: upstream.status
  };
}

function normalizeMergeRequestEnsureResponse(
  value,
  assignmentId,
  idempotencyKey,
  status
) {
  const response = readUpstreamRecord(value);
  requireExactUpstreamKeys(response, [
    "assignmentId",
    "mergeRequest",
    "receipt"
  ]);
  const mergeRequest = readUpstreamRecord(response.mergeRequest);
  requireExactUpstreamKeys(mergeRequest, [
    "id",
    "sourceBranch",
    "sourceRevision",
    "state",
    "targetBranch",
    "title",
    "version",
    "webUrl"
  ]);
  const receipt = readUpstreamRecord(response.receipt);
  requireExactUpstreamKeys(receipt, [
    "idempotencyKey",
    "outcome",
    "requestFingerprint"
  ]);
  const expectedOutcome = status === 201 ? "applied" : "replayed";
  if (
    response.assignmentId !== assignmentId ||
    mergeRequest.id !== 1 ||
    mergeRequest.sourceBranch !== `sandbox/intern-local/${assignmentId}` ||
    typeof mergeRequest.sourceRevision !== "string" ||
    !/^[0-9a-f]{40,64}$/u.test(mergeRequest.sourceRevision) ||
    mergeRequest.state !== "opened" ||
    mergeRequest.targetBranch !== "main" ||
    typeof mergeRequest.title !== "string" ||
    mergeRequest.title.length < 1 ||
    mergeRequest.title.length > 512 ||
    containsASCIIControlCharacter(mergeRequest.title) ||
    !Number.isSafeInteger(mergeRequest.version) ||
    mergeRequest.version < 1 ||
    !isSafeFixtureMergeRequestUrl(mergeRequest.webUrl) ||
    receipt.idempotencyKey !== idempotencyKey ||
    receipt.outcome !== expectedOutcome ||
    typeof receipt.requestFingerprint !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(receipt.requestFingerprint)
  ) {
    throw new HttpError(502, "invalid_gitlab_broker_response");
  }
  return {
    assignmentId,
    mergeRequest: {
      id: mergeRequest.id,
      sourceBranch: mergeRequest.sourceBranch,
      sourceRevision: mergeRequest.sourceRevision,
      state: mergeRequest.state,
      targetBranch: mergeRequest.targetBranch,
      title: mergeRequest.title,
      version: mergeRequest.version,
      webUrl: mergeRequest.webUrl
    },
    receipt: {
      idempotencyKey,
      outcome: receipt.outcome,
      requestFingerprint: receipt.requestFingerprint
    }
  };
}

function projectMergeRequestEnsureEffect(
  normalized,
  assignmentId,
  idempotencyKey,
  upstreamStatus
) {
  const existing = mergeRequestEffects.get(idempotencyKey);
  if (existing) {
    if (
      existing.receipt.requestFingerprint !==
      normalized.receipt.requestFingerprint
    ) {
      throw new HttpError(409, "idempotency_key_conflict");
    }
    return {
      body: {
        projection: structuredClone(existing.projection),
        receipt: { ...existing.receipt, outcome: "replayed" }
      },
      status: 200
    };
  }
  if (mergeRequestEffects.size >= maximumMergeRequestEffects) {
    throw new HttpError(503, "idempotency_capacity_exceeded");
  }

  const completedAt = new Date().toISOString();
  const auditRecordId = `audit-${randomBytes(16).toString("hex")}`;
  const mergeRequest = normalized.mergeRequest;
  const body = {
    projection: {
      assignmentId,
      auditRecordId,
      mergeRequestId: String(mergeRequest.id),
      sourceBranch: mergeRequest.sourceBranch,
      sourceRevision: mergeRequest.sourceRevision,
      status: "open",
      targetBranch: mergeRequest.targetBranch,
      title: mergeRequest.title,
      updatedAt: completedAt,
      url: `https://gitlab.example.test/tutti/sandbox/-/merge_requests/${mergeRequest.id}`
    },
    receipt: {
      assignmentId,
      auditRecordId,
      completedAt,
      idempotencyKey,
      operation: "merge-request-ensure",
      outcome: upstreamStatus === 201 ? "applied" : "replayed",
      requestFingerprint: normalized.receipt.requestFingerprint
    }
  };
  mergeRequestEffects.set(idempotencyKey, structuredClone(body));
  return { body, status: upstreamStatus };
}

function readUpstreamRecord(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new HttpError(502, "invalid_gitlab_broker_response");
  }
  return value;
}

function requireExactUpstreamKeys(record, keys) {
  if (Object.keys(record).sort().join(",") !== [...keys].sort().join(",")) {
    throw new HttpError(502, "invalid_gitlab_broker_response");
  }
}

function isSafeFixtureMergeRequestUrl(value) {
  if (typeof value !== "string" || value.length > 2_048) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(url.hostname) &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/sim-mr/1" &&
    url.search === "" &&
    url.hash === ""
  );
}

function containsASCIIControlCharacter(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

function isBoundedContractText(value, maximumLength) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximumLength &&
    value.trim() === value &&
    !containsASCIIControlCharacter(value)
  );
}

async function readBoundedUpstreamJson(response) {
  if (!response.body) {
    throw new HttpError(502, "invalid_gitlab_broker_response");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let byteLength = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    byteLength += value.byteLength;
    if (byteLength > maximumRequestBodyBytes) {
      await reader.cancel();
      throw new HttpError(502, "invalid_gitlab_broker_response");
    }
    chunks.push(Buffer.from(value));
  }
  const bytes = Buffer.concat(chunks, byteLength);
  try {
    return readRecord(
      JSON.parse(bytes.toString("utf8")),
      "invalid_gitlab_broker_response"
    );
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) {
      throw new HttpError(502, "invalid_gitlab_broker_response");
    }
    throw error;
  }
}

function issueLlmToken(assignmentId) {
  const now = Date.now();
  const claims = {
    assignmentId,
    audience: "tutti-sim-llm-proxy",
    expiresAt: now + llmTokenTtlMs,
    issuedAt: now,
    tokenId: randomBytes(16).toString("hex")
  };
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url"
  );
  const signature = createHmac("sha256", llmTokenSecret)
    .update(payload, "ascii")
    .digest("base64url");
  return { expiresAt: claims.expiresAt, token: `${payload}.${signature}` };
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { status: "ok", scope: "tutti-sim-gateway" });
      return;
    }

    if (
      request.method === "GET" &&
      url.pathname === "/.well-known/tutti-enterprise"
    ) {
      sendJson(response, 200, {
        authorizePath: "/oauth/authorize",
        gateway: publicGatewayUrl(),
        issuer: oidcIssuer,
        tokenPath: "/oauth/token"
      });
      return;
    }

    if (
      request.method === "GET" &&
      url.pathname === "/api/v1/desktop/bootstrap"
    ) {
      const [id, assignment] = await resolveAuthenticatedAssignment(request);
      sendJson(response, 200, projectRemoteBackendConfig(id, assignment));
      return;
    }

    if (
      request.method === "POST" &&
      url.pathname === "/api/v1/assignments/resolve"
    ) {
      const id = readResolveInput(await readJsonBody(request));
      if (!(await requireUserAuth(request, response, id))) return;
      const assignment = assignments.get(id);
      if (!assignment) throw new HttpError(404, "assignment_not_found");
      sendJson(response, 200, {
        apiBaseUrl: `${publicGatewayUrl()}/api/v1/assignments/${id}`,
        assignmentId: id,
        ...projectAssignmentMetadata(assignment),
        gatewayUrl: publicGatewayUrl()
      });
      return;
    }

    const assignmentMatch = /^\/api\/v1\/assignments\/([^/]+)\/?$/u.exec(
      url.pathname
    );
    if (request.method === "GET" && assignmentMatch) {
      const id = assignmentMatch[1];
      if (!(await requireUserAuth(request, response, id))) return;
      const assignment = assignments.get(id);
      if (!assignment) throw new HttpError(404, "assignment_not_found");
      sendJson(response, 200, {
        assignmentId: id,
        ...projectAssignmentMetadata(assignment),
        endpoints: {
          files: `${juicefsUrl}/assignments/${id}`,
          git: `${gitlabBrokerUrl}/assignments/${id}`,
          llm: `${llmProxyUrl}/assignments/${id}`,
          runner: `${runnerdUrl}/assignments/${id}`
        }
      });
      return;
    }

    const desktopSessionMatch =
      /^\/api\/v1\/assignments\/([^/]+)\/desktop-session$/u.exec(url.pathname);
    if (desktopSessionMatch) {
      const id = desktopSessionMatch[1];
      if (!assignments.has(id)) {
        throw new HttpError(404, "assignment_not_found");
      }
      if (request.method === "POST") {
        await authenticateAssignmentUser(request, id, { allowCookie: false });
        const cookie = await userAuthenticator.createSessionCookie(request, id);
        response.writeHead(204, {
          "Cache-Control": "no-store",
          "Set-Cookie": cookie
        });
        response.end();
        return;
      }
      if (request.method === "DELETE") {
        await authenticateAssignmentUser(request, id);
        previewProxy?.revoke();
        response.writeHead(204, {
          "Cache-Control": "no-store",
          "Set-Cookie": userAuthenticator.clearSessionCookie()
        });
        response.end();
        return;
      }
      throw new HttpError(405, "method_not_allowed");
    }

    const agentEnvironmentIssueMatch =
      /^\/api\/v1\/assignments\/([^/]+)\/diagnostics\/agent-env$/u.exec(
        url.pathname
      );
    if (agentEnvironmentIssueMatch) {
      const id = agentEnvironmentIssueMatch[1];
      if (!(await requireUserAuth(request, response, id))) return;
      if (request.method !== "POST" || url.search !== "") {
        throw new HttpError(405, "method_not_allowed");
      }
      if (typeof v1Fixtures.persistAgentEnvironmentIssue !== "function") {
        throw new HttpError(503, "control_plane_unavailable");
      }
      const idempotencyKey = `agent-${randomBytes(20).toString("hex")}`;
      const report = readAgentEnvironmentIssueInput(
        await readJsonBody(request)
      );
      const persisted = await v1Fixtures.persistAgentEnvironmentIssue({
        assignmentId: id,
        idempotencyKey,
        report
      });
      if (![200, 201].includes(persisted.status)) {
        throw new HttpError(502, "control_plane_unavailable");
      }
      sendJson(response, 201, {
        accepted: true,
        assignmentId: id,
        auditRecordId: persisted.body?.receipt?.auditRecordId ?? null,
        requestId: idempotencyKey
      });
      return;
    }

    if (
      tuttidHttpProxy &&
      (await tuttidHttpProxy.handle(request, response, url))
    ) {
      return;
    }

    const previewResolveMatch =
      /^\/api\/v1\/assignments\/([^/]+)\/preview-url$/u.exec(url.pathname);
    if (previewResolveMatch) {
      const id = previewResolveMatch[1];
      if (!(await requireUserAuth(request, response, id))) return;
      const assignment = assignments.get(id);
      if (!assignment || !assignment.capabilities.includes("preview")) {
        throw new HttpError(404, "preview_not_found");
      }
      if (request.method !== "POST") {
        throw new HttpError(405, "method_not_allowed");
      }
      if (!previewProxy || id !== "assignment-local-demo") {
        throw new HttpError(503, "preview_unavailable");
      }
      const input = readPreviewResolveInput(await readJsonBody(request));
      sendJson(response, 201, previewProxy.issueUrl(input));
      return;
    }

    if (previewProxy && (await previewProxy.handle(request, response, url))) {
      return;
    }

    if (await v1Fixtures.handle(request, response, url)) return;

    const ticketMatch = /^\/api\/v1\/assignments\/([^/]+)\/ws-ticket$/u.exec(
      url.pathname
    );
    if (request.method === "POST" && ticketMatch) {
      const id = ticketMatch[1];
      if (!(await requireUserAuth(request, response, id))) return;
      if (!assignments.has(id)) {
        throw new HttpError(404, "assignment_not_found");
      }
      const route = readTicketInput(await readJsonBody(request));
      const { expiresAt, ticket, websocketUrl } = webSocketProxy.issueTicket(
        id,
        route
      );
      sendJson(response, 201, {
        expiresAt: new Date(expiresAt).toISOString(),
        ticket,
        websocketUrl
      });
      return;
    }

    const mergeRequestEnsureMatch =
      /^\/api\/v1\/assignments\/([^/]+)\/merge-request\/ensure$/u.exec(
        url.pathname
      );
    if (request.method === "POST" && mergeRequestEnsureMatch) {
      const id = mergeRequestEnsureMatch[1];
      if (!(await requireUserAuth(request, response, id))) return;
      const assignment = assignments.get(id);
      if (!assignment || !assignment.capabilities.includes("merge-request")) {
        throw new HttpError(404, "assignment_not_found");
      }
      if (url.search !== "") {
        throw new HttpError(400, "invalid_query");
      }
      const idempotencyKey = readIdempotencyKey(request);
      const mergeRequestInput = readMergeRequestEnsureInput(
        await readJsonBody(request),
        id,
        idempotencyKey
      );
      const ensured = await requestMergeRequestEnsure(id, idempotencyKey);
      if (typeof v1Fixtures.persistMergeRequest === "function") {
        let persisted;
        try {
          persisted = await v1Fixtures.persistMergeRequest({
            assignmentId: id,
            correlationId: mergeRequestInput.correlationId,
            idempotencyKey,
            normalized: ensured.body
          });
        } catch {
          throw new HttpError(502, "control_plane_unavailable");
        }
        if (![200, 201, 409].includes(persisted.status)) {
          throw new HttpError(502, "invalid_control_plane_response");
        }
        if (persisted.body?.projection) {
          mergeRequestByAssignment.set(id, persisted.body.projection);
        }
        sendJson(response, persisted.status, persisted.body);
        return;
      }
      const projected = projectMergeRequestEnsureEffect(
        ensured.body,
        id,
        idempotencyKey,
        ensured.status
      );
      mergeRequestByAssignment.set(id, projected.body.projection);
      sendJson(response, projected.status, projected.body);
      return;
    }

    const mergeRequestStatusMatch =
      /^\/api\/v1\/assignments\/([^/]+)\/merge-request\/status$/u.exec(
        url.pathname
      );
    if (mergeRequestStatusMatch) {
      const id = mergeRequestStatusMatch[1];
      if (!(await requireUserAuth(request, response, id))) return;
      if (request.method !== "GET" || url.search !== "") {
        throw new HttpError(405, "method_not_allowed");
      }
      if (!assignments.get(id)?.capabilities.includes("merge-request")) {
        throw new HttpError(404, "assignment_not_found");
      }
      sendJson(
        response,
        200,
        mergeRequestByAssignment.get(id) ?? {
          assignmentId: id,
          status: "unavailable"
        }
      );
      return;
    }

    const llmTokenMatch = /^\/api\/v1\/assignments\/([^/]+)\/llm-token$/u.exec(
      url.pathname
    );
    if (request.method === "POST" && llmTokenMatch) {
      const id = llmTokenMatch[1];
      if (!(await requireUserAuth(request, response, id))) return;
      if (!assignments.has(id)) {
        throw new HttpError(404, "assignment_not_found");
      }
      const input = readRecord(
        await readJsonBody(request),
        "invalid_llm_token_request"
      );
      if (Object.keys(input).length !== 0) {
        throw new HttpError(400, "invalid_llm_token_request");
      }
      const { expiresAt, token } = issueLlmToken(id);
      sendJson(response, 201, {
        expiresAt: new Date(expiresAt).toISOString(),
        token,
        tokenType: "Bearer"
      });
      return;
    }

    sendJson(response, 404, { error: "not_found" });
  } catch (error) {
    const expectedError =
      error instanceof HttpError ||
      error instanceof LegacyWebSocketProxyError ||
      error instanceof GatewayUserAuthError;
    const status = expectedError ? error.status : 500;
    const code = expectedError ? error.code : "gateway_failed";
    sendJson(response, status, { error: code });
  }
});

server.on("upgrade", (request, socket, head) => {
  if (previewProxy?.handleUpgrade(request, socket, head)) return;
  webSocketProxy.handleUpgrade(request, socket, head);
});

server.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`[sim-gateway] listening on ${port}`);
});

function readRecord(value, code) {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new HttpError(400, code);
  }
  return value;
}

function readAgentEnvironmentIssueInput(value) {
  const record = readRecord(value, "invalid_agent_environment_issue");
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
  if (Object.keys(record).sort().join(",") !== [...keys].sort().join(",")) {
    throw new HttpError(400, "invalid_agent_environment_issue");
  }
  const booleanKeys = [
    "adapterInstalled",
    "accountPresent",
    "authenticated",
    "cliInstalled",
    "consentGiven"
  ];
  if (
    booleanKeys.some((key) => typeof record[key] !== "boolean") ||
    record.consentGiven !== true ||
    ![
      "networkProxyConfigured",
      "networkProxyReachable",
      "networkRegistryReachable"
    ].every(
      (key) => record[key] === null || typeof record[key] === "boolean"
    ) ||
    !Number.isSafeInteger(record.clientTimestamp) ||
    record.clientTimestamp < 0
  ) {
    throw new HttpError(400, "invalid_agent_environment_issue");
  }
  for (const key of keys) {
    if (
      key === "adapterInstalled" ||
      key === "accountPresent" ||
      key === "authenticated" ||
      key === "cliInstalled" ||
      key === "consentGiven"
    ) {
      continue;
    }
    if (
      key === "clientTimestamp" ||
      key.startsWith("networkProxy") ||
      key === "networkRegistryReachable"
    ) {
      continue;
    }
    if (
      typeof record[key] !== "string" ||
      record[key].length > (key === "cliPath" ? 2_048 : 1_024) ||
      record[key].includes("\u0000")
    ) {
      throw new HttpError(400, "invalid_agent_environment_issue");
    }
  }
  return record;
}

function readFixtureToken(value) {
  if (!/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid Gateway fixture token");
  }
  return value;
}

function readPort(value) {
  if (!/^\d{1,5}$/u.test(value)) throw new Error("invalid Gateway port");
  const parsed = Number(value);
  if (parsed < 1 || parsed > 65_535) throw new Error("invalid Gateway port");
  return parsed;
}

function readTicketTtl(value) {
  if (!/^\d{2,5}$/u.test(value)) throw new Error("invalid ticket TTL");
  const parsed = Number(value);
  if (parsed < 100 || parsed > 60_000) throw new Error("invalid ticket TTL");
  return parsed;
}

function readLlmTokenSecret(value) {
  if (!/^[A-Za-z0-9._~-]{32,128}$/u.test(value)) {
    throw new Error("invalid LLM token fixture secret");
  }
  return value;
}

function readOptionalPublicBaseUrl(value) {
  if (value === undefined || value === "") return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid Gateway public base URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !url.hostname
  ) {
    throw new Error("invalid Gateway public base URL");
  }
  url.pathname = url.pathname.replace(/\/+$/u, "");
  return url.toString().replace(/\/$/u, "");
}

function readOptionalInternalUrl(value) {
  if (value === undefined || value === "") return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid Gateway internal service URL");
  }
  if (
    url.protocol !== "http:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    !url.hostname ||
    !url.port
  ) {
    throw new Error("invalid Gateway internal service URL");
  }
  return url.toString();
}

function publicGatewayUrl() {
  return publicBaseUrl ?? `http://127.0.0.1:${publicPort}`;
}

function projectRemoteBackendConfig(id, assignment) {
  const gatewayUrl = publicGatewayUrl();
  const encodedId = encodeURIComponent(id);
  const apiBaseUrl = `${gatewayUrl}/api/v1/assignments/${encodedId}`;
  return {
    apiBaseUrl,
    assignmentId: id,
    capabilities: [...assignment.capabilities],
    minimumClientVersion,
    previewBaseUrl: `${gatewayUrl}/preview/${encodedId}/`,
    schemaVersion: 1,
    watermarkText: `Tutti Enterprise Sandbox · ${id}`,
    wsTicketUrl: `${apiBaseUrl}/ws-ticket-v1`
  };
}

function projectAssignmentMetadata(assignment) {
  return {
    assignmentRoot: assignment.assignmentRoot,
    capabilities: [...assignment.capabilities],
    expiresAt: assignment.expiresAt,
    workspaceId: assignment.workspaceId
  };
}

function readSemanticVersion(value) {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u.test(
      value
    )
  ) {
    throw new Error("invalid Gateway minimum client version");
  }
  return value;
}

function readOidcSubject(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:@~-]{1,256}$/u.test(value)) {
    throw new Error("invalid Gateway assignment OIDC subject");
  }
  return value;
}

function readTuttidProtocol(value) {
  if (!["daemon", "fixture"].includes(value)) {
    throw new Error("invalid Gateway tuttid protocol");
  }
  return value;
}

function readSessionCookieSecret(value) {
  if (typeof value !== "string" || value.length < 32 || value.length > 256) {
    throw new Error("invalid Gateway session cookie secret");
  }
  return value;
}

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
