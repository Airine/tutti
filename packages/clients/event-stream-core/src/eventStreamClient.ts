// Catalog-agnostic business event transport: connect, heartbeat, reconnect,
// frames, subscriptions, and connection state. Products inject their concrete
// topics and scope axes through EventStreamProtocol.

import {
  createEventStreamFrameError,
  parseEventStreamServerFrame
} from "./serverFrameParser.ts";
import {
  createEventStreamCloseError,
  defaultEventStreamSocketFactory,
  detachEventStreamSocketListeners,
  type EventStreamSocketListeners
} from "./socketLifecycle.ts";

export type EventStreamConnectionState =
  | "connected"
  | "connecting"
  | "disconnected"
  | "disposed";

export interface EventStreamSocket {
  addEventListener(type: "close", listener: (event: CloseEvent) => void): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent) => void
  ): void;
  removeEventListener(
    type: "close",
    listener: (event: CloseEvent) => void
  ): void;
  removeEventListener(type: "error", listener: (event: Event) => void): void;
  removeEventListener(
    type: "message",
    listener: (event: MessageEvent) => void
  ): void;
  close(code?: number, reason?: string): void;
  send(data: string): void;
}

export type EventStreamSocketFactory = (url: string) => EventStreamSocket;

type TimerCleanup = () => void;

export interface EventStreamHeartbeatConfig {
  pingIntervalMs: number;
  pongTimeoutMs: number;
  scheduleInterval: (callback: () => void, delayMs: number) => TimerCleanup;
  scheduleTimeout: (callback: () => void, delayMs: number) => TimerCleanup;
}

export interface EventStreamReconnectConfig {
  initialDelayMs: number;
  maxDelayMs: number;
  scheduleTimeout: (callback: () => void, delayMs: number) => TimerCleanup;
}

// Wire frame shapes. Structure is fixed; the carried event payload and the
// scope object are parameterized so each product can bind concrete types.
export type EventStreamClientFrame<TClientEvent, TScope> =
  | { kind: "subscribe"; requestId: string; topics: string[]; scope?: TScope }
  | { kind: "unsubscribe"; requestId: string; topics: string[]; scope?: TScope }
  | { kind: "publish"; requestId: string; event: TClientEvent }
  | { kind: "ping"; requestId: string; sentAt: string };

export type EventStreamServerFrame<TServerEvent> =
  | {
      kind: "ready";
      protocolVersion: number;
      catalogRevision: string;
      serverTime?: string;
    }
  | { kind: "ack"; requestId: string; acceptedAt?: string }
  | { kind: "error"; requestId?: string; code?: string; message?: string }
  | { kind: "event"; event: TServerEvent }
  | { kind: "pong"; requestId: string; sentAt?: string };

// Server events must expose the topic they belong to and (optionally) the scope
// they were published to, so the core can route + filter them.
export interface EventStreamServerEvent<TScope> {
  topic: string;
  scope?: TScope;
}

// The product-specific seam. Everything catalog-aware lives here and is injected
// into the transport core, which never imports a concrete catalog.
export interface EventStreamProtocol<TClientEvent, TScope> {
  protocolVersion: number;
  catalogRevision: string;
  // Validate-or-throw. The core casts after a successful validation.
  assertValidClientFrame(frame: unknown): void;
  assertValidServerFrame(frame: unknown): void;
  createClientEvent(topic: string, payload: unknown): TClientEvent;
  // Scope strategy (was hardcoded to workspaceId in the tutti monolith).
  normalizeScope(scope: TScope | undefined): TScope | undefined;
  // Canonical serialization of a scope for the subscription-key (scope half only;
  // the core prepends the topic).
  scopeKey(scope: TScope | undefined): string;
  eventMatchesScope(
    eventScope: TScope | undefined,
    subscriptionScope: TScope | undefined
  ): boolean;
}

