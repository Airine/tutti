import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventStreamClient,
  type EventStreamProtocol,
  type EventStreamReconnectConfig,
  type EventStreamServerEvent,
  type EventStreamSocket
} from "./eventStreamClient.ts";

interface TestClientEvent {
  payload: unknown;
  topic: string;
}

interface TestScope {
  id: string;
}

interface TestServerEvent extends EventStreamServerEvent<TestScope> {
  value: string;
}

const testProtocol: EventStreamProtocol<TestClientEvent, TestScope> = {
  catalogRevision: "test-catalog",
  protocolVersion: 1,
  assertValidClientFrame(frame) {
    void frame;
  },
  assertValidServerFrame(frame) {
    void frame;
  },
  createClientEvent(topic, payload) {
    return { payload, topic };
  },
  eventMatchesScope(eventScope, subscriptionScope) {
    return !subscriptionScope || eventScope?.id === subscriptionScope.id;
  },
  normalizeScope(scope) {
    return scope;
  },
  scopeKey(scope) {
    return scope?.id ?? "";
  }
};

test("dispose rejects an in-flight handshake and ignores queued ready and close callbacks", async () => {
  const sockets: RacyEventStreamSocket[] = [];
  const reconnectScheduler = new RacyReconnectScheduler();
  const connectionStates: string[] = [];
  let resolveCalls = 0;
  const client = createEventStreamClient<
    TestClientEvent,
    TestServerEvent,
    TestScope
  >({
    protocol: testProtocol,
    reconnect: reconnectScheduler.config,
    resolveUrl() {
      resolveCalls += 1;
      return "wss://gateway.example.test/events?ticket=one";
    },
    webSocketFactory(url) {
      const socket = new RacyEventStreamSocket(url);
      sockets.push(socket);
      return socket;
    }
  });
  client.subscribeConnectionState((state) => {
    connectionStates.push(state);
  });

  const connection = client.connect();
  await Promise.resolve();
  const socket = sockets[0];
  assert.ok(socket);

  client.dispose();
  assert.equal(socket.activeListenerCount(), 0);
  socket.emitQueuedMessage(readyFrame());
  socket.emitQueuedClose(1006, "late close");

  await assert.rejects(connection, /disposed/u);
  assert.equal(resolveCalls, 1);
  assert.equal(reconnectScheduler.activeTimeoutCount(), 0);
  assert.deepEqual(connectionStates, ["connecting", "disposed"]);
});

test("dispose prevents queued socket events from dispatching or reconnecting", async () => {
  const sockets: RacyEventStreamSocket[] = [];
  const reconnectScheduler = new RacyReconnectScheduler();
  const connectionStates: string[] = [];
  const receivedEvents: TestServerEvent[] = [];
  let resolveCalls = 0;
  const client = createEventStreamClient<
    TestClientEvent,
    TestServerEvent,
    TestScope
  >({
    protocol: testProtocol,
    reconnect: reconnectScheduler.config,
    resolveUrl() {
      resolveCalls += 1;
      return `wss://gateway.example.test/events?ticket=${String(resolveCalls)}`;
    },
    webSocketFactory(url) {
      const socket = new RacyEventStreamSocket(url);
      sockets.push(socket);
      return socket;
    }
  });
  client.subscribeConnectionState((state) => {
    connectionStates.push(state);
  });
  client.subscribe("test.updated", (event) => {
    receivedEvents.push(event);
  });

  const connection = client.connect();
  await Promise.resolve();
  const socket = sockets[0];
  assert.ok(socket);
  socket.emitMessage(readyFrame());
  await connection;

  client.dispose();
  socket.emitQueuedMessage({
    event: {
      topic: "test.updated",
      value: "late"
    },
    kind: "event"
  });
  socket.emitQueuedMessage(readyFrame());
  socket.emitQueuedClose(1006, "late close");
  reconnectScheduler.runAllIncludingCancelled();
  await Promise.resolve();

  assert.deepEqual(receivedEvents, []);
  assert.equal(resolveCalls, 1);
  assert.equal(sockets.length, 1);
  assert.equal(reconnectScheduler.activeTimeoutCount(), 0);
  assert.deepEqual(connectionStates, ["connecting", "connected", "disposed"]);
});

