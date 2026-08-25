import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import { createTerminalNodeFeature } from "@tutti-os/workspace-terminal";
import type { DesktopHostFilesApi, DesktopRuntimeApi } from "@preload/types";
import { acquireTerminalSessionController } from "../../../../../../../../../../packages/workspace/terminal/src/core/sessionController.ts";
import { createDesktopWorkspaceTerminalAdapter } from "./desktopWorkspaceTerminalAdapter.ts";

const workspaceId = "assignment-real-socket";
const sessionId = "terminal-real-socket";

test("desktop terminal adapter exchanges sequenced frames over a real WebSocket", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(async () => {
    for (const client of server.clients) {
      client.terminate();
    }
    await closeServer(server);
  });
  const address = server.address() as AddressInfo;
  const streamUrl = `ws://127.0.0.1:${address.port}/terminals/${sessionId}?afterSeq=6`;
  const receivedFrames: Array<Record<string, unknown>> = [];
  const detachFrame = deferred<void>();

  server.on("connection", (socket, request) => {
    assert.equal(request.url, `/terminals/${sessionId}?afterSeq=6`);
    let inputObserved = false;
    let resizeObserved = false;
    socket.on("message", (value) => {
      const frame = JSON.parse(value.toString()) as Record<string, unknown>;
      receivedFrames.push(frame);
      inputObserved ||=
        frame.type === "input" &&
        frame.data === "printf adapter-real-socket\\n" &&
        frame.encoding === "utf8";
      resizeObserved ||=
        frame.type === "resize" && frame.cols === 120 && frame.rows === 40;
      if (frame.type === "detach") {
        detachFrame.resolve();
        return;
      }
      if (inputObserved && resizeObserved) {
        socket.send(
          JSON.stringify({
            data: "adapter-real-socket-ready\\n",
            seq: 7,
            sessionId,
            type: "output"
          })
        );
        inputObserved = false;
        resizeObserved = false;
      }
    });
  });

  const streamUrlRequests: unknown[] = [];
  const adapter = createDesktopWorkspaceTerminalAdapter({
    hostFilesApi: {} as DesktopHostFilesApi,
    platformApi: { resolveDroppedPaths: () => [] },
    runtimeApi: {
      async getTerminalStreamUrl(
        input: Parameters<DesktopRuntimeApi["getTerminalStreamUrl"]>[0]
      ) {
        streamUrlRequests.push(input);
        return streamUrl;
      },
      async logTerminalDiagnostic() {}
    } as unknown as DesktopRuntimeApi,
    terminalTitle: "Terminal",
    tuttidClient: createTuttidClient(),
    workspaceId
  });
  t.after(() => adapter.dispose());

  const output = deferred<{ data: string; seq?: number; sessionId: string }>();
  const unsubscribe = adapter.transport.onData((event) => {
    output.resolve(event);
  });
  t.after(unsubscribe);

  await adapter.transport.attach({
    afterSeq: 6,
    clientId: "client-1",
    sessionId
  });
  await adapter.transport.write({
    data: "printf adapter-real-socket\\n",
    encoding: "utf8",
    sessionId
  });
  await adapter.transport.resize({ cols: 120, rows: 40, sessionId });
  assert.deepEqual(await withTimeout(output.promise), {
    data: "adapter-real-socket-ready\\n",
    seq: 7,
    sessionId
  });

  await adapter.transport.detach({ clientId: "client-1", sessionId });
  await withTimeout(detachFrame.promise);
  assert.deepEqual(streamUrlRequests, [
    { afterSeq: 6, sessionId, workspaceId }
  ]);
  assert.deepEqual(
    receivedFrames.map((frame) => frame.type),
    ["input", "resize", "detach"]
  );
});

