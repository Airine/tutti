import { connect as connectTcp, isIP } from "node:net";

const maximumPreviewBodyBytes = 2 * 1024 * 1024;
const maximumPreviewPathLength = 2_048;
const maximumPreviewQueryLength = 4_096;

/**
 * Dispatches an assignment-scoped localhost preview to the workspace network.
 *
 * The target host is deliberately supplied by the runner configuration rather
 * than by the request. In the fixture this is `preview-fixture`; in production
 * it is the long-lived workspace container. The browser can choose a port and
 * path, but it can never choose a host or use the runner as an open proxy.
 */
export function createAssignmentPreviewDispatch(options) {
  const assignmentId = readIdentifier(options.assignmentId);
  const targetHost =
    options.targetHost === undefined ? null : readTargetHost(options.targetHost);
  const resolveTargetHost = options.resolveTargetHost;
  if (targetHost !== null && typeof resolveTargetHost === "function") {
    throw new Error("preview target host and resolver are mutually exclusive");
  }
  if (
    targetHost === null &&
    typeof resolveTargetHost !== "function"
  ) {
    throw new Error("preview target resolver required");
  }
  const authorize = options.authorize;
  if (typeof authorize !== "function") throw new Error("preview authorizer required");

  const resolveConfiguredTargetHost = async (route) => {
    const value =
      typeof resolveTargetHost === "function"
        ? await resolveTargetHost(route)
        : targetHost;
    if (typeof value !== "string" || value.length === 0) {
      throw new Error("preview target unavailable");
    }
    return readResolvedTargetHost(value);
  };

  return Object.freeze({
    async handle(request, response, url) {
      const route = readPreviewRoute(url.pathname);
      if (!route) return false;
      if (request.method === "CONNECT") {
        sendJson(response, 405, { error: "preview_method_not_allowed" });
        return true;
      }
      if (!authorize(request)) {
        sendJson(response, 403, { error: "invalid_preview_authorization" });
        return true;
      }
      if (!isScopedRequest(request, route, assignmentId)) {
        sendJson(response, 403, { error: "invalid_preview_scope" });
        return true;
      }
      let body;
      try {
        body = await readBody(request);
      } catch (error) {
        sendJson(
          response,
          error instanceof Error && error.message === "preview_body_too_large"
            ? 413
            : 400,
          { error: "invalid_preview_request" },
        );
        return true;
      }
      let target;
      try {
        target = resolveTargetUrl(
          await resolveConfiguredTargetHost(route),
          route,
          url.searchParams,
        );
      } catch {
        sendJson(response, 502, { error: "preview_target_unavailable" });
        return true;
      }
      let upstream;
      try {
        upstream = await fetch(target, {
          ...(body === undefined ? {} : { body }),
          headers: createTargetHeaders(request, route),
          method: request.method,
          ...(body === undefined ? {} : { duplex: "half" }),
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        sendJson(response, 502, { error: "preview_target_unavailable" });
        return true;
      }
      const responseHeaders = createResponseHeaders(upstream.headers);
      response.writeHead(upstream.status, responseHeaders);
      if (upstream.body) {
        for await (const chunk of upstream.body) response.write(chunk);
      }
      response.end();
      return true;
    },

    handleUpgrade(request, socket, head) {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const route = readPreviewRoute(url.pathname);
      if (!route) return false;
      if (
        !authorize(request) ||
        !isScopedRequest(request, route, assignmentId) ||
        !isWebSocketHandshake(request)
      ) {
        rejectUpgrade(socket, 403, "invalid_preview_upgrade");
        return true;
      }
      void forwardPreviewUpgrade({
        head,
        request,
        resolveTargetHost: resolveConfiguredTargetHost,
        route,
        socket,
      });
      return true;
    },
  });
}

async function forwardPreviewUpgrade({
  head,
  request,
  resolveTargetHost,
  route,
  socket,
}) {
  let target;
  try {
    target = resolveTargetUrl(
      await resolveTargetHost(route),
      route,
      new URL(request.url ?? "/", "http://127.0.0.1").searchParams,
    );
  } catch {
    rejectUpgrade(socket, 502, "preview_target_unavailable");
    return;
  }
  const upstreamSocket = connectTcp(Number(target.port), target.hostname);
  let responseBuffer = Buffer.alloc(0);
  let handshaken = false;
  let settled = false;
  const fail = (status = 502, code = "preview_target_unavailable") => {
    if (settled) return;
    settled = true;
    rejectUpgrade(socket, status, code);
    upstreamSocket.destroy();
  };
  upstreamSocket.setTimeout(15_000, () =>
    fail(502, "preview_target_timeout"),
  );
  upstreamSocket.once("error", () => fail());
  upstreamSocket.once("connect", () => {
    const headers = createTargetHeaders(request, route, true);
    headers.host = target.host;
    upstreamSocket.write(
      Buffer.from(
        `GET ${target.pathname}${target.search} HTTP/1.1\r\n${formatRequestHeaders(headers)}\r\n\r\n`,
        "ascii",
      ),
      () => {
        if (head.length > 0) upstreamSocket.write(head);
      },
    );
  });
  upstreamSocket.on("data", (chunk) => {
    if (handshaken) return;
    responseBuffer = Buffer.concat([responseBuffer, chunk]);
    if (responseBuffer.length > 32 * 1024) {
      fail(502, "preview_target_rejected");
      return;
    }
    const boundary = responseBuffer.indexOf("\r\n\r\n");
    if (boundary === -1) return;
    const headerEnd = boundary + 4;
    const headerText = responseBuffer.subarray(0, headerEnd).toString("ascii");
    if (!/^HTTP\/1\.1 101(?:\s|\r?$)/u.test(headerText)) {
      fail(502, "preview_target_rejected");
      return;
    }
    handshaken = true;
    settled = true;
    socket.write(responseBuffer.subarray(0, headerEnd), () => {
      if (responseBuffer.length > headerEnd) {
        socket.write(responseBuffer.subarray(headerEnd));
      }
      upstreamSocket.removeAllListeners("data");
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
  });
  socket.once("error", () => upstreamSocket.destroy());
}

function isScopedRequest(request, route, assignmentId) {
  return (
    route.assignmentId === assignmentId &&
    readSingleHeader(request.headers["x-tutti-assignment-id"]) === assignmentId &&
    readSingleHeader(request.headers["x-tutti-preview-port"]) === String(route.port)
  );
}

function createTargetHeaders(request, route, websocket = false) {
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (
      [
        "authorization",
        "cookie",
        "host",
        "content-length",
        "connection",
        "keep-alive",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "x-tutti-assignment-id",
        "x-tutti-preview-port",
      ].includes(lower)
    ) {
      continue;
    }
    if (
      websocket &&
      ![
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-protocol",
        "sec-websocket-extensions",
        "origin",
      ].includes(lower)
    ) {
      continue;
    }
    if (!websocket && lower === "origin") {
      continue;
    }
    headers[name] = value;
  }
  if (websocket) {
    headers.connection = "Upgrade";
    headers.upgrade = "websocket";
  }
  headers["x-tutti-assignment-id"] = route.assignmentId;
  headers["x-tutti-preview-port"] = String(route.port);
  return headers;
}

function resolveTargetUrl(targetHost, route, searchParams) {
  const authority = isIP(targetHost) === 6 ? `[${targetHost}]` : targetHost;
  const target = new URL(`http://${authority}:${route.port}/`);
  target.pathname = route.path ? `/${route.path}` : "/";
  for (const [name, value] of searchParams) {
    if (name !== "ticket") target.searchParams.append(name, value);
  }
  if (target.toString().length > maximumPreviewPathLength + maximumPreviewQueryLength) {
    throw new Error("preview_target_url_too_large");
  }
  return target;
}

function readPreviewRoute(pathname) {
  const match = /^\/assignments\/([^/]+)\/preview\/ports\/(\d+)(?:\/(.*))?$/u.exec(
    pathname,
  );
  if (!match) return null;
  const assignmentId = decodeURIComponentSafe(match[1]);
  const port = Number(match[2]);
  if (!isIdentifier(assignmentId) || !Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    return null;
  }
  let path;
  try {
    path = normalizePreviewPath(match[3] ?? "");
  } catch {
    return null;
  }
  return { assignmentId, path, port };
}

function normalizePreviewPath(value) {
  if (typeof value !== "string" || value.length > maximumPreviewPathLength) {
    throw new Error("invalid_preview_path");
  }
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    /^[A-Za-z][A-Za-z\d+.-]*:/u.test(value.trim())
  ) {
    throw new Error("invalid_preview_path");
  }
  const segments = [];
  for (const encoded of value.split("/")) {
    if (!encoded) continue;
    const segment = decodeURIComponent(encoded);
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("/") ||
      segment.includes("\\") ||
      /%[0-9A-Fa-f]{2}/u.test(segment) ||
      containsControlCharacter(segment)
    ) {
      throw new Error("invalid_preview_path");
    }
    segments.push(encodeURIComponent(segment));
  }
  return segments.join("/") + (value.endsWith("/") && segments.length ? "/" : "");
}

function readTargetHost(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 253 || isIP(value)) {
    throw new Error("invalid preview target host");
  }
  const labels = value.split(".");
  if (
    labels.some(
      (label) =>
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label),
    )
  ) {
    throw new Error("invalid preview target host");
  }
  return value;
}

