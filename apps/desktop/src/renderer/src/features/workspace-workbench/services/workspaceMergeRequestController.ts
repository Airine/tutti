import type { DesktopRemoteMergeRequestStatus } from "@shared/contracts/ipc";
import type { DesktopRemoteMergeRequestService } from "./desktopRemoteMergeRequestStatus.ts";

export interface WorkspaceMergeRequestControllerSnapshot {
  loading: boolean;
  mutationFailed: boolean;
  mutating: boolean;
  value: DesktopRemoteMergeRequestStatus | null;
}

export interface WorkspaceMergeRequestController {
  connect(): () => void;
  dispose(): void;
  ensure(): Promise<void>;
  getSnapshot(): WorkspaceMergeRequestControllerSnapshot;
  refresh(): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export function createWorkspaceMergeRequestController(input: {
  service: DesktopRemoteMergeRequestService;
}): WorkspaceMergeRequestController {
  let connections = 0;
  let disposed = false;
  let requestSequence = 0;
  let snapshot: WorkspaceMergeRequestControllerSnapshot = {
    loading: true,
    mutationFailed: false,
    mutating: false,
    value: null
  };
  const listeners = new Set<() => void>();

  const emit = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };
  const updateSnapshot = (
    nextSnapshot: WorkspaceMergeRequestControllerSnapshot
  ): void => {
    if (disposed) {
      return;
    }
    snapshot = nextSnapshot;
    emit();
  };
  const requestIsCurrent = (sequence: number): boolean =>
    !disposed && connections > 0 && sequence === requestSequence;

  const controller: WorkspaceMergeRequestController = {
    connect() {
      if (disposed) {
        return () => {};
      }
      connections += 1;
      if (connections === 1) {
        void controller.refresh();
      }
      let connected = true;
      return () => {
        if (!connected || disposed) {
          return;
        }
        connected = false;
        connections = Math.max(0, connections - 1);
        if (connections === 0) {
          requestSequence += 1;
          if (snapshot.loading || snapshot.mutating) {
            updateSnapshot({ ...snapshot, loading: false, mutating: false });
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
    async ensure() {
      if (
        disposed ||
        connections === 0 ||
        snapshot.loading ||
        snapshot.mutating
      ) {
        return;
      }
      const sequence = requestSequence + 1;
      requestSequence = sequence;
      updateSnapshot({
        ...snapshot,
        mutationFailed: false,
        mutating: true
      });
      try {
        const value = await input.service.ensure();
        if (!requestIsCurrent(sequence)) {
          return;
        }
        updateSnapshot({
          loading: false,
          mutationFailed: false,
          mutating: false,
          value
        });
      } catch {
        if (!requestIsCurrent(sequence)) {
          return;
        }
        updateSnapshot({
          ...snapshot,
          mutationFailed: true,
          mutating: false
        });
      }
    },
    getSnapshot() {
      return snapshot;
    },
    async refresh() {
      if (disposed || connections === 0) {
        return;
      }
      const sequence = requestSequence + 1;
      requestSequence = sequence;
      updateSnapshot({
        loading: true,
        mutationFailed: false,
        mutating: false,
        value: snapshot.value
      });
      try {
        const value = await input.service.getStatus();
        if (!requestIsCurrent(sequence)) {
          return;
        }
        updateSnapshot({
          loading: false,
          mutationFailed: false,
          mutating: false,
          value
        });
      } catch {
        if (!requestIsCurrent(sequence)) {
          return;
        }
        updateSnapshot({
          loading: false,
          mutationFailed: false,
          mutating: false,
          value: unavailableMergeRequest()
        });
      }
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

  return controller;
}

export function unavailableMergeRequest(): DesktopRemoteMergeRequestStatus {
  return {
    assignmentId: "",
    sourceBranch: null,
    status: "unavailable",
    targetBranch: null,
    title: null,
    updatedAt: null,
    url: null
  };
}
