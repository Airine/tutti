import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import test from "node:test";
// Keep the real server handshake on the generated catalog revision without
// widening the domain client's public API for a test-only cross-package seam.
import {
  businessEventCatalogRevision,
  businessEventProtocolVersion
} from "../../../../../../../packages/events/protocol/src/index.ts";
import { WebSocketServer } from "ws";
import type { DesktopRuntimeApi } from "@preload/types";
import { createDesktopTuttidEventStreamClient } from "./createDesktopTuttidEventStreamClient.ts";

test("desktop event stream backs off across real handshake failures and restores its subscription", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  let serverStopPromise: Promise<void> | null = null;
  const stopServer = () => {
    serverStopPromise ??= (async () => {
      for (const client of server.clients) {
        client.terminate();
      }
      await closeServer(server);
    })();
    return serverStopPromise;
  };
  t.after(stopServer);

  const address = server.address() as AddressInfo;
  const connectionTimes: number[] = [];
  const requestUrls: string[] = [];
  const diagnosticEvents: unknown[] = [];
  const deliveredEvents: unknown[] = [];
  const eventDelivered = deferred<void>();

  server.on("connection", (socket, request) => {
    connectionTimes.push(performance.now());
    const connectionNumber = requestUrls.push(request.url ?? "");
    if (connectionNumber <= 2) {
      socket.send(
        JSON.stringify({
          code: `fixture_handshake_${String(connectionNumber)}`,
          kind: "error",
          message: `fixture unavailable ${String(connectionNumber)}`,
          retryable: true
        })
      );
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
    socket.on("message", (value) => {
      const frame = JSON.parse(value.toString()) as Record<string, unknown>;
      if (
        frame.kind !== "subscribe" ||
        !Array.isArray(frame.topics) ||
        !frame.topics.includes("agent.model.catalog.invalidated")
      ) {
        return;
      }

      socket.send(
        JSON.stringify({
          event: {
            emittedAt: "2026-07-13T00:00:01.000Z",
            id: "invalid-event",
            payload: { occurredAtUnixMs: 1, providers: [] },
            topic: "agent.model.catalog.invalidated",
            version: 1
          },
          kind: "event"
        })
      );
      setImmediate(() => {
        socket.send(
          JSON.stringify({
            event: {
              emittedAt: "2026-07-13T00:00:02.000Z",
              id: "recovered-event",
              payload: { occurredAtUnixMs: 2, providers: ["codex"] },
              topic: "agent.model.catalog.invalidated",
              version: 1
            },
            kind: "event"
          })
        );
      });
    });
  });

  const ticketRequests: number[] = [];
  const client = createDesktopTuttidEventStreamClient({
    async getBusinessEventStreamUrl() {
      const ticket = ticketRequests.length + 1;
      ticketRequests.push(ticket);
      return `ws://127.0.0.1:${String(address.port)}/events?ticket=${String(ticket)}`;
    },
    async logTerminalDiagnostic(
      event: Parameters<DesktopRuntimeApi["logTerminalDiagnostic"]>[0]
    ) {
      diagnosticEvents.push(event);
    }
  } as unknown as DesktopRuntimeApi);
  t.after(() => client.dispose());
  const unsubscribe = client.subscribe(
    "agent.model.catalog.invalidated",
    (event) => {
      deliveredEvents.push(event);
      eventDelivered.resolve();
    }
  );
  t.after(unsubscribe);

  await assert.rejects(withTimeout(client.connect()), /fixture unavailable 1/u);
  await withTimeout(eventDelivered.promise);

  assert.deepEqual(ticketRequests, [1, 2, 3]);
  assert.deepEqual(requestUrls, [
    "/events?ticket=1",
    "/events?ticket=2",
    "/events?ticket=3"
  ]);
  assert.equal(connectionTimes.length, 3);
  assert.ok(
    connectionTimes[1]! - connectionTimes[0]! >= 450,
    "the first default reconnect delay must remain approximately 500ms"
  );
  assert.ok(
    connectionTimes[2]! - connectionTimes[1]! >= 900,
    "the second default reconnect delay must back off to approximately 1s"
  );
  assert.equal(diagnosticEvents.length, 1);
  const diagnostic = diagnosticEvents[0] as {
    details?: { error?: unknown; ready?: unknown };
    event?: unknown;
    level?: unknown;
  };
  assert.equal(diagnostic.event, "agent.events.stream.invalid_frame");
  assert.equal(diagnostic.level, "warn");
  assert.equal(diagnostic.details?.ready, true);
  assert.match(String(diagnostic.details?.error), /invalid server frame/u);
  assert.deepEqual(deliveredEvents, [
    {
      emittedAt: "2026-07-13T00:00:02.000Z",
      id: "recovered-event",
      payload: { occurredAtUnixMs: 2, providers: ["codex"] },
      topic: "agent.model.catalog.invalidated",
      version: 1
    }
  ]);

  unsubscribe();
  client.dispose();
  await stopServer();
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error("Real event-stream WebSocket test timed out.")),
          7_000
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function closeServer(server: WebSocketServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}