test("dispose closes the socket and notifies remaining observers when a state listener throws", async () => {
  const sockets: RacyEventStreamSocket[] = [];
  const observedStates: string[] = [];
  const client = createEventStreamClient<
    TestClientEvent,
    TestServerEvent,
    TestScope
  >({
    protocol: testProtocol,
    reconnect: false,
    resolveUrl: () => "wss://gateway.example.test/events?ticket=one",
    webSocketFactory(url) {
      const socket = new RacyEventStreamSocket(url);
      sockets.push(socket);
      return socket;
    }
  });
  client.subscribeConnectionState((state) => {
    if (state === "disposed") {
      throw new Error("observer failed");
    }
  });
  client.subscribeConnectionState((state) => {
    observedStates.push(state);
  });

  const connection = client.connect();
  await Promise.resolve();
  const socket = sockets[0];
  assert.ok(socket);
  socket.emitMessage(readyFrame());
  await connection;

  assert.doesNotThrow(() => client.dispose());
  assert.deepEqual(socket.closeCalls, [{ code: 1000, reason: "disposed" }]);
  assert.equal(socket.activeListenerCount(), 0);
  assert.deepEqual(observedStates, ["connecting", "connected", "disposed"]);
  await assert.rejects(client.connect(), /disposed/u);
});

test("disposing from the connecting notification prevents ticket resolution", async () => {
  const reconnectScheduler = new RacyReconnectScheduler();
  let resolveCalls = 0;
  const client = createEventStreamClient<
    TestClientEvent,
    TestServerEvent,
    TestScope
  >({
    protocol: testProtocol,
    reconnect: reconnectScheduler.config,
    resolveUrl() {
      resolveCalls += 1;
      return "wss://gateway.example.test/events?ticket=unused";
    }
  });
  client.subscribeConnectionState((state) => {
    if (state === "connecting") {
      client.dispose();
    }
  });

  await assert.rejects(client.connect(), /disposed/u);
  reconnectScheduler.runAllIncludingCancelled();
  await Promise.resolve();

  assert.equal(resolveCalls, 0);
  assert.equal(reconnectScheduler.activeTimeoutCount(), 0);
});

test("a cancelled reconnect callback cannot resolve a new ticket after dispose", async () => {
  const sockets: RacyEventStreamSocket[] = [];
  const reconnectScheduler = new RacyReconnectScheduler();
  let resolveCalls = 0;
  const client = createEventStreamClient<
    TestClientEvent,
    TestServerEvent,
    TestScope
  >({
    protocol: testProtocol,
    reconnect: reconnectScheduler.config,
    resolveUrl() {
      resolveCalls += 1;
      return `wss://gateway.example.test/events?ticket=${String(resolveCalls)}`;
    },
    webSocketFactory(url) {
      const socket = new RacyEventStreamSocket(url);
      sockets.push(socket);
      return socket;
    }
  });

  const connection = client.connect();
  await Promise.resolve();
  const socket = sockets[0];
  assert.ok(socket);
  socket.emitMessage(readyFrame());
  await connection;

  socket.emitClose(1006, "network lost");
  assert.equal(reconnectScheduler.activeTimeoutCount(), 1);
  client.dispose();
  reconnectScheduler.runAllIncludingCancelled();
  await Promise.resolve();

  assert.equal(resolveCalls, 1);
  assert.equal(sockets.length, 1);
  assert.equal(reconnectScheduler.activeTimeoutCount(), 0);
});

