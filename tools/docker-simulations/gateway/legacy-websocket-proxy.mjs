import { createHash, randomBytes } from "node:crypto";
import { request as requestHttp } from "node:http";
import { URL } from "node:url";

const websocketGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function createLegacyAssignmentWebSocketProxy({
  hasAssignment,
  maximumTickets,
  publicBaseUrl,
  publicPort,
  terminalUpstreamBaseUrl,
  terminalUpstreamProtocol,
  terminalUpstreamToken,
  ticketTtlMs,
  upstreamBaseUrl,
  upstreamProtocol = "fixture",
  upstreamToken
}) {
  const hasTerminalUpstream =
    terminalUpstreamBaseUrl !== undefined ||
    terminalUpstreamProtocol !== undefined ||
    terminalUpstreamToken !== undefined;
  if (
    typeof hasAssignment !== "function" ||
    !Number.isSafeInteger(maximumTickets) ||
    maximumTickets < 1 ||
    (!publicBaseUrl && !Number.isSafeInteger(publicPort)) ||
    !Number.isSafeInteger(ticketTtlMs) ||
    !["daemon", "fixture"].includes(upstreamProtocol) ||
    !/^[A-Za-z0-9._~-]{1,256}$/u.test(upstreamToken) ||
    (hasTerminalUpstream &&
      (terminalUpstreamBaseUrl === undefined ||
        terminalUpstreamProtocol !== "runner" ||
        !/^[A-Za-z0-9._~-]{1,256}$/u.test(terminalUpstreamToken)))
  ) {
    throw new Error("invalid Gateway WebSocket proxy configuration");
  }
  const upstream = normalizeUpstreamBaseUrl(upstreamBaseUrl);
  const terminalUpstream = hasTerminalUpstream
    ? normalizeUpstreamBaseUrl(terminalUpstreamBaseUrl)
    : upstream;
  const selectedTerminalProtocol = hasTerminalUpstream
    ? terminalUpstreamProtocol
    : upstreamProtocol;
  const selectedTerminalToken = hasTerminalUpstream
    ? terminalUpstreamToken
    : upstreamToken;
  const publicEndpoint = normalizePublicBaseUrl(publicBaseUrl, publicPort);
  const tickets = new Map();

  return Object.freeze({
    handleUpgrade(request, socket, head = Buffer.alloc(0)) {
      const url = new URL(request.url, "http://127.0.0.1");
      const match = /^\/ws\/([^/]+)\/(events|terminal)$/u.exec(url.pathname);
      const ticketValues = url.searchParams.getAll("ticket");
      if (
        !match ||
        [...url.searchParams.keys()].some((key) => key !== "ticket") ||
        ticketValues.length !== 1 ||
        !isValidWebSocketHandshake(request)
      ) {
        rejectUpgrade(socket, 400, "invalid_websocket_upgrade");
        return;
      }

      const ticket = tickets.get(ticketValues[0]);
      if (!ticket) {
        rejectUpgrade(socket, 401, "invalid_ticket");
        return;
      }
      if (ticket.expiresAt < Date.now()) {
        rejectUpgrade(socket, 410, "ticket_expired");
        return;
      }
      if (ticket.consumedAt !== null) {
        rejectUpgrade(socket, 409, "ticket_replayed");
        return;
      }
      if (ticket.assignmentId !== match[1] || ticket.route !== match[2]) {
        rejectUpgrade(socket, 403, "ticket_scope_mismatch");
        return;
      }

      // Consume before contacting the internal peer. An unavailable peer must
      // fail closed rather than make one ticket reusable after a partial try.
      ticket.consumedAt = Date.now();
      const selectedUpstream =
        ticket.route === "terminal" ? terminalUpstream : upstream;
      const selectedProtocol =
        ticket.route === "terminal"
          ? selectedTerminalProtocol
          : upstreamProtocol;
      const selectedToken =
        ticket.route === "terminal" ? selectedTerminalToken : upstreamToken;
      proxyUpgrade({
        assignmentId: ticket.assignmentId,
        clientHead: head,
        clientRequest: request,
        clientSocket: socket,
        route: ticket.route,
        scope: ticket.scope,
        upstream: selectedUpstream,
        upstreamProtocol: selectedProtocol,
        upstreamToken: selectedToken
      });
    },
    issueTicket(assignmentId, route, scope = {}) {
      pruneTickets(tickets, ticketTtlMs);
      if (!hasAssignment(assignmentId)) {
        throw new LegacyWebSocketProxyError(404, "assignment_not_found");
      }
      if (tickets.size >= maximumTickets) {
        throw new LegacyWebSocketProxyError(503, "ticket_capacity_exceeded");
      }
      const ticket = randomBytes(24).toString("base64url");
      const expiresAt = Date.now() + ticketTtlMs;
      tickets.set(ticket, {
        assignmentId,
        consumedAt: null,
        expiresAt,
        route,
        scope: normalizeTicketScope(
          route,
          scope,
          route === "terminal" ? selectedTerminalProtocol : upstreamProtocol
        )
      });
      return {
        expiresAt,
        ticket,
        websocketUrl: createPublicWebSocketUrl(
          publicEndpoint,
          assignmentId,
          route,
          ticket
        )
      };
    }
  });
}

