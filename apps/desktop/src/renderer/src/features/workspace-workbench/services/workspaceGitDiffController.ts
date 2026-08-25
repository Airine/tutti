import type { WorkspaceGitDiffResponse } from "@tutti-os/client-tuttid-ts";
import type { DesktopRemoteGitDiffReader } from "./desktopRemoteGitDiffReader.ts";

export type WorkspaceGitDiffControllerContent =
  | { status: "not-git-repo" }
  | { status: "too-large" }
  | {
      hasChanges: boolean;
      stagedPatch: string;
      status: "ready";
      unstagedPatch: string;
      untrackedPaths: readonly string[];
    };

export interface WorkspaceGitDiffControllerSnapshot {
  content: WorkspaceGitDiffControllerContent | null;
  loadFailed: boolean;
  loading: boolean;
}

export interface WorkspaceGitDiffController {
  connect(): () => void;
  dispose(): void;
  getSnapshot(): WorkspaceGitDiffControllerSnapshot;
  refresh(): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export function createWorkspaceGitDiffController(input: {
  reader: DesktopRemoteGitDiffReader;
}): WorkspaceGitDiffController {
  let connections = 0;
  let disposed = false;
  let requestSequence = 0;
  let snapshot: WorkspaceGitDiffControllerSnapshot = {
    content: null,
    loadFailed: false,
    loading: true
  };
  const listeners = new Set<() => void>();

  const emit = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };
  const updateSnapshot = (
    nextSnapshot: WorkspaceGitDiffControllerSnapshot
  ): void => {
    if (disposed) {
      return;
    }
    snapshot = nextSnapshot;
    emit();
  };
  const requestIsCurrent = (sequence: number): boolean =>
    !disposed && connections > 0 && sequence === requestSequence;

  const controller: WorkspaceGitDiffController = {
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
          if (snapshot.loading && snapshot.content !== null) {
            updateSnapshot({ ...snapshot, loading: false });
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
    async refresh() {
      if (disposed || connections === 0) {
        return;
      }
      const sequence = requestSequence + 1;
      requestSequence = sequence;
      updateSnapshot({
        content: snapshot.content,
        loadFailed: false,
        loading: true
      });
      try {
        const result = await input.reader.read();
        if (!requestIsCurrent(sequence)) {
          return;
        }
        updateSnapshot({
          content: projectWorkspaceGitDiffContent(result),
          loadFailed: false,
          loading: false
        });
      } catch {
        if (!requestIsCurrent(sequence)) {
          return;
        }
        updateSnapshot({ content: null, loadFailed: true, loading: false });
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

function projectWorkspaceGitDiffContent(
  result: WorkspaceGitDiffResponse
): WorkspaceGitDiffControllerContent {
  if (result.status === "not-git-repo") {
    return { status: "not-git-repo" };
  }
  if (result.status === "too-large") {
    return { status: "too-large" };
  }
  return {
    hasChanges:
      result.stagedPatch.length > 0 ||
      result.unstagedPatch.length > 0 ||
      result.untrackedPaths.length > 0,
    stagedPatch: result.stagedPatch,
    status: "ready",
    unstagedPatch: result.unstagedPatch,
    untrackedPaths: result.untrackedPaths
  };
}
