import { X509Certificate } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { Session } from "electron";
import {
  businessEventCatalogRevision,
  businessEventProtocolVersion
} from "../../../../packages/events/protocol/src/index.ts";
import { WebSocket, WebSocketServer } from "ws";

const loopbackHost = "127.0.0.1";
export const fixtureCertificate = `-----BEGIN CERTIFICATE-----
MIIBmTCCAT+gAwIBAgIUW71PKpR56Nv3atYf2tYjGZFz3VMwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MDcxMzEwMTAzMloXDTM2MDcxMDEw
MTAzMlowFDESMBAGA1UEAwwJMTI3LjAuMC4xMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEWDk7r5XejLSD3JAWimHr0WXkfDOJLyoCcxrdBB/IWzgjFhf5y8ihlI22
n+cCp9zYYRmg8ubtTYds6o97c62zsaNvMG0wHQYDVR0OBBYEFO2Ed47tvEZakd4w
ZJjyJ8OdoaYwMB8GA1UdIwQYMBaAFO2Ed47tvEZakd4wZJjyJ8OdoaYwMA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYcEfwAAAYIJbG9jYWxob3N0MAoGCCqGSM49
BAMCA0gAMEUCIQDlFKVAkdN39mb9923z2aSaLkBv3Mjy+XDrLKfpXktcdwIgEQX1
oTPrOrE1Ym9GhtE8AMcE+jlOtwEHl0vSYg4sODc=
-----END CERTIFICATE-----`;
// Public, synthetic fixture material only. This key is never packaged and
// authenticates no environment outside the loopback smoke server below.
export const fixturePrivateKey = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgKJDXks+wqQQlpyej
U2vkWDAvfY/0JusJXILK6osiPS6hRANCAARYOTuvld6MtIPckBaKYevRZeR8M4kv
KgJzGt0EH8hbOCMWF/nLyKGUjbaf5wKn3NhhGaDy5u1Nh2zqj3tzrbOx
-----END PRIVATE KEY-----`;
const fixtureCertificateFingerprint = new X509Certificate(fixtureCertificate)
  .fingerprint256;

export interface EnterpriseRemoteSmokeGatewayRequest {
  authorization: string | null;
  cookie: string | null;
  marker: string | null;
  method: string;
  url: string;
}

export interface EnterpriseRemoteNetworkFixture {
  authorizationInvalidationWebSocketsClosed(): boolean;
  automaticEventStreamReconnectVerified(): boolean;
  gatewayOrigin: string;
  gatewayRequests: EnterpriseRemoteSmokeGatewayRequest[];
  installCertificatePin(targetSession: Session): void;
  previewOrigin: string;
  stop(): Promise<void>;
  terminalStreamVerified(): boolean;
  tlsPinVerified(): boolean;
  websocketVerified(): boolean;
}

export async function createEnterpriseRemoteNetworkFixture(input: {
  assignmentId: string;
  cookieName: string;
  cookieValue: string;
  events: string[];
  scope: string;
  terminalSessionId: string;
}): Promise<EnterpriseRemoteNetworkFixture> {
  const gatewayRequests: EnterpriseRemoteSmokeGatewayRequest[] = [];
  const pinnedSessions = new Set<Session>();
  let acceptedCertificateCount = 0;
  let authorizationInvalidationOpenSocketCount = 0;
  let authorizationInvalidationClosedSocketCount = 0;
  let automaticEventStreamReconnectWasVerified = false;
  let firstEventStreamSocketWasClosed = false;
  let firstEventStreamTicket: string | null = null;
  let terminalStreamWasVerified = false;
  let websocketWasVerified = false;
  let origin = "";
  const webSocketServer = new WebSocketServer({ noServer: true });
  const beginAuthorizationInvalidation = (): void => {
    const openSockets = [...webSocketServer.clients].filter(
      (socket) => socket.readyState === WebSocket.OPEN
    );
    authorizationInvalidationOpenSocketCount = openSockets.length;
    for (const socket of openSockets) {
      socket.once("close", () => {
        authorizationInvalidationClosedSocketCount += 1;
        if (
          authorizationInvalidationClosedSocketCount ===
          authorizationInvalidationOpenSocketCount
        ) {
          input.events.push("gateway:authorization-websockets-closed");
        }
      });
    }
  };
  const server = createServer(
    { cert: fixtureCertificate, key: fixturePrivateKey },
    (request, response) => {
      handleRequest(request, response, {
        ...input,
        beginAuthorizationInvalidation,
        gatewayRequests,
        origin
      });
    }
  );
  webSocketServer.on("connection", (socket, request) => {
    if (!hasFixtureCookie(request.headers.cookie, input)) {
      socket.terminate();
      return;
    }
    const requestUrl = safeRequestUrl(request, origin);
    const ticket = requestUrl?.searchParams.get("ticket") ?? "";
    websocketWasVerified = true;
    input.events.push("gateway:wss");
    if (
      requestUrl?.pathname ===
      `/terminals/${encodeURIComponent(input.terminalSessionId)}`
    ) {
      let inputObserved = false;
      let resizeObserved = false;
      socket.on("message", (data) => {
        const frame = parseClientFrame(data.toString());
        if (!frame) {
          return;
        }
        inputObserved ||=
          frame.type === "input" &&
          frame.data === "printf terminal-smoke\n" &&
          frame.encoding === "utf8";
        resizeObserved ||=
          frame.type === "resize" && frame.cols === 100 && frame.rows === 30;
        if (terminalStreamWasVerified || !inputObserved || !resizeObserved) {
          return;
        }
        terminalStreamWasVerified = true;
        input.events.push("gateway:terminal:frames");
        socket.send(
          JSON.stringify({
            data: "terminal-smoke-ready\n",
            seq: 7,
            sessionId: input.terminalSessionId,
            type: "output"
          })
        );
      });
      return;
    }
    socket.send(
      JSON.stringify({
        catalogRevision: businessEventCatalogRevision,
        kind: "ready",
        protocolVersion: businessEventProtocolVersion,
        serverTime: new Date().toISOString()
      })
    );
    let subscriptionObserved = false;
    socket.on("message", (data) => {
      const frame = parseClientFrame(data.toString());
      if (!frame) {
        return;
      }
      if (frame.kind === "ping" && typeof frame.requestId === "string") {
        socket.send(
          JSON.stringify({ kind: "pong", requestId: frame.requestId })
        );
        return;
      }
      if (
        frame.kind !== "subscribe" ||
        !Array.isArray(frame.topics) ||
        !frame.topics.includes("preferences.desktop.updated") ||
        subscriptionObserved
      ) {
        return;
      }
      subscriptionObserved = true;
      if (firstEventStreamTicket === null) {
        firstEventStreamTicket = ticket;
        input.events.push("gateway:event-stream:disconnect");
        socket.once("close", () => {
          firstEventStreamSocketWasClosed = true;
        });
        setImmediate(() => {
          socket.close(1012, "fixture_reconnect");
        });
        return;
      }
      if (
        firstEventStreamSocketWasClosed &&
        ticket &&
        ticket !== firstEventStreamTicket
      ) {
        automaticEventStreamReconnectWasVerified = true;
        input.events.push("gateway:event-stream:reconnected");
      }
    });
  });
  server.on("upgrade", (request, socket, head) => {
    const requestUrl = safeRequestUrl(request, origin);
    const ticket = requestUrl?.searchParams.get("ticket") ?? "";
    const validEventTicket =
      requestUrl?.pathname === "/events" && /^business-[1-9]\d*$/u.test(ticket);
    const validTerminalTicket =
      requestUrl?.pathname ===
        `/terminals/${encodeURIComponent(input.terminalSessionId)}` &&
      /^terminal-[1-9]\d*$/u.test(ticket);
    if (
      request.method !== "GET" ||
      (!validEventTicket && !validTerminalTicket)
    ) {
      socket.destroy();
      return;
    }
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      webSocketServer.emit("connection", webSocket, request);
    });
  });
  await listenOnLoopback(server);
  const address = server.address() as AddressInfo;
  origin = `https://${loopbackHost}:${address.port}`;

  return {
    authorizationInvalidationWebSocketsClosed: () =>
      authorizationInvalidationOpenSocketCount > 0 &&
      authorizationInvalidationClosedSocketCount ===
        authorizationInvalidationOpenSocketCount,
    automaticEventStreamReconnectVerified: () =>
      automaticEventStreamReconnectWasVerified,
    gatewayOrigin: origin,
    gatewayRequests,
    installCertificatePin(targetSession) {
      targetSession.setCertificateVerifyProc((request, callback) => {
        let accepted = false;
        try {
          accepted =
            request.hostname === loopbackHost &&
            new X509Certificate(request.certificate.data).fingerprint256 ===
              fixtureCertificateFingerprint;
        } catch {
          accepted = false;
        }
        if (accepted) {
          acceptedCertificateCount += 1;
        }
        callback(accepted ? 0 : -2);
      });
      pinnedSessions.add(targetSession);
    },
    previewOrigin: origin,
    async stop() {
      for (const targetSession of pinnedSessions) {
        targetSession.setCertificateVerifyProc(null);
      }
      pinnedSessions.clear();
      for (const client of webSocketServer.clients) {
        client.terminate();
      }
      server.closeAllConnections();
      await Promise.all([
        closeWebSocketServer(webSocketServer),
        closeHttpsServer(server)
      ]);
    },
    terminalStreamVerified: () => terminalStreamWasVerified,
    tlsPinVerified: () => acceptedCertificateCount > 0,
    websocketVerified: () => websocketWasVerified
  };
}