function readResolvedTargetHost(value) {
  if (isIP(value) === 4) return value;
  return readTargetHost(value);
}

function readIdentifier(value) {
  if (!isIdentifier(value)) throw new Error("invalid preview assignment");
  return value;
}

function isIdentifier(value) {
  return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value);
}

function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function containsControlCharacter(value) {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

async function readBody(request) {
  if (["GET", "HEAD"].includes(request.method ?? "GET")) return undefined;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumPreviewBodyBytes) throw new Error("preview_body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function createResponseHeaders(headers) {
  const result = {};
  for (const [name, value] of headers) {
    if (
      [
        "connection",
        "content-length",
        "content-encoding",
        "keep-alive",
        "set-cookie",
        "transfer-encoding",
      ].includes(name.toLowerCase())
    ) {
      continue;
    }
    result[name] = value;
  }
  result["Cache-Control"] = "no-store";
  return result;
}

function isWebSocketHandshake(request) {
  const connection = String(request.headers.connection ?? "")
    .toLowerCase()
    .split(",")
    .map((value) => value.trim());
  const key = String(request.headers["sec-websocket-key"] ?? "");
  return (
    request.method === "GET" &&
    String(request.headers.upgrade ?? "").toLowerCase() === "websocket" &&
    connection.includes("upgrade") &&
    String(request.headers["sec-websocket-version"] ?? "") === "13" &&
    /^[A-Za-z0-9+/]{22}==$/u.test(key)
  );
}

function formatRequestHeaders(headers) {
  return Object.entries(headers)
    .flatMap(([name, value]) => {
      const values = Array.isArray(value) ? value : [value];
      return values.map((entry) => `${name}: ${entry}`);
    })
    .join("\r\n");
}

function rejectUpgrade(socket, status, code) {
  if (!socket.destroyed) {
    socket.write(
      `HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : "Bad Gateway"}\r\n` +
        "Connection: close\r\nContent-Type: application/json\r\n\r\n" +
        JSON.stringify({ error: code }),
    );
  }
  socket.destroy();
}

function readSingleHeader(value) {
  return Array.isArray(value) ? (value.length === 1 ? value[0] : null) : value;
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
