import { createHash, timingSafeEqual } from "node:crypto";

const maximumRequestBodyBytes = 16 * 1024;

export function createControlPlaneHttpFixtures(config) {
  const baseUrl = normalizeBaseUrl(config.controlPlaneUrl);
  const serviceToken = readToken(config.controlPlaneToken);
  const userToken = readToken(config.userToken);
  const adminToken = readToken(config.adminToken);
  const userSubject = readText(config.userSubject ?? "intern-local");
  const adminSubject = readText(config.adminSubject ?? "manager-local");

  return Object.freeze({
    async handle(request, response, url) {
      const route = classifyRoute(url.pathname);
      if (!route) return false;
      try {
        const actor = authorizeGatewayRequest(request, route.role);
        if (request.method !== "POST" || url.search !== "") {
          throw new ControlPlaneClientError(
            400,
            "invalid_control_plane_request",
          );
        }
        const body = await readJsonBody(request);
        const idempotencyKey = route.mutating
          ? readIdempotencyKey(request)
          : undefined;
        const upstream = await fetch(new URL(route.internalPath, baseUrl), {
          body: JSON.stringify(body),
          headers: {
            Authorization: `Bearer ${serviceToken}`,
            "Content-Type": "application/json",
            "X-Actor-Subject": actor,
            ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
          },
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        });
        const upstreamBody = await readBoundedJson(upstream);
        sendJson(response, upstream.status, upstreamBody);
      } catch (error) {
        const status =
          error instanceof ControlPlaneClientError ? error.status : 502;
        const code =
          error instanceof ControlPlaneClientError
            ? error.code
            : "control_plane_unavailable";
        sendJson(response, status, { error: code });
      }
      return true;
    },
    async persistMergeRequest({
      assignmentId,
      correlationId,
      idempotencyKey,
      normalized,
    }) {
      const response = await fetch(
        new URL(
          `/internal/v1/assignments/${assignmentId}/merge-request/ensure`,
          baseUrl,
        ),
        {
          body: JSON.stringify({
            assignmentId,
            correlation: {
              correlationId: correlationId ?? `mr-${idempotencyKey}`,
            },
            idempotencyKey,
            mergeRequest: normalized.mergeRequest,
            requestFingerprint: normalized.receipt.requestFingerprint,
          }),
          headers: {
            Authorization: `Bearer ${serviceToken}`,
            "Content-Type": "application/json",
            "X-Actor-Subject": userSubject,
            "Idempotency-Key": idempotencyKey,
          },
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        },
      );
      return {
        body: await readBoundedJson(response),
        status: response.status,
      };
    },
    async persistAgentEnvironmentIssue({
      assignmentId,
      idempotencyKey,
      report,
    }) {
      const response = await fetch(
        new URL(
          `/internal/v1/assignments/${assignmentId}/diagnostics/agent-env`,
          baseUrl,
        ),
        {
          body: JSON.stringify({ assignmentId, idempotencyKey, report }),
          headers: {
            Authorization: `Bearer ${serviceToken}`,
            "Content-Type": "application/json",
            "X-Actor-Subject": userSubject,
            "Idempotency-Key": idempotencyKey,
          },
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        },
      );
      return {
        body: await readBoundedJson(response),
        status: response.status,
      };
    },
  });

  function authorizeGatewayRequest(request, role) {
    const match = /^Bearer ([A-Za-z0-9._~-]{1,256})$/u.exec(
      request.headers.authorization ?? "",
    );
    if (!match) {
      throw new ControlPlaneClientError(401, "missing_bearer_token");
    }
    const expectedToken = role === "admin" ? adminToken : userToken;
    if (!tokensEqual(match[1], expectedToken)) {
      throw new ControlPlaneClientError(403, "forbidden");
    }
    return role === "admin" ? adminSubject : userSubject;
  }
}

function classifyRoute(pathname) {
  const lifecycle = /^\/api\/v1\/assignments\/([^/]+)\/lifecycle$/u.exec(
    pathname,
  );
  if (lifecycle) {
    return {
      internalPath: `/internal/v1/assignments/${lifecycle[1]}/lifecycle`,
      mutating: true,
      role: "user",
    };
  }
  const request = /^\/api\/v1\/assignments\/([^/]+)\/output-promotions$/u.exec(
    pathname,
  );
  if (request) {
    return {
      internalPath: `/internal/v1/assignments/${request[1]}/output-promotions`,
      mutating: true,
      role: "user",
    };
  }
  const decision =
    /^\/api\/v1\/assignments\/([^/]+)\/output-promotions\/([^/]+)\/decision$/u.exec(
      pathname,
    );
  if (decision) {
    return {
      internalPath: `/internal/v1/assignments/${decision[1]}/output-promotions/${decision[2]}/decision`,
      mutating: true,
      role: "admin",
    };
  }
  const audit = /^\/api\/v1\/assignments\/([^/]+)\/audit\/query$/u.exec(
    pathname,
  );
  if (audit) {
    return {
      internalPath: `/internal/v1/assignments/${audit[1]}/audit/query`,
      mutating: false,
      role: "admin",
    };
  }
  return null;
}

async function readJsonBody(request) {
  if (
    !/^application\/json(?:\s*;|$)/iu.test(
      request.headers["content-type"] ?? "",
    )
  ) {
    throw new ControlPlaneClientError(415, "json_content_type_required");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumRequestBodyBytes) {
      throw new ControlPlaneClientError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ControlPlaneClientError(400, "invalid_json");
  }
}

async function readBoundedJson(response) {
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maximumRequestBodyBytes) {
    throw new ControlPlaneClientError(502, "invalid_control_plane_response");
  }
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ControlPlaneClientError(502, "invalid_control_plane_response");
  }
}

function normalizeBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid control-plane URL");
  }
  if (
    url.protocol !== "http:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    !url.port
  ) {
    throw new Error("invalid control-plane URL");
  }
  return url;
}

function readToken(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid control-plane client token");
  }
  return value;
}

function readText(value) {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 256 ||
    value.trim() !== value ||
    [...value].some((character) => (character.codePointAt(0) ?? 0) <= 0x1f)
  ) {
    throw new Error("invalid control-plane client subject");
  }
  return value;
}

function readIdempotencyKey(request) {
  const value = request.headers["idempotency-key"];
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{16,128}$/u.test(value)) {
    throw new ControlPlaneClientError(400, "invalid_idempotency_key");
  }
  return value;
}

function tokensEqual(actual, expected) {
  return timingSafeEqual(
    createHash("sha256").update(actual).digest(),
    createHash("sha256").update(expected).digest(),
  );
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

class ControlPlaneClientError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
