import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type {
  TerminalCloseGuardResult,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalLaunchInput,
  TerminalMetadataEvent,
  TerminalNodeExternalState,
  TerminalSessionDescriptor,
  TerminalSnapshot,
  TerminalStateEvent,
  TerminalTransport,
  TerminalTransportAttachInput,
  TerminalTransportDetachInput,
  TerminalTransportResizeInput,
  TerminalTransportSnapshotInput,
  TerminalTransportWriteInput
} from "@tutti-os/workspace-terminal/contracts";
import { logDesktopTerminalEvent } from "../desktopTerminalLogging.ts";
import type {
  CreateDesktopWorkspaceTerminalAdapterInput,
  DesktopWorkspaceTerminalAdapter
} from "./desktopWorkspaceTerminalAdapterContracts.ts";
import {
  decodeTerminalBytesBase64,
  parseTerminalWebSocketFrame
} from "./desktopWorkspaceTerminalFrames.ts";
import {
  closeTerminalSocket,
  createDesktopWorkspaceTerminalSocketLifecycle,
  encodeTerminalBinaryWebSocketPayload,
  terminalAdapterErrorMessage,
  waitForTerminalWebSocketOpen
} from "./desktopWorkspaceTerminalSocketLifecycle.ts";
import {
  isMissingTerminalError,
  shellQuoteTerminalDropPath,
  toTerminalSessionDescriptor
} from "./desktopWorkspaceTerminalValues.ts";

export type {
  CreateDesktopWorkspaceTerminalAdapterInput,
  DesktopWorkspaceTerminalAdapter
} from "./desktopWorkspaceTerminalAdapterContracts.ts";

type Listener<TEvent> = (event: TEvent) => void;