export interface CreateEventStreamClientInput<TClientEvent, TScope> {
  protocol: EventStreamProtocol<TClientEvent, TScope>;
  resolveUrl: () => Promise<string> | string;
  defaultScope?: TScope;
  webSocketFactory?: EventStreamSocketFactory;
  heartbeat?: Partial<EventStreamHeartbeatConfig>;
  reconnect?: false | Partial<EventStreamReconnectConfig>;
  /**
   * Invoked when a server frame fails parsing or schema validation. After the
   * ready handshake such frames are dropped without disconnecting; without
   * this hook the drop is invisible, which hides producer/schema drift.
   */
  onInvalidFrame?: (error: Error, context: { ready: boolean }) => void;
}

export interface EventStreamClient<TServerEvent, TScope> {
  connect(): Promise<void>;
  dispose(): void;
  publishIntent(topic: string, payload: unknown): Promise<void>;
  subscribe(
    topic: string,
    listener: (event: TServerEvent) => void,
    options?: { scope?: TScope | null }
  ): () => void;
  subscribeConnectionState(
    listener: (state: EventStreamConnectionState) => void
  ): () => void;
}

interface PendingPublish {
  reject: (error: Error) => void;
  resolve: () => void;
}

interface EventSubscriptionEntry<TServerEvent, TScope> {
  listeners: Set<(event: TServerEvent) => void>;
  scope?: TScope;
  topic: string;
}

interface ActiveSocketBinding {
  generation: number;
  listeners: EventStreamSocketListeners;
  socket: EventStreamSocket;
}

const defaultHeartbeatConfig: EventStreamHeartbeatConfig = {
  pingIntervalMs: 15_000,
  pongTimeoutMs: 10_000,
  scheduleInterval: (callback, delayMs) => {
    const handle = globalThis.setInterval(callback, delayMs);
    return () => {
      globalThis.clearInterval(handle);
    };
  },
  scheduleTimeout: (callback, delayMs) => {
    const handle = globalThis.setTimeout(callback, delayMs);
    return () => {
      globalThis.clearTimeout(handle);
    };
  }
};
const handshakeFailureCloseCode = 4002;

const defaultReconnectConfig: EventStreamReconnectConfig = {
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  scheduleTimeout: (callback, delayMs) => {
    const handle = globalThis.setTimeout(callback, delayMs);
    return () => {
      globalThis.clearTimeout(handle);
    };
  }
};

export function createEventStreamClient<
  TClientEvent,
  TServerEvent extends EventStreamServerEvent<TScope>,
  TScope
