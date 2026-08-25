const maximumRequestBodyBytes = 8 * 1024 * 1024;
const maximumResponseBodyBytes = 32 * 1024 * 1024;
const forwardedRequestHeaders = new Set([
  "accept",
  "content-type",
  "idempotency-key",
  "if-match"
]);
const forwardedResponseHeaders = new Set([
  "content-disposition",
  "content-type",
  "etag",
  "retry-after"
]);

export function createTuttidHttpProxy(config) {
  const assignmentId = readAssignmentId(config.assignmentId);
  const upstreamBaseUrl = normalizeUpstreamBaseUrl(config.upstreamBaseUrl);
  const upstreamToken = readToken(config.upstreamToken);
  const hasTerminalUpstream =
    config.terminalUpstreamBaseUrl !== undefined ||
    config.terminalUpstreamToken !== undefined;
  const terminalUpstreamBaseUrl = hasTerminalUpstream
    ? normalizeUpstreamBaseUrl(config.terminalUpstreamBaseUrl)
    : upstreamBaseUrl;
  const terminalUpstreamToken = hasTerminalUpstream
    ? readToken(config.terminalUpstreamToken)
    : upstreamToken;
  if (typeof config.authenticate !== "function") {
    throw new Error("Gateway tuttid proxy authenticator is required");
  }

  return Object.freeze({
    async handle(request, response, url) {
      const match = /^\/api\/v1\/assignments\/([^/]+)(\/v1(?:\/.*)?)$/u.exec(
        url.pathname
      );
      if (!match) return false;
      if (match[1] !== assignmentId) {
        sendJson(response, 404, { error: "assignment_not_found" });
        return true;
      }
      if (request.method === "OPTIONS") {
        writeCorsPreflight(response, request);
        return true;
      }
      try {
        requireTrustedRendererOrigin(request);
        await config.authenticate(request, assignmentId);
        const terminalPath = hasTerminalUpstream
          ? resolveTerminalRunnerPath(match[2], assignmentId)
          : null;
        await proxyTuttidRequest({
          request,
          response,
          upstreamBaseUrl: terminalPath
            ? terminalUpstreamBaseUrl
            : upstreamBaseUrl,
          upstreamPath: `${terminalPath ?? match[2]}${url.search}`,
          upstreamToken: terminalPath ? terminalUpstreamToken : upstreamToken
        });
      } catch (error) {
        const status = Number.isSafeInteger(error?.status) ? error.status : 502;
        const code =
          typeof error?.code === "string"
            ? error.code
            : "tuttid_upstream_unavailable";
        sendJson(response, status, { error: code }, corsHeaders());
      }
      return true;
    }
  });
}

function resolveTerminalRunnerPath(pathname, assignmentId) {
  const prefix = `/v1/workspaces/${encodeURIComponent(assignmentId)}/terminals`;
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return null;
  return `/assignments/${encodeURIComponent(assignmentId)}/terminals${pathname.slice(prefix.length)}`;
}

async function proxyTuttidRequest({
  request,
  response,
  upstreamBaseUrl,
  upstreamPath,
  upstreamToken
}) {
  const method = request.method ?? "GET";
  const headers = new Headers({ Authorization: `Bearer ${upstreamToken}` });
  for (const name of forwardedRequestHeaders) {
    const value = request.headers[name];
    if (typeof value === "string" && value.length <= 8_192) {
      headers.set(name, value);
    }
  }
  const body = ["GET", "HEAD"].includes(method)
    ? undefined
    : await readBoundedBody(request, maximumRequestBodyBytes);
  let upstream;
  try {
    upstream = await fetch(new URL(upstreamPath, upstreamBaseUrl), {
      body,
      headers,
      method,
      redirect: "error",
      signal: AbortSignal.timeout(60_000)
    });
  } catch {
    throw new GatewayTuttidProxyError(502, "tuttid_upstream_unavailable");
  }
  const responseBody =
    method === "HEAD"
      ? Buffer.alloc(0)
      : await readBoundedFetchBody(upstream, maximumResponseBodyBytes);
  const responseHeaders = {
    ...corsHeaders(),
    "cache-control": "no-store"
  };
  for (const name of forwardedResponseHeaders) {
    const value = upstream.headers.get(name);
    if (value && value.length <= 8_192) {
      responseHeaders[name] = value;
    }
  }
  response.writeHead(upstream.status, responseHeaders);
  response.end(responseBody);
}

async function readBoundedBody(request, maximumBytes) {
  const chunks = [];
  let byteLength = 0;
  for await (const chunk of request) {
    byteLength += chunk.length;
    if (byteLength > maximumBytes) {
      throw new GatewayTuttidProxyError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, byteLength);
}

async function readBoundedFetchBody(fetchResponse, maximumBytes) {
  if (!fetchResponse.body) return Buffer.alloc(0);
  const reader = fetchResponse.body.getReader();
  const chunks = [];
  let byteLength = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    byteLength += value.byteLength;
    if (byteLength > maximumBytes) {
      await reader.cancel();
      throw new GatewayTuttidProxyError(502, "tuttid_response_too_large");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, byteLength);
}

function writeCorsPreflight(response, request) {
  try {
    requireTrustedRendererOrigin(request);
  } catch (error) {
    sendJson(response, error.status, { error: error.code });
    return;
  }
  const requestedMethod = request.headers["access-control-request-method"];
  if (
    typeof requestedMethod !== "string" ||
    !["DELETE", "GET", "HEAD", "PATCH", "POST", "PUT"].includes(
      requestedMethod.toUpperCase()
    )
  ) {
    sendJson(response, 400, { error: "invalid_preflight" });
    return;
  }
  response.writeHead(204, {
    ...corsHeaders(),
    "access-control-allow-headers": "content-type,idempotency-key,if-match",
    "access-control-allow-methods": "DELETE,GET,HEAD,PATCH,POST,PUT,OPTIONS",
    "access-control-max-age": "300",
    "cache-control": "no-store"
  });
  response.end();
}

function corsHeaders() {
  return {
    "access-control-allow-credentials": "true",
    "access-control-allow-origin": "null",
    vary: "Origin"
  };
}

function requireTrustedRendererOrigin(request) {
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== "null") {
    throw new GatewayTuttidProxyError(403, "untrusted_renderer_origin");
  }
}

function sendJson(response, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    ...extraHeaders,
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(data),
    "content-type": "application/json"
  });
  response.end(data);
}

function normalizeUpstreamBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid Gateway tuttid upstream");
  }
  if (
    url.protocol !== "http:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("invalid Gateway tuttid upstream");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function readAssignmentId(value) {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
  ) {
    throw new Error("invalid Gateway assignment id");
  }
  return value;
}

function readToken(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{1,256}$/u.test(value)) {
    throw new Error("invalid Gateway tuttid token");
  }
  return value;
}

class GatewayTuttidProxyError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
