import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopRemoteAuthorizationLease } from "./desktopRemoteAuthorization.ts";
import {
  createDesktopRemoteWebSocketTicketRegistry,
  normalizeDesktopRemoteWebSocketTicketResponse,
  requestDesktopRemoteWebSocketTicket
} from "./desktopRemoteWebSocketTicket.ts";

test("remote websocket ticket registry consumes each issued URL once", () => {
  let now = 1_000;
  const registry = createDesktopRemoteWebSocketTicketRegistry(() => now);
  const url = "wss://gateway.example.test/events?ticket=one";

  registry.register(url);
  assert.equal(registry.consume(url), true);
  assert.equal(registry.consume(url), false);
  assert.throws(() => registry.register(url), /was reused/u);

  now += 30_001;
  registry.register(url);
  assert.equal(registry.consume(url), true);
});

test("remote websocket ticket registry expires and clears unconsumed URLs", () => {
  let now = 5_000;
  const registry = createDesktopRemoteWebSocketTicketRegistry(() => now);
  const first = "wss://gateway.example.test/terminal?ticket=one";
  const second = "wss://gateway.example.test/terminal?ticket=two";

  registry.register(first);
  now += 30_000;
  assert.equal(registry.consume(first), false);

  registry.register(second);
  registry.clear();
  assert.equal(registry.consume(second), false);
});

test("remote websocket ticket adapter validates the public receipt envelope", () => {
  const endpoint = "https://gateway.example.test/api/v1/ws-ticket";
  const envelope = createTicketEnvelope();
  assert.equal(
    normalizeDesktopRemoteWebSocketTicketResponse(
      envelope,
      "assignment-1",
      "events",
      "ticket-effect-0001",
      undefined,
      undefined,
      endpoint,
      "short-lived-access"
    ),
    envelope.ticket.url
  );
  assert.throws(
    () =>
      normalizeDesktopRemoteWebSocketTicketResponse(
        envelope,
        "assignment-2",
        "events",
        "ticket-effect-0001",
        undefined,
        undefined,
        endpoint,
        "short-lived-access"
      ),
    /scope does not match/u
  );
  assert.throws(
    () =>
      normalizeDesktopRemoteWebSocketTicketResponse(
        {
          ...envelope,
          receipt: { ...envelope.receipt, idempotencyKey: "other-effect" }
        },
        "assignment-1",
        "events",
        "ticket-effect-0001",
        undefined,
        undefined,
        endpoint,
        "short-lived-access"
      ),
    /scope does not match/u
  );
});

test("remote websocket ticket adapter supports terminal scope and rejects legacy strings", async () => {
  const endpoint = "https://gateway.example.test/api/v1/ws-ticket";
  const terminal = createTicketEnvelope({
    afterSeq: 7,
    channel: "terminal",
    sessionId: "terminal-1"
  });
  const registered: string[] = [];
  const authorization = createDesktopRemoteAuthorizationLease();
  const result = await requestDesktopRemoteWebSocketTicket({
    accessToken: "short-lived-access",
    assignmentId: "assignment-1",
    authorization,
    afterSeq: 7,
    channel: "terminal",
    epoch: 0,
    idempotencyKey: "ticket-effect-0001",
    register: (url) => registered.push(url),
    request: async () => terminal,
    sessionId: "terminal-1",
    signal: new AbortController().signal,
    ticketEndpoint: endpoint
  });
  assert.equal(result, terminal.ticket.url);
  assert.deepEqual(registered, [terminal.ticket.url]);

  assert.throws(
    () =>
      normalizeDesktopRemoteWebSocketTicketResponse(
        "wss://gateway.example.test/events?ticket=legacy",
        "assignment-1",
        "events",
        "legacy-effect-0001",
        undefined,
        undefined,
        endpoint,
        "short-lived-access"
      ),
    /response is invalid/u
  );
});

function createTicketEnvelope(
  overrides: {
    afterSeq?: number;
    channel?: "events" | "terminal";
    sessionId?: string;
  } = {}
) {
  const channel = overrides.channel ?? "events";
  const sessionId =
    channel === "terminal" ? (overrides.sessionId ?? "terminal-1") : undefined;
  const ticket = {
    assignmentId: "assignment-1",
    auditRecordId: "audit-ticket-1",
    channel,
    expiresAt: "2026-07-16T11:00:30.000Z",
    issuedAt: "2026-07-16T11:00:00.000Z",
    outcome: "issued",
    policyVersion: 3,
    ticketId: "ticket-1",
    url: `wss://gateway.example.test/ws/assignment-1/${channel}?ticket=ticket-1`,
    ...(overrides.afterSeq === undefined
      ? {}
      : { afterSeq: overrides.afterSeq }),
    ...(sessionId === undefined ? {} : { sessionId })
  };
  return {
    receipt: {
      assignmentId: "assignment-1",
      auditRecordId: "audit-ticket-1",
      completedAt: "2026-07-16T11:00:00.001Z",
      idempotencyKey: "ticket-effect-0001",
      operation: "websocket-ticket",
      outcome: "applied",
      requestFingerprint: `sha256:${"a".repeat(64)}`
    },
    ticket
  };
}