function readyFrame() {
  return {
    catalogRevision: testProtocol.catalogRevision,
    kind: "ready",
    protocolVersion: testProtocol.protocolVersion
  } as const;
}

class RacyReconnectScheduler {
  private readonly activeCallbacks = new Set<() => void>();
  private readonly queuedCallbacks: Array<() => void> = [];

  readonly config: EventStreamReconnectConfig = {
    initialDelayMs: 1,
    maxDelayMs: 1,
    scheduleTimeout: (callback) => {
      this.activeCallbacks.add(callback);
      this.queuedCallbacks.push(callback);
      return () => {
        this.activeCallbacks.delete(callback);
      };
    }
  };

  activeTimeoutCount(): number {
    return this.activeCallbacks.size;
  }

  runAllIncludingCancelled(): void {
    const callbacks = this.queuedCallbacks.splice(0);
    this.activeCallbacks.clear();
    for (const callback of callbacks) {
      callback();
    }
  }
}

type CloseListener = (event: CloseEvent) => void;
type ErrorListener = (event: Event) => void;
type MessageListener = (event: MessageEvent) => void;

class RacyEventStreamSocket implements EventStreamSocket {
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  readonly sent: string[] = [];
  readonly url: string;

  private readonly activeCloseListeners = new Set<CloseListener>();
  private readonly activeErrorListeners = new Set<ErrorListener>();
  private readonly activeMessageListeners = new Set<MessageListener>();
  private readonly queuedCloseListeners = new Set<CloseListener>();
  private readonly queuedErrorListeners = new Set<ErrorListener>();
  private readonly queuedMessageListeners = new Set<MessageListener>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: "close", listener: CloseListener): void;
  addEventListener(type: "error", listener: ErrorListener): void;
  addEventListener(type: "message", listener: MessageListener): void;
  addEventListener(
    type: "close" | "error" | "message",
    listener: CloseListener | ErrorListener | MessageListener
  ): void {
    if (type === "close") {
      this.activeCloseListeners.add(listener as CloseListener);
      this.queuedCloseListeners.add(listener as CloseListener);
      return;
    }
    if (type === "error") {
      this.activeErrorListeners.add(listener as ErrorListener);
      this.queuedErrorListeners.add(listener as ErrorListener);
      return;
    }
    this.activeMessageListeners.add(listener as MessageListener);
    this.queuedMessageListeners.add(listener as MessageListener);
  }

  removeEventListener(type: "close", listener: CloseListener): void;
  removeEventListener(type: "error", listener: ErrorListener): void;
  removeEventListener(type: "message", listener: MessageListener): void;
  removeEventListener(
    type: "close" | "error" | "message",
    listener: CloseListener | ErrorListener | MessageListener
  ): void {
    if (type === "close") {
      this.activeCloseListeners.delete(listener as CloseListener);
      return;
    }
    if (type === "error") {
      this.activeErrorListeners.delete(listener as ErrorListener);
      return;
    }
    this.activeMessageListeners.delete(listener as MessageListener);
  }

  activeListenerCount(): number {
    return (
      this.activeCloseListeners.size +
      this.activeErrorListeners.size +
      this.activeMessageListeners.size
    );
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
  }

  emitClose(code: number, reason: string): void {
    const event = { code, reason } as CloseEvent;
    for (const listener of this.activeCloseListeners) {
      listener(event);
    }
  }

  emitMessage(payload: unknown): void {
    const event = { data: JSON.stringify(payload) } as MessageEvent;
    for (const listener of this.activeMessageListeners) {
      listener(event);
    }
  }

  emitQueuedClose(code: number, reason: string): void {
    const event = { code, reason } as CloseEvent;
    for (const listener of this.queuedCloseListeners) {
      listener(event);
    }
  }

  emitQueuedMessage(payload: unknown): void {
    const event = { data: JSON.stringify(payload) } as MessageEvent;
    for (const listener of this.queuedMessageListeners) {
      listener(event);
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }
}
