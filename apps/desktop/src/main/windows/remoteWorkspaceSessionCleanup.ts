import type { ClearCodeCachesOptions } from "electron";

export interface RemoteWorkspaceSessionData {
  clearAuthCache(): Promise<void>;
  clearCache(): Promise<void>;
  clearCodeCaches(options: ClearCodeCachesOptions): Promise<void>;
  clearData(): Promise<void>;
  clearStorageData(): Promise<void>;
  closeAllConnections(): Promise<void>;
}

export async function clearRemoteWorkspaceSessionStorage(
  remoteSession: RemoteWorkspaceSessionData
): Promise<void> {
  const errors: unknown[] = [];
  try {
    await remoteSession.closeAllConnections();
  } catch (error) {
    errors.push(error);
  }

  // Connection shutdown is a barrier: a late response or service worker must
  // not repopulate storage after a successful clear. Even if shutdown fails,
  // attempt every volatile-data cleanup surface before reporting the aggregate.
  const cleanupOperations = [
    () => remoteSession.clearData(),
    () => remoteSession.clearAuthCache(),
    () => remoteSession.clearCodeCaches({}),
    () => remoteSession.clearStorageData(),
    () => remoteSession.clearCache()
  ];
  const results = await Promise.allSettled(
    cleanupOperations.map((operation) => Promise.resolve().then(operation))
  );
  errors.push(
    ...results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : []
    )
  );
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      "Remote workspace session cleanup failed."
    );
  }
}