function parseClientFrame(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  input: {
    assignmentId: string;
    beginAuthorizationInvalidation(): void;
    cookieName: string;
    cookieValue: string;
    events: string[];
    gatewayRequests: EnterpriseRemoteSmokeGatewayRequest[];
    origin: string;
    scope: string;
  }
): void {
  const requestUrl = safeRequestUrl(request, input.origin);
  if (!requestUrl) {
    respond(response, 400, "invalid request");
    return;
  }
  const workspacePath = `/api/v1/workspaces/${input.assignmentId}`;
  if (request.method === "GET" && requestUrl.pathname === workspacePath) {
    const marker = requestUrl.searchParams.get("smoke_probe");
    input.gatewayRequests.push({
      authorization: headerValue(request.headers.authorization),
      cookie: headerValue(request.headers.cookie),
      marker,
      method: request.method,
      url: requestUrl.toString()
    });
    const headers: Record<string, string> = {
      "access-control-allow-credentials": "true",
      "access-control-allow-origin": "null",
      "access-control-expose-headers": "x-enterprise-smoke-fixture",
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
      "x-enterprise-smoke-fixture": "1"
    };
    if (marker === "set-cookie") {
      headers["set-cookie"] =
        `${input.cookieName}=${input.cookieValue}; Path=/; Secure; HttpOnly; SameSite=None`;
    }
    if (marker === "authorization-invalidated") {
      input.events.push("gateway:authorization-invalidated");
      input.beginAuthorizationInvalidation();
      respond(
        response,
        401,
        JSON.stringify({
          code: "unauthorized",
          message: "fixture response must not reach the renderer"
        }),
        headers
      );
      return;
    }
    respond(
      response,
      200,
      JSON.stringify({
        fixture: input.scope,
        id: input.assignmentId,
        lastOpenedAt: null,
        name: "Enterprise Smoke Assignment"
      }),
      headers
    );
    return;
  }
  if (
    request.method === "GET" &&
    requestUrl.pathname.startsWith(
      `/snapshots/${input.assignmentId}/3000/dashboard/`
    )
  ) {
    input.events.push("preview:request");
    respond(
      response,
      200,
      "<!doctype html><html><body><main id=preview-ready>interactive preview fixture</main></body></html>",
      {
        "cache-control": "no-store",
        "content-type": "text/html; charset=utf-8"
      }
    );
    return;
  }
  if (requestUrl.pathname.startsWith("/api/")) {
    const marker = requestUrl.searchParams.get("smoke_probe");
    if (marker === "denied-route" || marker === "denied-method") {
      input.events.push("gateway:unexpected-request");
      input.gatewayRequests.push({
        authorization: headerValue(request.headers.authorization),
        cookie: headerValue(request.headers.cookie),
        marker: "unexpected",
        method: request.method ?? "",
        url: requestUrl.toString()
      });
      respond(response, 418, "unexpected fixture request", {
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-origin": "null",
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8"
      });
      return;
    }
    respond(response, 404, "not found");
    return;
  }
  respond(response, 404, "not found");
}