>(
  input: CreateEventStreamClientInput<TClientEvent, TScope>
): EventStreamClient<TServerEvent, TScope> {
  const { protocol } = input;
  const onInvalidFrame = input.onInvalidFrame;
  const webSocketFactory =
    input.webSocketFactory ?? defaultEventStreamSocketFactory;
  const heartbeat = {
    ...defaultHeartbeatConfig,
    ...input.heartbeat
  };
  const defaultScope = protocol.normalizeScope(input.defaultScope);
  const subscriptions = new Map<
    string,
    EventSubscriptionEntry<TServerEvent, TScope>
  >();
  const pendingPublishes = new Map<string, PendingPublish>();
  const connectionStateListeners = new Set<
    (state: EventStreamConnectionState) => void
  >();
  const reconnect =
    input.reconnect === false
      ? null
      : {
          ...defaultReconnectConfig,
          ...input.reconnect
        };
  let socket: EventStreamSocket | null = null;
  let activeSocketBinding: ActiveSocketBinding | null = null;
  let abortPendingConnection: ((error: Error) => void) | null = null;
  let connectPromise: Promise<void> | null = null;
  let ready = false;
  let disposed = false;
  let socketGeneration = 0;
  let nextRequestID = 1;
  let heartbeatIntervalCleanup: TimerCleanup | null = null;
  let pongTimeoutCleanup: TimerCleanup | null = null;
  let reconnectCleanup: TimerCleanup | null = null;
  let reconnectAttempt = 0;
  let awaitingPong = false;

  return {
    connect() {
      return connectInternal();
    },
    dispose() {
      if (disposed) {
        return;
      }

      disposed = true;
      socketGeneration += 1;
      cancelReconnect();
      const activeSocket = socket;
      if (activeSocketBinding) {
        detachEventStreamSocketListeners(
          activeSocketBinding.socket,
          activeSocketBinding.listeners
        );
        activeSocketBinding = null;
      }

      const disposeError = new Error("Event stream was disposed.");
      const abortConnection = abortPendingConnection;
      abortPendingConnection = null;
      connectPromise = null;
      ready = false;
      stopHeartbeat();
      rejectPendingPublishes(disposeError);
      abortConnection?.(disposeError);
      socket = null;
      subscriptions.clear();
      activeSocket?.close(1000, "disposed");
      notifyConnectionState("disposed");
      connectionStateListeners.clear();
    },
    async publishIntent(topic, payload) {
      await this.connect();

      const activeSocket = socket;
      if (!activeSocket || !ready) {
        throw new Error("Event stream is not connected.");
      }

      const requestId = createRequestID();
      const completion = createPendingPublishCompletion(requestId);
      pendingPublishes.set(requestId, completion);

      const frame: EventStreamClientFrame<TClientEvent, TScope> = {
        event: protocol.createClientEvent(topic, payload),
        kind: "publish",
        requestId
      };
      protocol.assertValidClientFrame(frame);
      activeSocket.send(JSON.stringify(frame));

      return await completion.promise;
    },
    subscribe(topic, listener, options) {
      const scope =
        options?.scope === null
          ? undefined
          : protocol.normalizeScope(options?.scope ?? defaultScope);
      const key = createSubscriptionKey(topic, scope);
      let subscription = subscriptions.get(key);
      if (!subscription) {
        subscription = {
          listeners: new Set(),
          scope,
          topic
        };
        subscriptions.set(key, subscription);
      }

      subscription.listeners.add(listener);
      flushSubscription(subscription);

      return () => {
        const currentSubscription = subscriptions.get(key);
        if (!currentSubscription) {
          return;
        }

        currentSubscription.listeners.delete(listener);
        if (currentSubscription.listeners.size === 0) {
          subscriptions.delete(key);
          flushUnsubscription(currentSubscription);
        }
      };
    },
    subscribeConnectionState(listener) {
      connectionStateListeners.add(listener);
      return () => {
        connectionStateListeners.delete(listener);
      };
    }
  };

  function connectInternal(): Promise<void> {
    if (disposed) {
      return Promise.reject(new Error("Event stream was disposed."));
    }
    cancelReconnect();
    if (connectPromise) {
      return connectPromise;
    }

    const connectionGeneration = ++socketGeneration;
    const connectionAttempt = (async () => {
      notifyConnectionState("connecting");
      if (!isConnectionGenerationCurrent(connectionGeneration)) {
        throw createInactiveConnectionError();
      }
      const url = await input.resolveUrl();
      if (!isConnectionGenerationCurrent(connectionGeneration)) {
        throw createInactiveConnectionError();
      }
      const nextSocket = webSocketFactory(url);
      if (!isConnectionGenerationCurrent(connectionGeneration)) {
        nextSocket.close(1000, disposed ? "disposed" : "superseded");
        throw createInactiveConnectionError();
      }
      socket = nextSocket;
      ready = false;

      return await new Promise<void>((resolve, reject) => {
        let settled = false;
        let listeners: EventStreamSocketListeners | null = null;

        const rejectConnection = (error: Error): boolean => {
          if (settled) {
            return false;
          }

          settled = true;
          detachEventStreamSocketListeners(nextSocket, listeners);
          listeners = null;
          clearActiveSocketBinding(nextSocket, connectionGeneration);
          if (abortPendingConnection === abortConnection) {
            abortPendingConnection = null;
          }
          resetSocketState(nextSocket);
          reject(error);
          return true;
        };
        const abortConnection = (error: Error) => {
          rejectConnection(error);
        };
        const fail = (error: Error) => {
          if (
            !isSocketConnectionCurrent(nextSocket, connectionGeneration) ||
            !rejectConnection(error)
          ) {
            return;
          }

          nextSocket.close(handshakeFailureCloseCode, "handshake_failed");
          scheduleReconnect();
        };

        const messageListener = (event: MessageEvent) => {
          if (!isSocketConnectionCurrent(nextSocket, connectionGeneration)) {
            return;
          }

          const parsedFrame = parseEventStreamServerFrame<TServerEvent>(
            event.data,
            protocol
          );
          if (!isSocketConnectionCurrent(nextSocket, connectionGeneration)) {
            return;
          }
          if (!parsedFrame.ok) {
            try {
              onInvalidFrame?.(parsedFrame.error, { ready });
            } catch {
              // Diagnostics must never affect the transport.
            }
            if (!isSocketConnectionCurrent(nextSocket, connectionGeneration)) {
              return;
            }
            if (!ready) {
              fail(parsedFrame.error);
            }
            return;
          }

          const frame = parsedFrame.frame;

          if (!ready) {
            if (frame.kind !== "ready") {
              fail(
                frame.kind === "error"
                  ? createEventStreamFrameError(frame)
                  : new Error(
                      `Event stream received an unexpected ${frame.kind} frame before ready.`
                    )
              );
              return;
            }

            if (frame.protocolVersion !== protocol.protocolVersion) {
              fail(
                new Error(
                  `Event stream protocol version mismatch. Expected ${String(protocol.protocolVersion)}, received ${String(frame.protocolVersion)}.`
                )
              );
              return;
            }

            if (frame.catalogRevision !== protocol.catalogRevision) {
              fail(
                new Error(
                  `Event stream catalog revision mismatch. Expected ${protocol.catalogRevision}, received ${frame.catalogRevision}.`
                )
              );
              return;
            }

            ready = true;
            reconnectAttempt = 0;
            flushSubscriptions();
            if (!isSocketConnectionCurrent(nextSocket, connectionGeneration)) {
              return;
            }
            startHeartbeat(nextSocket, connectionGeneration);
            notifyConnectionState("connected");
            if (!settled) {
              settled = true;
              if (abortPendingConnection === abortConnection) {
                abortPendingConnection = null;
              }
              resolve();
            }
            return;
          }

          handleServerFrame(frame, nextSocket, connectionGeneration);
        };
        const errorListener = () => {
          if (!isSocketConnectionCurrent(nextSocket, connectionGeneration)) {
            return;
          }
          if (!ready) {
            fail(new Error("Event stream connection failed."));
          }
        };
        const closeListener = (event: CloseEvent) => {
          if (!isSocketConnectionCurrent(nextSocket, connectionGeneration)) {
            return;
          }
          const closeError = createEventStreamCloseError(event);
          if (!ready) {
            fail(closeError);
            return;
          }

          detachEventStreamSocketListeners(nextSocket, listeners);
          listeners = null;
          clearActiveSocketBinding(nextSocket, connectionGeneration);
          resetSocketState(nextSocket);
          rejectPendingPublishes(closeError);
          scheduleReconnect();
        };

        listeners = {
          close: closeListener,
          error: errorListener,
          message: messageListener
        };
        activeSocketBinding = {
          generation: connectionGeneration,
          listeners,
          socket: nextSocket
        };
        abortPendingConnection = abortConnection;

        nextSocket.addEventListener("message", messageListener);
        nextSocket.addEventListener("error", errorListener);
        nextSocket.addEventListener("close", closeListener);
      });
    })();
    connectPromise = connectionAttempt;
    // URL resolution and socket construction happen before listeners exist.
    // Reset them here so a rejected ticket request can obtain a fresh ticket on
    // reconnect; handshake failures already reset through fail().
    void connectionAttempt.catch(() => {
      if (connectPromise !== connectionAttempt) {
        return;
      }
      connectPromise = null;
      ready = false;
      if (!disposed) {
        notifyConnectionState("disconnected");
        scheduleReconnect();
      }
    });
    return connectionAttempt;
  }

  function createRequestID(): string {
    return String(nextRequestID++);
  }

  function createSubscriptionKey(
    topic: string,
    scope: TScope | undefined
  ): string {
    return `${topic}\n${protocol.scopeKey(scope)}`;
  }

  function createPendingPublishCompletion(requestId: string): PendingPublish & {
    promise: Promise<void>;
  } {
    let rejectFn: (error: Error) => void = () => {};
    let resolveFn: () => void = () => {};
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = () => {
        pendingPublishes.delete(requestId);
        resolve();
      };
      rejectFn = (error) => {
        pendingPublishes.delete(requestId);
        reject(error);
      };
    });

    return {
      promise,
      reject: rejectFn,
      resolve: resolveFn
    };
  }

  function flushSubscriptions() {
    if (disposed || !socket || !ready) {
      return;
    }

    for (const subscription of subscriptions.values()) {
      flushSubscription(subscription);
    }
  }

  function flushSubscription(
    subscription: EventSubscriptionEntry<TServerEvent, TScope>
  ): void {
    if (disposed || !socket || !ready) {
      return;
    }
    const subscribeFrame: EventStreamClientFrame<TClientEvent, TScope> = {
      kind: "subscribe",
      requestId: createRequestID(),
      topics: [subscription.topic]
    };
    if (subscription.scope) {
      subscribeFrame.scope = subscription.scope;
    }
    protocol.assertValidClientFrame(subscribeFrame);
    socket.send(JSON.stringify(subscribeFrame));
  }

  function flushUnsubscription(
    subscription: EventSubscriptionEntry<TServerEvent, TScope>
  ): void {
    if (disposed || !socket || !ready) {
      return;
    }
    const unsubscribeFrame: EventStreamClientFrame<TClientEvent, TScope> = {
      kind: "unsubscribe",
      requestId: createRequestID(),
      topics: [subscription.topic]
    };
    if (subscription.scope) {
      unsubscribeFrame.scope = subscription.scope;
    }
    protocol.assertValidClientFrame(unsubscribeFrame);
    socket.send(JSON.stringify(unsubscribeFrame));
  }

  function handleServerFrame(
    frame: EventStreamServerFrame<TServerEvent>,
    activeSocket: EventStreamSocket,
    generation: number
  ): void {
    if (!isSocketConnectionCurrent(activeSocket, generation)) {
      return;
    }

    switch (frame.kind) {
      case "ack": {
        pendingPublishes.get(frame.requestId)?.resolve();
        return;
      }
      case "error": {
        if (frame.requestId) {
          pendingPublishes
            .get(frame.requestId)
            ?.reject(createEventStreamFrameError(frame));
        }
        return;
      }
      case "event": {
        for (const subscription of subscriptions.values()) {
          if (!isSocketConnectionCurrent(activeSocket, generation)) {
            return;
          }
          if (
            subscription.topic !== frame.event.topic ||
            !protocol.eventMatchesScope(frame.event.scope, subscription.scope)
          ) {
            continue;
          }
          for (const topicListener of subscription.listeners) {
            if (!isSocketConnectionCurrent(activeSocket, generation)) {
              return;
            }
            topicListener(frame.event);
          }
        }
        return;
      }
      case "pong":
        resolveHeartbeatPong();
        return;
      case "ready":
        return;
    }
  }

  function rejectPendingPublishes(error: Error): void {
    for (const pendingPublish of pendingPublishes.values()) {
      pendingPublish.reject(error);
    }
    pendingPublishes.clear();
  }

  function resetSocketState(nextSocket: EventStreamSocket): void {
    if (socket === nextSocket) {
      socket = null;
    }
    connectPromise = null;
    ready = false;
    stopHeartbeat();
    if (!disposed) {
      notifyConnectionState("disconnected");
    }
  }

  function startHeartbeat(
    activeSocket: EventStreamSocket,
    generation: number
  ): void {
    stopHeartbeat();
    heartbeatIntervalCleanup = heartbeat.scheduleInterval(() => {
      if (
        !isSocketConnectionCurrent(activeSocket, generation) ||
        !ready ||
        awaitingPong
      ) {
        return;
      }

      const pingFrame: EventStreamClientFrame<TClientEvent, TScope> = {
        kind: "ping",
        requestId: createRequestID(),
        sentAt: new Date().toISOString()
      };
      protocol.assertValidClientFrame(pingFrame);
      activeSocket.send(JSON.stringify(pingFrame));
      awaitingPong = true;
      pongTimeoutCleanup = heartbeat.scheduleTimeout(() => {
        if (
          !isSocketConnectionCurrent(activeSocket, generation) ||
          !awaitingPong
        ) {
          return;
        }

        activeSocket.close(4000, "heartbeat_timeout");
      }, heartbeat.pongTimeoutMs);
    }, heartbeat.pingIntervalMs);
  }

  function resolveHeartbeatPong(): void {
    awaitingPong = false;
    if (pongTimeoutCleanup) {
      pongTimeoutCleanup();
      pongTimeoutCleanup = null;
    }
  }

  function stopHeartbeat(): void {
    awaitingPong = false;
    if (heartbeatIntervalCleanup) {
      heartbeatIntervalCleanup();
      heartbeatIntervalCleanup = null;
    }
    if (pongTimeoutCleanup) {
      pongTimeoutCleanup();
      pongTimeoutCleanup = null;
    }
  }

  function scheduleReconnect(): void {
    if (!reconnect || disposed || reconnectCleanup !== null) {
      return;
    }
    reconnectAttempt += 1;
    const delayMs = Math.min(
      reconnect.initialDelayMs * 2 ** Math.max(0, reconnectAttempt - 1),
      reconnect.maxDelayMs
    );
    reconnectCleanup = reconnect.scheduleTimeout(() => {
      reconnectCleanup = null;
      void connectInternal().catch(() => {
        scheduleReconnect();
      });
    }, delayMs);
  }

  function cancelReconnect(): void {
    if (!reconnectCleanup) {
      return;
    }
    reconnectCleanup();
    reconnectCleanup = null;
  }

  function notifyConnectionState(state: EventStreamConnectionState): void {
    if (disposed && state !== "disposed") {
      return;
    }
    for (const listener of [...connectionStateListeners]) {
      try {
        listener(state);
      } catch {
        // Observers must never interrupt cleanup or later observers.
      }
      if (disposed && state !== "disposed") {
        return;
      }
    }
  }

  function clearActiveSocketBinding(
    activeSocket: EventStreamSocket,
    generation: number
  ): void {
    if (
      activeSocketBinding?.socket === activeSocket &&
      activeSocketBinding.generation === generation
    ) {
      activeSocketBinding = null;
    }
  }

  function isConnectionGenerationCurrent(generation: number): boolean {
    return !disposed && socketGeneration === generation;
  }

  function isSocketConnectionCurrent(
    activeSocket: EventStreamSocket,
    generation: number
  ): boolean {
    return isConnectionGenerationCurrent(generation) && socket === activeSocket;
  }

  function createInactiveConnectionError(): Error {
    return new Error(
      disposed
        ? "Event stream was disposed."
        : "Event stream connection attempt was superseded."
    );
  }
}
