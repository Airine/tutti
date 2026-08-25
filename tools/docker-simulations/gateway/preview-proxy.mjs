import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { connect as connectTcp } from "node:net";
import { connect as connectTls } from "node:tls";

const maximumPreviewTickets = 1_024;
const maximumPreviewBodyBytes = 2 * 1024 * 1024;
const maximumPreviewPathLength = 2_048;

export function createPreviewProxy(options) {
  const assignmentId = readIdentifier(options.assignmentId);
  const publicBaseUrl = readUrl(options.publicBaseUrl);
  const publicBasePrefix = `${publicBaseUrl.origin}${publicBaseUrl.pathname.replace(/\/+$/u, "")}`;
  const upstreamBaseUrl = readUrl(options.upstreamBaseUrl);
  const upstreamPathPrefix = readOptionalPathPrefix(options.upstreamPathPrefix);
  const upstreamAuthorization = readOptionalAuthorization(
    options.upstreamAuthorization,
  );
  const ticketSecret = readSecret(options.ticketSecret);
  const ticketTtlMs = readTicketTtl(options.ticketTtlMs ?? 30_000);
  const tickets = new Map();
  let revocationEpoch = 0;

  return Object.freeze({
    issueUrl(input) {
      const port = readPort(input.port);
      const path = normalizePreviewPath(input.path ?? "");
      const now = Date.now();
      const claims = {
        assignmentId,
        epoch: revocationEpoch,
        expiresAt: now + ticketTtlMs,
        issuedAt: now,
        nonce: randomBytes(12).toString("base64url"),
        port,
      };
      const token = signClaims(claims, ticketSecret);
      tickets.set(claims.nonce, claims.expiresAt);
      pruneTickets(tickets, now);
      const url = new URL(
        `${publicBasePrefix}/preview/${encodeURIComponent(assignmentId)}/port/${port}/${path}`,
      );
      url.searchParams.set("ticket", token);
      return Object.freeze({
        expiresAt: new Date(claims.expiresAt).toISOString(),
        url: url.toString(),
      });
    },
    async handle(request, response, url) {
      const match = readPreviewRoute(url.pathname);
      if (!match || request.method === "CONNECT") return false;
      const claims = authenticatePreviewRequest(
        request,
        url,
        match,
        tickets,
        ticketSecret,
        revocationEpoch,
      );
      if (!claims) {
        sendJson(response, 401, { error: "preview_ticket_required" });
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
      const upstreamUrl = resolveUpstreamUrl(
        upstreamBaseUrl,
        match.path,
        url.searchParams,
        match.port,
        upstreamPathPrefix,
      );
      const headers = createUpstreamHeaders(
        request,
        claims,
        false,
        upstreamAuthorization,
      );
      let upstream;
      try {
        upstream = await fetch(upstreamUrl, {
          ...(body === undefined ? {} : { body }),
          headers,
          method: request.method,
          ...(body === undefined ? {} : { duplex: "half" }),
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        sendJson(response, 502, { error: "preview_upstream_unavailable" });
        return true;
      }
      const responseHeaders = createPreviewResponseHeaders(upstream.headers);
      responseHeaders["Set-Cookie"] =
        `tutti-preview-ticket=${encodeURIComponent(
          readTicketFromRequest(request, url) ?? "",
        )}; Path=/preview/${encodeURIComponent(assignmentId)}/; Secure; HttpOnly; SameSite=Strict`;
      response.writeHead(upstream.status, responseHeaders);
      if (upstream.body) {
        for await (const chunk of upstream.body) response.write(chunk);
      }
      response.end();
      return true;
    },
    handleUpgrade(request, socket, head) {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const match = readPreviewRoute(url.pathname);
      if (!match) return false;
      const claims = authenticatePreviewRequest(
        request,
        url,
        match,
        tickets,
        ticketSecret,
        revocationEpoch,
      );
      if (!claims) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return true;
      }
      const upstreamUrl = resolveUpstreamUrl(
        upstreamBaseUrl,
        match.path,
        url.searchParams,
        match.port,
        upstreamPathPrefix,
      );
      const upstreamSocket =
        upstreamUrl.protocol === "https:"
          ? connectTls({
              host: upstreamUrl.hostname,
              port: Number(upstreamUrl.port || 443),
              servername: upstreamUrl.hostname,
            })
          : connectTcp(Number(upstreamUrl.port || 80), upstreamUrl.hostname);
      let responseBuffer = Buffer.alloc(0);
      let handshaken = false;
      let settled = false;
      const reject = () => {
        if (settled) return;
        settled = true;
        socket.write(
          "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n",
        );
        socket.destroy();
        upstreamSocket.destroy();
      };
      upstreamSocket.setTimeout(15_000, reject);
      upstreamSocket.once("error", reject);
      const writeUpgradeRequest = () => {
        const headers = createUpstreamHeaders(
          request,
          claims,
          true,
          upstreamAuthorization,
        );
        headers.host = upstreamUrl.host;
        upstreamSocket.write(
          Buffer.from(
            `GET ${upstreamUrl.pathname}${upstreamUrl.search} HTTP/1.1\r\n${formatRequestHeaders(headers)}\r\n\r\n`,
            "ascii",
          ),
          () => {
            if (head.length > 0) upstreamSocket.write(head);
          },
        );
      };
      if (upstreamUrl.protocol === "https:") {
        upstreamSocket.once("secureConnect", writeUpgradeRequest);
      } else {
        upstreamSocket.once("connect", writeUpgradeRequest);
      }
      upstreamSocket.on("data", (chunk) => {
        if (handshaken) return;
        responseBuffer = Buffer.concat([responseBuffer, chunk]);
        if (responseBuffer.length > 32 * 1024) {
          reject();
          return;
        }
        const boundary = responseBuffer.indexOf("\r\n\r\n");
        if (boundary === -1) return;
        const headerEnd = boundary + 4;
        const headerText = responseBuffer.subarray(0, headerEnd).toString("ascii");
        if (!/^HTTP\/1\.1 101(?:\s|\r?$)/u.test(headerText)) {
          reject();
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
      return true;
    },
    revoke() {
      revocationEpoch += 1;
      tickets.clear();
    },
  });
}

function authenticatePreviewRequest(
  request,
  url,
  route,
  tickets,
  secret,
  revocationEpoch,
) {
  const token = readTicketFromRequest(request, url);
  if (!token) return null;
  const claims = verifyClaims(token, secret);
  if (
    !claims ||
    claims.assignmentId !== route.assignmentId ||
    claims.port !== route.port ||
    claims.epoch !== revocationEpoch ||
    claims.expiresAt <= Date.now() ||
    !tickets.has(claims.nonce)
  ) {
    return null;
  }
  return claims;
}

function createUpstreamHeaders(
  request,
  claims,
  websocket = false,
  upstreamAuthorization = null,
) {
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (
      lower === "authorization" ||
      lower === "cookie" ||
      lower === "host" ||
      lower === "content-length" ||
      lower === "x-forwarded-for" ||
      lower === "x-forwarded-host" ||
      lower === "x-forwarded-proto"
    ) {
      continue;
    }
    if (
      websocket &&
      [
        "connection",
        "upgrade",
        "sec-websocket-key",
        "sec-websocket-version",
        "sec-websocket-protocol",
        "sec-websocket-extensions",
      ].includes(lower)
    ) {
      headers[name] = value;
    } else if (!websocket) {
      headers[name] = value;
    }
  }
  headers["x-tutti-assignment-id"] = claims.assignmentId;
  headers["x-tutti-preview-port"] = String(claims.port);
  if (upstreamAuthorization) headers.authorization = upstreamAuthorization;
  return headers;
}

function createPreviewResponseHeaders(headers) {
  const result = {};
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (
      [
        "connection",
        "content-length",
        "keep-alive",
        "set-cookie",
        "transfer-encoding",
      ].includes(lower)
    ) {
      continue;
    }
    result[name] = value;
  }
  result["Cache-Control"] = "no-store";
  result["Referrer-Policy"] = "no-referrer";
  return result;
}

function resolveUpstreamUrl(
  base,
  path,
  searchParams,
  port,
  upstreamPathPrefix = null,
) {
  const target = new URL(base.toString());
  const prefix = upstreamPathPrefix
    ? `${upstreamPathPrefix}/${port}`
    : base.pathname.replace(/\/$/u, "");
  target.pathname = `${prefix}/${path}`.replace(/\/\//gu, "/");
  for (const [name, value] of searchParams) {
    if (name !== "ticket") target.searchParams.append(name, value);
  }
  return target;
}

function readOptionalPathPrefix(value) {
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("\\") ||
    !/^\/[a-z0-9%/_-]+$/u.test(value)
  ) {
    throw new Error("invalid_preview_upstream_path_prefix");
  }
  return value.replace(/\/+$/u, "");
}

function readOptionalAuthorization(value) {
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value !== "string" ||
    !/^Bearer [A-Za-z0-9._~-]{1,256}$/u.test(value)
  ) {
    throw new Error("invalid_preview_upstream_authorization");
  }
  return value;
}

function readPreviewRoute(pathname) {
  const match = /^\/preview\/([^/]+)\/port\/(\d+)(?:\/(.*))?$/u.exec(pathname);
  if (!match) return null;
  let routeAssignment;
  try {
    routeAssignment = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!isIdentifier(routeAssignment)) return null;
  const port = Number(match[2]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return null;
  let path;
  try {
    path = normalizePreviewPath(match[3] ?? "");
  } catch {
    return null;
  }
  return { assignmentId: routeAssignment, path, port };
}

function readTicketFromRequest(request, url) {
  const queryTicket = url.searchParams.get("ticket");
  if (queryTicket) return queryTicket;
  const cookieHeader = request.headers.cookie ?? "";
  for (const part of cookieHeader.split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === "tutti-preview-ticket") {
      try {
        return decodeURIComponent(value.join("="));
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function readBody(request) {
  if (["GET", "HEAD"].includes(request.method ?? "GET")) return undefined;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maximumPreviewBodyBytes)
      throw new Error("preview_body_too_large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function signClaims(claims, secret) {
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  const signature = createHmac("sha256", secret)
    .update(payload, "ascii")
    .digest("base64url");
  return `${payload}.${signature}`;
}

function verifyClaims(token, secret) {
  const parts = token.split(".");
  if (
    parts.length !== 2 ||
    parts.some((part) => !/^[A-Za-z0-9_-]+$/u.test(part))
  )
    return null;
  const expected = createHmac("sha256", secret)
    .update(parts[0], "ascii")
    .digest();
  const actual = Buffer.from(parts[1], "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    return null;
  try {
    const claims = JSON.parse(
      Buffer.from(parts[0], "base64url").toString("utf8"),
    );
    if (!claims || typeof claims !== "object" || Array.isArray(claims))
      return null;
    return claims;
  } catch {
    return null;
  }
}

function pruneTickets(tickets, now) {
  for (const [nonce, expiresAt] of tickets) {
    if (expiresAt <= now) tickets.delete(nonce);
  }
  while (tickets.size > maximumPreviewTickets) {
    const first = tickets.keys().next().value;
    if (first === undefined) break;
    tickets.delete(first);
  }
}

function formatRequestHeaders(headers) {
  return Object.entries(headers)
    .flatMap(([name, value]) => {
      const values = Array.isArray(value) ? value : [value];
      return values.map((entry) => `${name}: ${entry}`);
    })
    .join("\r\n");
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

function normalizePreviewPath(value) {
  if (typeof value !== "string" || value.length > maximumPreviewPathLength)
    throw new Error("invalid_preview_path");
  const trimmed = value.trim();
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    /^[A-Za-z][A-Za-z\d+.-]*:/u.test(trimmed)
  )
    throw new Error("invalid_preview_path");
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
      containsASCIIControlCharacter(segment)
    )
      throw new Error("invalid_preview_path");
    segments.push(encodeURIComponent(segment));
  }
  return (
    segments.join("/") + (value.endsWith("/") && segments.length > 0 ? "/" : "")
  );
}

function containsASCIIControlCharacter(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

function readUrl(value) {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("invalid_preview_url");
  url.pathname = url.pathname.replace(/\/+$/u, "");
  return url;
}

function readSecret(value) {
  if (typeof value !== "string" || value.length < 32 || value.length > 256)
    throw new Error("invalid_preview_ticket_secret");
  return value;
}

function readTicketTtl(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 100 || parsed > 60_000)
    throw new Error("invalid_preview_ticket_ttl");
  return parsed;
}

function readPort(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535)
    throw new Error("invalid_preview_port");
  return value;
}

function readIdentifier(value) {
  if (
    typeof value !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value)
  )
    throw new Error("invalid_preview_assignment");
  return value;
}

function isIdentifier(value) {
  return /^[a-z0-9](?:[a-z0-9-]{0,62})$/u.test(value);
}