test("terminal recovery controller reconnects the desktop adapter with the latest sequence", async (t) => {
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
  const streamUrlRequests: Array<{
    afterSeq?: number;
    sessionId: string;
    workspaceId: string;
  }> = [];
  const requestUrls: string[] = [];
  const receivedOutput: Array<{ data: string; seq?: number }> = [];
  const reconnected = deferred<void>();
  let closeFirstSocket: (() => void) | null = null;
  let latestSeq = 6;

  server.on("connection", (socket, request) => {
    const connectionNumber = requestUrls.push(request.url ?? "");
    if (connectionNumber === 1) {
      latestSeq = 7;
      closeFirstSocket = () => socket.close(1012, "fixture-reconnect");
      socket.send(
        JSON.stringify({
          data: "first-stream-output\n",
          seq: latestSeq,
          sessionId,
          type: "output"
        })
      );
      return;
    }
    if (connectionNumber === 2) {
      latestSeq = 8;
      socket.send(
        JSON.stringify({
          data: "reconnected-stream-output\n",
          seq: latestSeq,
          sessionId,
          type: "output"
        })
      );
      reconnected.resolve();
    }
  });

  const adapter = createDesktopWorkspaceTerminalAdapter({
    hostFilesApi: {} as DesktopHostFilesApi,
    platformApi: { resolveDroppedPaths: () => [] },
    runtimeApi: {
      async getTerminalStreamUrl(
        input: Parameters<DesktopRuntimeApi["getTerminalStreamUrl"]>[0]
      ) {
        streamUrlRequests.push(input);
        const url = new URL(
          `ws://127.0.0.1:${address.port}/terminals/${sessionId}`
        );
        url.searchParams.set("afterSeq", String(input.afterSeq ?? 0));
        url.searchParams.set("ticket", String(streamUrlRequests.length));
        return url.toString();
      },
      async logTerminalDiagnostic() {}
    } as unknown as DesktopRuntimeApi,
    terminalTitle: "Terminal",
    tuttidClient: createTuttidClient({
      getSnapshot() {
        return {
          data: `snapshot-through-${latestSeq}\n`,
          toSeq: latestSeq,
          truncated: false
        };
      }
    }),
    workspaceId
  });
  t.after(() => adapter.dispose());
  const unsubscribe = adapter.transport.onData((event) => {
    receivedOutput.push({ data: event.data, seq: event.seq });
    if (event.seq === 7) {
      const close = closeFirstSocket;
      closeFirstSocket = null;
      close?.();
    }
  });
  t.after(unsubscribe);
  const feature = createTerminalNodeFeature({
    closeGuard: adapter.closeGuard,
    dropInput: adapter.dropInput,
    launchService: adapter.launchService,
    linkHandler: adapter.linkHandler,
    transport: adapter.transport
  });
  // The production Workbench lease is a retain/release wrapper around this
  // controller. Import the core directly in this cross-package integration
  // test so Node's type-stripping runner does not have to load React TSX.
  const controller = acquireTerminalSessionController({
    feature,
    nodeId: "terminal-real-socket-node",
    reconnect: {
      initialDelayMs: 10,
      maxDelayMs: 40
    },
    retainMs: 0,
    sessionId
  });
  controller.retain();
  t.after(() => controller.release());

  await withTimeout(reconnected.promise);
  await waitFor(() => receivedOutput.some((event) => event.seq === 8));

  assert.deepEqual(streamUrlRequests, [
    { afterSeq: 6, sessionId, workspaceId },
    { afterSeq: 7, sessionId, workspaceId }
  ]);
  assert.deepEqual(requestUrls, [
    `/terminals/${sessionId}?afterSeq=6&ticket=1`,
    `/terminals/${sessionId}?afterSeq=7&ticket=2`
  ]);
  assert.deepEqual(receivedOutput, [
    { data: "first-stream-output\n", seq: 7 },
    { data: "reconnected-stream-output\n", seq: 8 }
  ]);

  controller.release();
  unsubscribe();
  adapter.dispose();
  await stopServer();
});

function createTuttidClient(input?: {
  getSnapshot?(): {
    data: string;
    toSeq: number;
    truncated: boolean;
  };
}): TuttidClient {
  return {
    async getWorkspaceTerminal() {
      return {
        cols: 80,
        createdAt: new Date(0).toISOString(),
        cwd: "/workspace",
        endedAt: null,
        id: sessionId,
        lastError: null,
        profileId: null,
        rows: 24,
        runtimeKind: "container",
        status: "running",
        title: "Terminal",
        updatedAt: new Date(0).toISOString(),
        workspaceId
      };
    },
    async getWorkspaceTerminalSnapshot() {
      return (
        input?.getSnapshot?.() ?? {
          data: "",
          toSeq: 0,
          truncated: false
        }
      );
    }
  } as unknown as TuttidClient;
}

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
          () => reject(new Error("Real terminal WebSocket test timed out.")),
          5_000
        );
      })
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Real terminal WebSocket condition timed out.");
}

function closeServer(server: WebSocketServer): Promise<void> {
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