function hasFixtureCookie(
  header: string | undefined,
  input: { cookieName: string; cookieValue: string }
): boolean {
  return (header ?? "")
    .split(";")
    .map((value) => value.trim())
    .includes(`${input.cookieName}=${input.cookieValue}`);
}

function safeRequestUrl(request: IncomingMessage, origin: string): URL | null {
  if (!origin || !request.url) {
    return null;
  }
  try {
    return new URL(request.url, origin);
  } catch {
    return null;
  }
}

function headerValue(value: string | string[] | undefined): string | null {
  return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
}

function respond(
  response: ServerResponse,
  statusCode: number,
  body: string,
  headers: Record<string, string> = {}
): void {
  response.writeHead(statusCode, {
    "content-length": Buffer.byteLength(body),
    ...headers
  });
  response.end(body);
}

function listenOnLoopback(
  server: ReturnType<typeof createServer>
): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    const handleError = (error: Error): void => {
      server.removeListener("listening", handleListening);
      rejectListen(error);
    };
    const handleListening = (): void => {
      server.removeListener("error", handleError);
      resolveListen();
    };
    server.once("error", handleError);
    server.once("listening", handleListening);
    server.listen(0, loopbackHost);
  });
}

function closeHttpsServer(
  server: ReturnType<typeof createServer>
): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error) {
        rejectClose(error);
      } else {
        resolveClose();
      }
    });
  });
}

function closeWebSocketServer(server: WebSocketServer): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error) {
        rejectClose(error);
      } else {
        resolveClose();
      }
    });
  });
}
