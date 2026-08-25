import { useCallback, useEffect, useSyncExternalStore } from "react";

export interface WorkspaceNodeControllerSnapshotSource<TSnapshot> {
  connect(): () => void;
  getSnapshot(): TSnapshot;
  subscribe(listener: () => void): () => void;
}

export function useWorkspaceNodeControllerSnapshot<TSnapshot>(
  controller: WorkspaceNodeControllerSnapshotSource<TSnapshot>
): TSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => controller.subscribe(listener),
    [controller]
  );
  const getSnapshot = useCallback(() => controller.getSnapshot(), [controller]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => controller.connect(), [controller]);

  return snapshot;
}
