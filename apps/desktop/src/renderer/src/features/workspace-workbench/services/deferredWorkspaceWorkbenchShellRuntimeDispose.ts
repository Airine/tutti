export interface DeferredWorkspaceWorkbenchShellRuntimeDispose {
  cancel(): void;
  schedule(): void;
}

export type WorkspaceWorkbenchShellRuntimeDisposeHandle =
  | number
  | ReturnType<typeof setTimeout>;

export interface WorkspaceWorkbenchShellRuntimeDisposeScheduler {
  clear(handle: WorkspaceWorkbenchShellRuntimeDisposeHandle): void;
  set(callback: () => void): WorkspaceWorkbenchShellRuntimeDisposeHandle;
}

const defaultScheduler: WorkspaceWorkbenchShellRuntimeDisposeScheduler = {
  clear(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
  set(callback) {
    return globalThis.setTimeout(callback, 0);
  }
};

export function createDeferredWorkspaceWorkbenchShellRuntimeDispose(
  dispose: () => void,
  scheduler: WorkspaceWorkbenchShellRuntimeDisposeScheduler = defaultScheduler
): DeferredWorkspaceWorkbenchShellRuntimeDispose {
  let pendingHandle: WorkspaceWorkbenchShellRuntimeDisposeHandle | null = null;

  return {
    cancel() {
      if (pendingHandle === null) {
        return;
      }
      scheduler.clear(pendingHandle);
      pendingHandle = null;
    },
    schedule() {
      if (pendingHandle !== null) {
        scheduler.clear(pendingHandle);
      }
      pendingHandle = scheduler.set(() => {
        pendingHandle = null;
        dispose();
      });
    }
  };
}
