import type { DesktopRemoteAuthorizationLease } from "../desktopRemoteAuthorization.ts";

export interface RemoteAuthorizationCleanupDisposable {
  dispose(): void;
}

export interface RemoteAuthorizationCleanupLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface RemoteAuthorizationCleanupController extends RemoteAuthorizationCleanupDisposable {
  isInvalidated(): boolean;
  register(disposable: RemoteAuthorizationCleanupDisposable): void;
}

export interface CreateRemoteAuthorizationCleanupControllerInput {
  authorization: DesktopRemoteAuthorizationLease;
  clearSessionData(): Promise<void>;
  destroyWindows(): void;
  logger: RemoteAuthorizationCleanupLogger;
}

export function createRemoteAuthorizationCleanupController(
  input: CreateRemoteAuthorizationCleanupControllerInput
): RemoteAuthorizationCleanupController {
  const disposables = new Set<RemoteAuthorizationCleanupDisposable>();
  let disposed = false;
  let invalidated = false;

  const warn = (message: string, fields?: Record<string, unknown>): void => {
    try {
      input.logger.warn(message, fields);
    } catch {
      // Diagnostics must never interrupt authorization cleanup.
    }
  };

  const disposeRegisteredResources = (): void => {
    for (const disposable of [...disposables]) {
      disposables.delete(disposable);
      try {
        disposable.dispose();
      } catch (error) {
        warn("remote authorization resource cleanup failed", {
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  };

  const unsubscribe = input.authorization.subscribe((reason) => {
    if (invalidated) {
      return;
    }
    invalidated = true;
    disposeRegisteredResources();
    try {
      input.destroyWindows();
    } catch (error) {
      warn("remote authorization window cleanup failed", {
        error: error instanceof Error ? error.message : String(error),
        reason
      });
    }
    let sessionCleanup: Promise<void>;
    try {
      sessionCleanup = input.clearSessionData();
    } catch (error) {
      warn("remote authorization session cleanup failed", {
        error: error instanceof Error ? error.message : String(error),
        reason
      });
      return;
    }
    void Promise.resolve(sessionCleanup).catch((error: unknown) => {
      warn("remote authorization session cleanup failed", {
        error: error instanceof Error ? error.message : String(error),
        reason
      });
    });
  });

  return {
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      unsubscribe();
      disposeRegisteredResources();
    },
    isInvalidated() {
      return invalidated;
    },
    register(disposable) {
      if (disposed || invalidated) {
        try {
          disposable.dispose();
        } catch (error) {
          warn("remote authorization resource cleanup failed", {
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }
      disposables.add(disposable);
    }
  };
}
