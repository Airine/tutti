export interface ManagedTerminalSocket {
  clientId: string | null;
  socket: WebSocket;
}

export interface TerminalAttachAttempt {
  adapterGeneration: number;
  sessionGeneration: number;
  sessionId: string;
}

export interface DesktopWorkspaceTerminalSocketLifecycle {
  readonly disposed: boolean;
  readonly generation: number;
  assertActive(): void;
  assertAttachCurrent(attempt: TerminalAttachAttempt): void;
  assertGeneration(generation: number): void;
  beginAttach(
    sessionId: string,
    clientId: string | null
  ): TerminalAttachAttempt;
  closeManagedSocket(sessionId: string, socket?: WebSocket): void;
  deleteIfCurrent(sessionId: string, socket: WebSocket): boolean;
  dispose(): void;
  get(sessionId: string): ManagedTerminalSocket | undefined;
  invalidateAttach(sessionId: string): void;
  isCurrent(sessionId: string, socket: WebSocket): boolean;
  set(
    sessionId: string,
    managedSocket: ManagedTerminalSocket,
    attempt: TerminalAttachAttempt
  ): void;
  takeForDetach(
    sessionId: string,
    clientId?: string
  ): ManagedTerminalSocket | null;
}

export function createDesktopWorkspaceTerminalSocketLifecycle(): DesktopWorkspaceTerminalSocketLifecycle {
  const sockets = new Map<string, ManagedTerminalSocket>();
  const attachGenerations = new Map<string, number>();
  const attachClientIds = new Map<string, string | null>();
  let adapterGeneration = 0;
  let disposed = false;

  const assertActive = () => {
    if (disposed) {
      throw new Error("Terminal adapter is disposed.");
    }
  };

  const assertGeneration = (generation: number) => {
    assertActive();
    if (generation !== adapterGeneration) {
      throw new Error("Terminal adapter request is stale.");
    }
  };

  const invalidateAttach = (sessionId: string) => {
    const generation = (attachGenerations.get(sessionId) ?? 0) + 1;
    attachGenerations.set(sessionId, generation);
    return generation;
  };

  const closeManagedSocket = (sessionId: string, socket?: WebSocket) => {
    const managedSocket = sockets.get(sessionId);
    if (!managedSocket || (socket && managedSocket.socket !== socket)) {
      return;
    }
    sockets.delete(sessionId);
    closeTerminalSocket(managedSocket.socket);
  };

  const lifecycle: DesktopWorkspaceTerminalSocketLifecycle = {
    get disposed() {
      return disposed;
    },
    get generation() {
      return adapterGeneration;
    },
    assertActive,
    assertAttachCurrent(attempt) {
      assertGeneration(attempt.adapterGeneration);
      if (
        attachGenerations.get(attempt.sessionId) !== attempt.sessionGeneration
      ) {
        throw new Error("Terminal attach was superseded.");
      }
    },
    assertGeneration,
    beginAttach(sessionId, clientId) {
      assertActive();
      const sessionGeneration = invalidateAttach(sessionId);
      attachClientIds.set(sessionId, clientId);
      closeManagedSocket(sessionId);
      return {
        adapterGeneration,
        sessionGeneration,
        sessionId
      };
    },
    closeManagedSocket,
    deleteIfCurrent(sessionId, socket) {
      if (sockets.get(sessionId)?.socket !== socket) {
        return false;
      }
      sockets.delete(sessionId);
      attachClientIds.delete(sessionId);
      return true;
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      adapterGeneration += 1;
      attachGenerations.clear();
      attachClientIds.clear();
      const activeSockets = [...sockets.values()];
      sockets.clear();
      for (const managedSocket of activeSockets) {
        closeTerminalSocket(managedSocket.socket);
      }
    },
    get(sessionId) {
      return sockets.get(sessionId);
    },
    invalidateAttach(sessionId) {
      invalidateAttach(sessionId);
      attachClientIds.delete(sessionId);
    },
    isCurrent(sessionId, socket) {
      return sockets.get(sessionId)?.socket === socket;
    },
    set(sessionId, managedSocket, attempt) {
      lifecycle.assertAttachCurrent(attempt);
      sockets.set(sessionId, managedSocket);
    },
    takeForDetach(sessionId, clientId) {
      if (disposed) {
        return null;
      }
      if (
        clientId !== undefined &&
        attachClientIds.get(sessionId) !== clientId
      ) {
        return null;
      }
      invalidateAttach(sessionId);
      attachClientIds.delete(sessionId);
      const managedSocket = sockets.get(sessionId) ?? null;
      sockets.delete(sessionId);
      return managedSocket;
    }
  };

  return lifecycle;
}

export function closeTerminalSocket(socket: WebSocket): void {
  if (
    socket.readyState === WebSocket.CLOSING ||
    socket.readyState === WebSocket.CLOSED
  ) {
    return;
  }
  socket.close();
}

export function encodeTerminalBinaryWebSocketPayload(data: string): string {
  const bytes = Uint8Array.from(data, (value) => value.charCodeAt(0) & 0xff);
  let binary = "";
  for (const value of bytes) {
    binary += String.fromCharCode(value);
  }
  return globalThis.btoa(binary);
}

export function terminalAdapterErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function waitForTerminalWebSocketOpen(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }
  if (
    socket.readyState === WebSocket.CLOSING ||
    socket.readyState === WebSocket.CLOSED
  ) {
    return Promise.reject(
      new Error("Terminal WebSocket closed before connecting.")
    );
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.removeEventListener("open", handleOpen);
      socket.removeEventListener("error", handleError);
      socket.removeEventListener("close", handleClose);
    };
    const handleOpen = () => {
      cleanup();
      resolve();
    };
    const handleError = () => {
      cleanup();
      reject(new Error("Terminal WebSocket connection failed."));
    };
    const handleClose = () => {
      cleanup();
      reject(new Error("Terminal WebSocket closed before connecting."));
    };
    socket.addEventListener("open", handleOpen, { once: true });
    socket.addEventListener("error", handleError, { once: true });
    socket.addEventListener("close", handleClose, { once: true });
  });
}