export function createDesktopWorkspaceTerminalAdapter({
  hostFilesApi,
  tuttidClient,
  openBrowserUrl,
  platformApi,
  runtimeApi,
  terminalTitle,
  workspaceId
}: CreateDesktopWorkspaceTerminalAdapterInput): DesktopWorkspaceTerminalAdapter {
  const sessionState = new Map<string, TerminalNodeExternalState>();
  const stateListeners = new Set<() => void>();
  const dataListeners = new Set<Listener<TerminalDataEvent>>();
  const exitListeners = new Set<Listener<TerminalExitEvent>>();
  const metadataListeners = new Set<Listener<TerminalMetadataEvent>>();
  const transportStateListeners = new Set<Listener<TerminalStateEvent>>();
  const missingSessionIds = new Set<string>();
  const socketLifecycle = createDesktopWorkspaceTerminalSocketLifecycle();

  const notifyStateChanged = () => {
    if (socketLifecycle.disposed) {
      return;
    }
    for (const listener of stateListeners) {
      listener();
    }
  };

  const rememberSession = (session: TerminalSessionDescriptor) => {
    if (socketLifecycle.disposed) {
      return;
    }
    missingSessionIds.delete(session.sessionId);
    sessionState.set(session.sessionId, {
      createdAt: null,
      cwd: session.cwd,
      endedAt: null,
      host: null,
      lastError: null,
      profileId: session.profileId,
      runtimeKind: session.runtimeKind,
      sessionId: session.sessionId,
      status: session.status,
      title: session.title,
      updatedAt: null
    });
    notifyStateChanged();
  };

  const updateSessionState = (
    sessionId: string,
    patch: Partial<TerminalNodeExternalState>
  ) => {
    if (socketLifecycle.disposed) {
      return;
    }
    const current = sessionState.get(sessionId) ?? {
      createdAt: null,
      cwd: null,
      endedAt: null,
      host: null,
      lastError: null,
      profileId: null,
      runtimeKind: "local",
      sessionId,
      status: "created",
      title: terminalTitle,
      updatedAt: null
    };
    sessionState.set(sessionId, {
      ...current,
      ...patch,
      sessionId
    });
    notifyStateChanged();
  };

  const markSessionMissing = (sessionId: string) => {
    if (socketLifecycle.disposed) {
      return;
    }
    missingSessionIds.add(sessionId);
    socketLifecycle.invalidateAttach(sessionId);
    socketLifecycle.closeManagedSocket(sessionId);
    updateSessionState(sessionId, {
      endedAt: new Date().toISOString(),
      lastError: null,
      status: "failed"
    });
  };

  const transport: TerminalTransport = {
    async attach(input: TerminalTransportAttachInput) {
      const attempt = socketLifecycle.beginAttach(
        input.sessionId,
        input.clientId ?? null
      );
      logDesktopTerminalEvent({
        details: {
          afterSeq: input.afterSeq ?? null,
          clientId: input.clientId ?? null
        },
        event: "transport.attach.start",
        level: "info",
        runtimeApi,
        sessionId: input.sessionId,
        workspaceId
      });

      let restoredSession: Awaited<
        ReturnType<TuttidClient["getWorkspaceTerminal"]>
      > | null = null;
      try {
        restoredSession = await tuttidClient.getWorkspaceTerminal(
          workspaceId,
          input.sessionId
        );
      } catch {
        // Let the WebSocket attach path surface the authoritative attach error.
      }
      socketLifecycle.assertAttachCurrent(attempt);
      if (restoredSession) {
        rememberSession(toTerminalSessionDescriptor(restoredSession));
      }

      const streamUrl = await runtimeApi.getTerminalStreamUrl({
        afterSeq: input.afterSeq,
        sessionId: input.sessionId,
        workspaceId
      });
      socketLifecycle.assertAttachCurrent(attempt);

      const socket = new WebSocket(streamUrl);
      let lastOutputSeq = input.afterSeq ?? 0;
      const managedSocket = {
        clientId: input.clientId ?? null,
        socket
      };
      socketLifecycle.set(input.sessionId, managedSocket, attempt);

      socket.addEventListener("message", (event) => {
        if (!socketLifecycle.isCurrent(input.sessionId, socket)) {
          return;
        }
        const frame = parseTerminalWebSocketFrame(event.data);
        if (!frame || frame.sessionId !== input.sessionId) {
          return;
        }
        switch (frame.type) {
          case "output": {
            const decodedBytes = decodeTerminalBytesBase64(frame);
            if (decodedBytes === null) {
              failClosedTerminalStream({
                sessionId: frame.sessionId,
                socket
              });
              break;
            }
            if (frame.seq !== undefined) {
              if (!Number.isSafeInteger(frame.seq) || frame.seq <= 0) {
                failClosedTerminalStream({
                  sessionId: frame.sessionId,
                  socket
                });
                break;
              }
              if (frame.seq <= lastOutputSeq) {
                break;
              }
              lastOutputSeq = frame.seq;
            }
            dataListeners.forEach((listener) =>
              listener({
                ...(decodedBytes.bytes ? { bytes: decodedBytes.bytes } : {}),
                data: frame.data ?? "",
                seq: frame.seq,
                sessionId: frame.sessionId
              })
            );
            break;
          }
          case "state":
            logDesktopTerminalEvent({
              details: {
                error: frame.error ?? null,
                status: frame.status ?? "running"
              },
              event: "transport.frame.state",
              level:
                frame.error != null || frame.status === "failed"
                  ? "warn"
                  : "info",
              runtimeApi,
              sessionId: frame.sessionId,
              workspaceId
            });
            updateSessionState(frame.sessionId, {
              lastError: frame.error ?? null,
              status: frame.status ?? "running"
            });
            transportStateListeners.forEach((listener) =>
              listener({
                error: frame.error ?? null,
                gapEndSeq: null,
                gapStartSeq: null,
                sessionId: frame.sessionId,
                status: frame.status ?? "running"
              })
            );
            break;
          case "metadata":
            logDesktopTerminalEvent({
              details: {
                cwd: frame.cwd ?? null,
                profileId: frame.profileId ?? null,
                runtimeKind: frame.runtimeKind ?? null,
                title: frame.title ?? null
              },
              event: "transport.frame.metadata",
              level: "debug",
              runtimeApi,
              sessionId: frame.sessionId,
              workspaceId
            });
            updateSessionState(frame.sessionId, {
              cwd: frame.cwd ?? undefined,
              profileId: frame.profileId ?? undefined,
              runtimeKind: frame.runtimeKind ?? undefined,
              title: frame.title ?? undefined
            });
            metadataListeners.forEach((listener) =>
              listener({
                cwd: frame.cwd ?? null,
                profileId: frame.profileId ?? null,
                runtimeKind: frame.runtimeKind,
                sessionId: frame.sessionId,
                title: frame.title ?? null
              })
            );
            break;
          case "exit":
            logDesktopTerminalEvent({
              details: {
                code: frame.code ?? null,
                error: frame.error ?? null,
                signal: frame.signal ?? null,
                status: frame.status ?? "exited"
              },
              event: "transport.frame.exit",
              level: "info",
              runtimeApi,
              sessionId: frame.sessionId,
              workspaceId
            });
            updateSessionState(frame.sessionId, {
              endedAt: new Date().toISOString(),
              lastError: frame.error ?? null,
              status: frame.status ?? "exited"
            });
            exitListeners.forEach((listener) =>
              listener({
                code: frame.code ?? null,
                reason: frame.error ?? null,
                sessionId: frame.sessionId,
                signal: frame.signal ?? null
              })
            );
            break;
          case "error":
            logDesktopTerminalEvent({
              details: {
                error: frame.error ?? null
              },
              event: "transport.frame.error",
              level: "error",
              runtimeApi,
              sessionId: frame.sessionId,
              workspaceId
            });
            updateSessionState(frame.sessionId, {
              lastError: frame.error ?? null,
              status: "failed"
            });
            transportStateListeners.forEach((listener) =>
              listener({
                error: frame.error ?? null,
                gapEndSeq: null,
                gapStartSeq: null,
                sessionId: frame.sessionId,
                status: "failed"
              })
            );
            break;
          case "gap":
            logDesktopTerminalEvent({
              details: {
                fromSeq: frame.fromSeq ?? null,
                toSeq: frame.toSeq ?? null
              },
              event: "transport.frame.gap",
              level: "warn",
              runtimeApi,
              sessionId: frame.sessionId,
              workspaceId
            });
            transportStateListeners.forEach((listener) =>
              listener({
                error: null,
                gapEndSeq: frame.toSeq ?? null,
                gapStartSeq: frame.fromSeq ?? null,
                sessionId: frame.sessionId,
                status: sessionState.get(frame.sessionId)?.status ?? "running"
              })
            );
            break;
        }
      });

      const failClosedTerminalStream = (failure: {
        sessionId: string;
        socket: WebSocket;
      }) => {
        logDesktopTerminalEvent({
          details: {
            error: "invalid-terminal-byte-payload"
          },
          event: "transport.frame.error",
          level: "error",
          runtimeApi,
          sessionId: failure.sessionId,
          workspaceId
        });
        updateSessionState(failure.sessionId, {
          lastError: null,
          status: "failed"
        });
        transportStateListeners.forEach((listener) =>
          listener({
            error: null,
            gapEndSeq: null,
            gapStartSeq: null,
            sessionId: failure.sessionId,
            status: "failed"
          })
        );
        socketLifecycle.closeManagedSocket(failure.sessionId, failure.socket);
      };

      socket.addEventListener("close", (event) => {
        const isCurrentSocket = socketLifecycle.deleteIfCurrent(
          input.sessionId,
          socket
        );
        logDesktopTerminalEvent({
          details: {
            code: event.code,
            reason: event.reason || null,
            wasClean: event.wasClean
          },
          event: "transport.attach.close",
          level: "info",
          runtimeApi,
          sessionId: input.sessionId,
          workspaceId
        });
        if (isCurrentSocket) {
          const currentStatus =
            sessionState.get(input.sessionId)?.status ?? "running";
          if (currentStatus !== "exited" && currentStatus !== "failed") {
            updateSessionState(input.sessionId, {
              status: "detached"
            });
            transportStateListeners.forEach((listener) =>
              listener({
                error: null,
                gapEndSeq: null,
                gapStartSeq: null,
                sessionId: input.sessionId,
                status: "detached"
              })
            );
          }
        }
      });

      try {
        await waitForTerminalWebSocketOpen(socket);
        socketLifecycle.assertAttachCurrent(attempt);
        if (!socketLifecycle.isCurrent(input.sessionId, socket)) {
          throw new Error("Terminal attach was superseded.");
        }
        logDesktopTerminalEvent({
          event: "transport.attach.open",
          level: "info",
          runtimeApi,
          sessionId: input.sessionId,
          workspaceId
        });
      } catch (error) {
        logDesktopTerminalEvent({
          details: {
            error: terminalAdapterErrorMessage(error)
          },
          event: "transport.attach.error",
          level: "error",
          runtimeApi,
          sessionId: input.sessionId,
          workspaceId
        });
        socketLifecycle.closeManagedSocket(input.sessionId, socket);
        throw error;
      }
    },
    detach(input: TerminalTransportDetachInput) {
      const managedSocket = socketLifecycle.takeForDetach(
        input.sessionId,
        input.clientId
      );
      if (!managedSocket) {
        return Promise.resolve();
      }
      if (managedSocket.socket.readyState === WebSocket.OPEN) {
        managedSocket.socket.send(JSON.stringify({ type: "detach" }));
      }
      closeTerminalSocket(managedSocket.socket);
      return Promise.resolve();
    },
    onData(listener) {
      if (socketLifecycle.disposed) {
        return () => undefined;
      }
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onExit(listener) {
      if (socketLifecycle.disposed) {
        return () => undefined;
      }
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    onMetadata(listener) {
      if (socketLifecycle.disposed) {
        return () => undefined;
      }
      metadataListeners.add(listener);
      return () => metadataListeners.delete(listener);
    },
    onState(listener) {
      if (socketLifecycle.disposed) {
        return () => undefined;
      }
      transportStateListeners.add(listener);
      return () => transportStateListeners.delete(listener);
    },
    async resize(input: TerminalTransportResizeInput) {
      socketLifecycle.assertActive();
      if (missingSessionIds.has(input.sessionId)) {
        return;
      }
      const managedSocket = socketLifecycle.get(input.sessionId);
      if (managedSocket?.socket.readyState === WebSocket.OPEN) {
        managedSocket.socket.send(
          JSON.stringify({
            cols: input.cols,
            rows: input.rows,
            type: "resize"
          })
        );
        return;
      }
      const generation = socketLifecycle.generation;
      try {
        await tuttidClient.resizeWorkspaceTerminal(
          workspaceId,
          input.sessionId,
          {
            cols: input.cols,
            rows: input.rows
          }
        );
        socketLifecycle.assertGeneration(generation);
      } catch (error) {
        socketLifecycle.assertGeneration(generation);
        if (isMissingTerminalError(error)) {
          markSessionMissing(input.sessionId);
          return;
        }
        throw error;
      }
    },
    async snapshot(
      input: TerminalTransportSnapshotInput
    ): Promise<TerminalSnapshot> {
      socketLifecycle.assertActive();
      const generation = socketLifecycle.generation;
      logDesktopTerminalEvent({
        event: "transport.snapshot.start",
        level: "info",
        runtimeApi,
        sessionId: input.sessionId,
        workspaceId
      });
      try {
        const snapshot = await tuttidClient.getWorkspaceTerminalSnapshot(
          workspaceId,
          input.sessionId
        );
        socketLifecycle.assertGeneration(generation);
        const decodedBytes = decodeTerminalBytesBase64(snapshot);
        if (decodedBytes === null) {
          throw new Error("Terminal snapshot byte payload is invalid.");
        }
        logDesktopTerminalEvent({
          details: {
            dataBytes: decodedBytes.bytes?.byteLength ?? snapshot.data.length,
            fromSeq: snapshot.fromSeq ?? null,
            toSeq: snapshot.toSeq ?? null,
            truncated: snapshot.truncated ?? false
          },
          event: "transport.snapshot.complete",
          level: "info",
          runtimeApi,
          sessionId: input.sessionId,
          workspaceId
        });
        return {
          ...snapshot,
          ...(decodedBytes.bytes ? { bytes: decodedBytes.bytes } : {})
        };
      } catch (error) {
        socketLifecycle.assertGeneration(generation);
        logDesktopTerminalEvent({
          details: {
            error: terminalAdapterErrorMessage(error)
          },
          event: "transport.snapshot.error",
          level: "error",
          runtimeApi,
          sessionId: input.sessionId,
          workspaceId
        });
        updateSessionState(input.sessionId, {
          lastError: terminalAdapterErrorMessage(error),
          status: "failed"
        });
        throw error;
      }
    },
    async write(input: TerminalTransportWriteInput) {
      socketLifecycle.assertActive();
      const managedSocket = socketLifecycle.get(input.sessionId);
      if (
        !managedSocket ||
        managedSocket.socket.readyState !== WebSocket.OPEN
      ) {
        throw new Error("Terminal transport is not attached.");
      }
      managedSocket.socket.send(
        JSON.stringify({
          data:
            input.encoding === "binary"
              ? encodeTerminalBinaryWebSocketPayload(input.data)
              : input.data,
          encoding: input.encoding,
          type: "input"
        })
      );
    }
  };

  const dispose = () => {
    if (socketLifecycle.disposed) {
      return;
    }
    socketLifecycle.dispose();
    sessionState.clear();
    missingSessionIds.clear();
    stateListeners.clear();
    dataListeners.clear();
    exitListeners.clear();
    metadataListeners.clear();
    transportStateListeners.clear();
  };

  return {
    closeGuard: {
      async check(input) {
        socketLifecycle.assertActive();
        if (missingSessionIds.has(input.sessionId)) {
          return {
            leaderCommand: null,
            reason: "not-running",
            requiresConfirmation: false,
            status: "failed"
          } satisfies TerminalCloseGuardResult;
        }
        const generation = socketLifecycle.generation;
        try {
          const guard = await tuttidClient.checkWorkspaceTerminalCloseGuard(
            workspaceId,
            input.sessionId
          );
          socketLifecycle.assertGeneration(generation);
          return {
            leaderCommand: guard.leaderCommand,
            reason: guard.reason,
            requiresConfirmation: guard.requiresConfirmation,
            status: guard.status
          } satisfies TerminalCloseGuardResult;
        } catch (error) {
          socketLifecycle.assertGeneration(generation);
          if (isMissingTerminalError(error)) {
            markSessionMissing(input.sessionId);
            return {
              leaderCommand: null,
              reason: "not-running",
              requiresConfirmation: false,
              status: "failed"
            } satisfies TerminalCloseGuardResult;
          }
          throw error;
        }
      }
    },
    dispose,
    dropInput(input) {
      const paths = platformApi.resolveDroppedPaths(
        Array.from(input.dataTransfer.files)
      );
      if (paths.length > 0) {
        return `${paths.map(shellQuoteTerminalDropPath).join(" ")} `;
      }
      const text = input.dataTransfer.getData("text/plain").trim();
      return text ? `${text} ` : null;
    },
    externalStateSource: {
      get(sessionId) {
        return sessionId ? (sessionState.get(sessionId) ?? null) : null;
      },
      subscribe(listener) {
        if (socketLifecycle.disposed) {
          return () => undefined;
        }
        stateListeners.add(listener);
        return () => stateListeners.delete(listener);
      }
    },
    launchService: {
      async create(input: TerminalLaunchInput) {
        socketLifecycle.assertActive();
        const generation = socketLifecycle.generation;
        const session = await tuttidClient.createWorkspaceTerminal(
          workspaceId,
          {
            cwd: input.cwd,
            initialInput: input.initialInput,
            profileId: input.profileId
          }
        );
        socketLifecycle.assertGeneration(generation);
        const descriptor = toTerminalSessionDescriptor(session);
        rememberSession(descriptor);
        return descriptor;
      },
      async get(sessionId) {
        socketLifecycle.assertActive();
        const generation = socketLifecycle.generation;
        try {
          const session = await tuttidClient.getWorkspaceTerminal(
            workspaceId,
            sessionId
          );
          socketLifecycle.assertGeneration(generation);
          const descriptor = toTerminalSessionDescriptor(session);
          rememberSession(descriptor);
          return descriptor;
        } catch {
          socketLifecycle.assertGeneration(generation);
          return null;
        }
      },
      async terminate(input) {
        socketLifecycle.assertActive();
        const generation = socketLifecycle.generation;
        const session = await tuttidClient.terminateWorkspaceTerminal(
          workspaceId,
          input.sessionId
        );
        socketLifecycle.assertGeneration(generation);
        rememberSession(toTerminalSessionDescriptor(session));
      }
    },
    linkHandler: {
      async open(target) {
        if (target.path) {
          await hostFilesApi.openTerminalLink({
            column: target.column,
            cwd: target.cwd ?? null,
            line: target.line,
            path: target.path,
            workspaceID: workspaceId
          });
          return;
        }
        if (target.url) {
          let openedInWorkspaceBrowser: boolean;
          try {
            openedInWorkspaceBrowser =
              (await openBrowserUrl?.({
                reuseIfOpen: true,
                source: "terminal",
                url: target.url,
                workspaceId
              })) === true;
          } catch {
            openedInWorkspaceBrowser = false;
          }
          if (openedInWorkspaceBrowser) {
            return;
          }
          await hostFilesApi.openExternal(target.url);
        }
      }
    },
    transport
  };
}
