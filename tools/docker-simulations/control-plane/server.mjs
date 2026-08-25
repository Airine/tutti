#!/usr/bin/env node
import { createServer } from "node:http";
import { ControlPlaneError, readIdempotencyKey } from "./contracts.mjs";
import { createControlPlaneStore } from "./store.mjs";

const port = readPort(process.env.PORT ?? "8087");
const databasePath = process.env.DATABASE_PATH ?? "/data/control-plane.sqlite";
const serviceToken = readToken(
  process.env.CONTROL_PLANE_TOKEN ?? "fixture-control-plane-token",
);
const userSubject = readText(
  process.env.USER_SUBJECT ?? "intern-local",
  "user subject",
);
const adminSubject = readText(
  process.env.ADMIN_SUBJECT ?? "manager-local",
  "admin subject",
);
const maximumRequestBodyBytes = 16 * 1024;
const store = createControlPlaneStore({
  adminSubject,
  databasePath,
  serviceToken,
  userSubject,
});

const server = createServer((request, response) => {
  void handleRequest(request, response).catch((error) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const status = error instanceof ControlPlaneError ? error.status : 500;
    const code =
      error instanceof ControlPlaneError ? error.code : "control_plane_failed";
    sendJson(response, status, { error: code });
  });
});

async function handleRequest(request, response) {
  if (request.method === "GET" && request.url === "/health") {
    sendJson(response, 200, {
      scope: "tutti-sim-control-plane",
      status: "ok",
    });
    return;
  }
  const matches = classifyRoute(request.url ?? "");
  if (!matches) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.search !== "" || request.method !== "POST") {
    throw new ControlPlaneError(400, "invalid_control_plane_request");
  }
  const actor = store.requireInternalActor(request, matches.role);
  const body = await readJsonBody(request);
  if (matches.kind === "audit") {
    sendJson(response, 200, store.queryAudit(matches.assignmentId, body));
    return;
  }
  const idempotencyKey = readIdempotencyKey(request);
  const result = dispatchMutation(matches, body, idempotencyKey, actor);
  const status =
    matches.kind === "decision" ? 200 : result.replayed ? 200 : 201;
  sendJson(response, status, result.body);
}

function dispatchMutation(matches, body, idempotencyKey, actor) {
  if (matches.kind === "lifecycle") {
    return store.applyLifecycle(
      matches.assignmentId,
      body,
      idempotencyKey,
      actor,
    );
  }
  if (matches.kind === "promotion") {
    return store.requestPromotion(
      matches.assignmentId,
      body,
      idempotencyKey,
      actor,
    );
  }
  if (matches.kind === "decision") {
    return store.decidePromotion(
      matches.assignmentId,
      matches.promotionId,
      body,
      idempotencyKey,
      actor,
    );
  }
  if (matches.kind === "agent-environment-issue") {
    return store.recordAgentEnvironmentIssue(
      matches.assignmentId,
      body,
      idempotencyKey,
      actor,
    );
  }
  return store.ensureMergeRequest(
    matches.assignmentId,
    body,
    idempotencyKey,
    actor,
  );
}

function classifyRoute(pathname) {
  const lifecycle = /^\/internal\/v1\/assignments\/([^/]+)\/lifecycle$/u.exec(
    pathname,
  );
  if (lifecycle) {
    return { assignmentId: lifecycle[1], kind: "lifecycle", role: "user" };
  }
  const promotion =
    /^\/internal\/v1\/assignments\/([^/]+)\/output-promotions$/u.exec(pathname);
  if (promotion) {
    return { assignmentId: promotion[1], kind: "promotion", role: "user" };
  }
  const decision =
    /^\/internal\/v1\/assignments\/([^/]+)\/output-promotions\/([^/]+)\/decision$/u.exec(
      pathname,
    );
  if (decision) {
    return {
      assignmentId: decision[1],
      kind: "decision",
      promotionId: decision[2],
      role: "admin",
    };
  }
  const mergeRequest =
    /^\/internal\/v1\/assignments\/([^/]+)\/merge-request\/ensure$/u.exec(
      pathname,
    );
  if (mergeRequest) {
    return {
      assignmentId: mergeRequest[1],
      kind: "merge-request",
      role: "user",
    };
  }
  const agentEnvironmentIssue =
    /^\/internal\/v1\/assignments\/([^/]+)\/diagnostics\/agent-env$/u.exec(
      pathname,
    );
  if (agentEnvironmentIssue) {
    return {
      assignmentId: agentEnvironmentIssue[1],
      kind: "agent-environment-issue",
      role: "user",
    };
  }
  const audit = /^\/internal\/v1\/assignments\/([^/]+)\/audit\/query$/u.exec(
    pathname,
  );
  if (audit) {
    return { assignmentId: audit[1], kind: "audit", role: "admin" };
  }
  return null;
}

async function readJsonBody(request) {
  if (
    !/^application\/json(?:\s*;|$)/iu.test(
      request.headers["content-type"] ?? "",
    )
  ) {
    throw new ControlPlaneError(415, "json_content_type_required");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumRequestBodyBytes) {
      throw new ControlPlaneError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ControlPlaneError(400, "invalid_json");
  }
}

function readToken(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid control-plane token");
  }
  return value;
}

function readText(value, label) {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 256 ||
    value.trim() !== value ||
    [...value].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 0x1f || codePoint === 0x7f;
    })
  ) {
    throw new Error(`invalid ${label}`);
  }
  return value;
}

function readPort(value) {
  if (!/^\d{1,5}$/u.test(value)) throw new Error("invalid control-plane port");
  const parsed = Number(value);
  if (parsed < 1 || parsed > 65_535) {
    throw new Error("invalid control-plane port");
  }
  return parsed;
}

function sendJson(response, status, body) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
    "Content-Type": "application/json",
  });
  response.end(data);
}

server.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`[sim-control-plane] listening on ${port}`);
});
