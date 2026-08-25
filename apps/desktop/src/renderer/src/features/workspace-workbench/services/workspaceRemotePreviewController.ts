import type { DesktopRemotePreviewResolver } from "./desktopRemotePreviewResolver.ts";

export type WorkspaceRemotePreviewStatus =
  | "error"
  | "idle"
  | "loading"
  | "ready";

export interface WorkspaceRemotePreviewControllerSnapshot {
  opened: boolean;
  pathInput: string;
  portInput: string;
  status: WorkspaceRemotePreviewStatus;
}

export interface WorkspaceRemotePreviewController {
  connect(): () => void;
  dispose(): void;
  getSnapshot(): WorkspaceRemotePreviewControllerSnapshot;
  resolve(): Promise<void>;
  setPathInput(value: string): void;
  setPortInput(value: string): void;
  subscribe(listener: () => void): () => void;
}

export function createWorkspaceRemotePreviewController(input: {
  resolver: DesktopRemotePreviewResolver;
}): WorkspaceRemotePreviewController {
  let connections = 0;
  let disposed = false;
  let requestSequence = 0;
  let snapshot: WorkspaceRemotePreviewControllerSnapshot = {
    opened: false,
    pathInput: "",
    portInput: "3000",
    status: "idle"
  };
  const listeners = new Set<() => void>();

  const emit = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };
  const updateSnapshot = (
    nextSnapshot: WorkspaceRemotePreviewControllerSnapshot
  ): void => {
    if (disposed) {
      return;
    }
    snapshot = nextSnapshot;
    emit();
  };
  const requestIsCurrent = (sequence: number): boolean =>
    !disposed && connections > 0 && sequence === requestSequence;

  return {
    connect() {
      if (disposed) {
        return () => {};
      }
      connections += 1;
      let connected = true;
      return () => {
        if (!connected || disposed) {
          return;
        }
        connected = false;
        connections = Math.max(0, connections - 1);
        if (connections === 0) {
          requestSequence += 1;
          if (snapshot.status === "loading") {
            updateSnapshot({ ...snapshot, status: "idle" });
          }
        }
      };
    },
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      connections = 0;
      requestSequence += 1;
      listeners.clear();
    },
    getSnapshot() {
      return snapshot;
    },
    async resolve() {
      if (disposed || connections === 0) {
        return;
      }
      const port = parseWorkspaceRemotePreviewPort(snapshot.portInput);
      if (port === null) {
        requestSequence += 1;
        updateSnapshot({ ...snapshot, opened: false, status: "error" });
        return;
      }

      const sequence = requestSequence + 1;
      requestSequence = sequence;
      const path = normalizeWorkspaceRemotePreviewPath(snapshot.pathInput);
      updateSnapshot({ ...snapshot, status: "loading" });
      try {
        await input.resolver.open({ path, port });
        if (!requestIsCurrent(sequence)) {
          return;
        }
        updateSnapshot({ ...snapshot, opened: true, status: "ready" });
      } catch {
        if (!requestIsCurrent(sequence)) {
          return;
        }
        updateSnapshot({ ...snapshot, opened: false, status: "error" });
      }
    },
    setPathInput(value) {
      updateSnapshot({ ...snapshot, pathInput: value });
    },
    setPortInput(value) {
      updateSnapshot({ ...snapshot, portInput: value });
    },
    subscribe(listener) {
      if (disposed) {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

export function parseWorkspaceRemotePreviewPort(value: string): number | null {
  const normalized = value.trim();
  if (!/^\d+$/u.test(normalized)) {
    return null;
  }
  const port = Number(normalized);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65_535
    ? port
    : null;
}

export function normalizeWorkspaceRemotePreviewPath(
  value: string
): string | undefined {
  const normalized = value.trim().replace(/^\//, "");
  return normalized || undefined;
}