function proxyUpgrade({
  assignmentId,
  clientHead,
  clientRequest,
  clientSocket,
  route,
  scope,
  upstream,
  upstreamProtocol,
  upstreamToken
}) {
  const key = clientRequest.headers["sec-websocket-key"];
  const expectedAccept = createHash("sha1")
    .update(`${key}${websocketGuid}`)
    .digest("base64");
  let settled = false;
  const upstreamRequest = requestHttp({
    headers: {
      Authorization: `Bearer ${upstreamToken}`,
      Connection: "Upgrade",
      "Sec-WebSocket-Key": key,
      "Sec-WebSocket-Version": "13",
      Upgrade: "websocket"
    },
    hostname: upstream.hostname,
    method: "GET",
    path: resolveUpstreamWebSocketPath({
      assignmentId,
      route,
      scope,
      upstreamProtocol
    }),
    port: upstream.port,
    protocol: upstream.protocol
  });
  const fail = () => {
    if (settled) return;
    settled = true;
    upstreamRequest.destroy();
    if (!clientSocket.destroyed) {
      rejectUpgrade(clientSocket, 502, "tuttid_websocket_unavailable");
    }
  };

  upstreamRequest.setTimeout(3_000, fail);
  upstreamRequest.once("error", fail);
  upstreamRequest.once("response", (response) => {
    response.resume();
    fail();
  });
  upstreamRequest.once("upgrade", (response, upstreamSocket, upstreamHead) => {
    const connectionTokens = String(response.headers.connection ?? "")
      .toLowerCase()
      .split(",")
      .map((value) => value.trim());
    if (
      settled ||
      response.statusCode !== 101 ||
      response.headers.upgrade?.toLowerCase() !== "websocket" ||
      !connectionTokens.includes("upgrade") ||
      response.headers["sec-websocket-accept"] !== expectedAccept
    ) {
      upstreamSocket.destroy();
      fail();
      return;
    }
    settled = true;
    clientSocket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${expectedAccept}`,
        "",
        ""
      ].join("\r\n"),
      "ascii"
    );
    if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
    if (clientHead.length > 0) upstreamSocket.write(clientHead);
    clientSocket.once("error", () => upstreamSocket.destroy());
    upstreamSocket.once("error", () => clientSocket.destroy());
    clientSocket.pipe(upstreamSocket).pipe(clientSocket);
  });
  clientSocket.once("close", () => {
    if (!settled) upstreamRequest.destroy();
  });
  upstreamRequest.end();
}

function resolveUpstreamWebSocketPath({
  assignmentId,
  route,
  scope,
  upstreamProtocol
}) {
  if (upstreamProtocol === "fixture") {
    return `/internal/v1/assignments/${encodeURIComponent(assignmentId)}/${route}`;
  }
  if (upstreamProtocol === "runner") {
    const query = new URLSearchParams();
    if (scope.afterSeq !== undefined) {
      query.set("afterSeq", String(scope.afterSeq));
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return `/assignments/${encodeURIComponent(assignmentId)}/terminals/${encodeURIComponent(scope.sessionId)}/ws${suffix}`;
  }
  if (route === "events") {
    return "/v1/events/ws";
  }
  const query = new URLSearchParams();
  if (scope.afterSeq !== undefined) {
    query.set("afterSeq", String(scope.afterSeq));
  }
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return `/v1/workspaces/${encodeURIComponent(assignmentId)}/terminals/${encodeURIComponent(scope.sessionId)}/ws${suffix}`;
}

function normalizeTicketScope(route, scope, upstreamProtocol) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
    throw new LegacyWebSocketProxyError(400, "invalid_ticket_scope");
  }
  const keys = Object.keys(scope).sort().join(",");
  if (route === "events") {
    if (keys !== "") {
      throw new LegacyWebSocketProxyError(400, "invalid_ticket_scope");
    }
    return Object.freeze({});
  }
  if (upstreamProtocol === "fixture" && keys === "") {
    return Object.freeze({});
  }
  if (!["sessionId", "afterSeq,sessionId"].includes(keys)) {
    throw new LegacyWebSocketProxyError(400, "invalid_ticket_scope");
  }
  if (
    typeof scope.sessionId !== "string" ||
    scope.sessionId.length < 1 ||
    scope.sessionId.length > 256 ||
    scope.sessionId.trim() !== scope.sessionId ||
    [...scope.sessionId].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 0x1f || codePoint === 0x7f;
    }) ||
    (scope.afterSeq !== undefined &&
      (!Number.isSafeInteger(scope.afterSeq) || scope.afterSeq < 0))
  ) {
    throw new LegacyWebSocketProxyError(400, "invalid_ticket_scope");
  }
  return Object.freeze({
    sessionId: scope.sessionId,
    ...(scope.afterSeq === undefined ? {} : { afterSeq: scope.afterSeq })
  });
}

function normalizePublicBaseUrl(value, publicPort) {
  if (value === undefined || value === "") {
    if (
      !Number.isSafeInteger(publicPort) ||
      publicPort < 1 ||
      publicPort > 65535
    ) {
      throw new Error("invalid Gateway public WebSocket endpoint");
    }
    return new URL(`http://127.0.0.1:${publicPort}/`);
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid Gateway public WebSocket endpoint");
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !url.hostname
  ) {
    throw new Error("invalid Gateway public WebSocket endpoint");
  }
  if (!url.pathname.endsWith("/")) {
    url.pathname += "/";
  }
  return url;
}

function createPublicWebSocketUrl(publicEndpoint, assignmentId, route, ticket) {
  const url = new URL(
    `ws/${encodeURIComponent(assignmentId)}/${route}`,
    publicEndpoint
  );
  url.protocol = publicEndpoint.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}

function normalizeUpstreamBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid Gateway WebSocket upstream");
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
    throw new Error("invalid Gateway WebSocket upstream");
  }
  return url;
}

function pruneTickets(tickets, ticketTtlMs) {
  const now = Date.now();
  for (const [ticket, record] of tickets) {
    const retentionDeadline = record.consumedAt
      ? record.consumedAt + ticketTtlMs
      : record.expiresAt + ticketTtlMs;
    if (retentionDeadline < now) tickets.delete(ticket);
  }
}

function isValidWebSocketHandshake(request) {
  const upgrade = request.headers.upgrade?.toLowerCase();
  const connectionTokens = (request.headers.connection ?? "")
    .toLowerCase()
    .split(",")
    .map((value) => value.trim());
  const key = request.headers["sec-websocket-key"];
  let decodedKey;
  try {
    decodedKey = Buffer.from(key ?? "", "base64");
  } catch {
    return false;
  }
  return (
    request.method === "GET" &&
    upgrade === "websocket" &&
    connectionTokens.includes("upgrade") &&
    request.headers["sec-websocket-version"] === "13" &&
    typeof key === "string" &&
    /^[A-Za-z0-9+/]{22}==$/u.test(key) &&
    decodedKey.length === 16
  );
}

function rejectUpgrade(socket, status, code) {
  const body = JSON.stringify({ error: code });
  socket.end(
    [
      `HTTP/1.1 ${status} Rejected`,
      "Connection: close",
      "Content-Type: application/json",
      `Content-Length: ${Buffer.byteLength(body)}`,
      "",
      body
    ].join("\r\n")
  );
}

export class LegacyWebSocketProxyError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
