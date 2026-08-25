import {
  waitForEnterpriseOIDCBoundedOperation,
  waitForStableAuthorizationCleanup
} from "./oidcOperationDeadline.ts";
import { EnterpriseOIDCAuthorizationCleanupError } from "./oidcSessionError.ts";

export interface EnterpriseOIDCAuthorizationOperationTracker {
  recordFailure(): void;
  start<T>(operation: () => Promise<T>): Promise<T>;
  track<T>(operation: Promise<T>, reportFailure?: boolean): Promise<T>;
  wait(): Promise<void>;
}

export function createEnterpriseOIDCAuthorizationOperationTracker(input: {
  timeoutMs: number;
}): EnterpriseOIDCAuthorizationOperationTracker {
  let cleanupFailed = false;
  let cleanupTail: Promise<void> = Promise.resolve();

  const tracker: EnterpriseOIDCAuthorizationOperationTracker = {
    recordFailure() {
      cleanupFailed = true;
    },
    start(operation) {
      let start!: () => void;
      const startBarrier = new Promise<void>((resolve) => {
        start = resolve;
      });
      const result = (async () => {
        await startBarrier;
        return operation();
      })();
      tracker.track(result);
      start();
      return result;
    },
    track(operation, reportFailure = false) {
      const settlement = operation.then(
        () => undefined,
        () => {
          if (reportFailure) {
            tracker.recordFailure();
          }
        }
      );
      cleanupTail = Promise.all([cleanupTail, settlement]).then(
        () => undefined
      );
      return operation;
    },
    async wait() {
      try {
        await waitForEnterpriseOIDCBoundedOperation({
          operation: waitForStableAuthorizationCleanup(() => cleanupTail),
          timeoutError: new EnterpriseOIDCAuthorizationCleanupError(),
          timeoutMs: input.timeoutMs
        });
      } catch {
        tracker.recordFailure();
      }
      if (cleanupFailed) {
        throw new EnterpriseOIDCAuthorizationCleanupError();
      }
    }
  };

  return tracker;
}

export function createEnterpriseOIDCSerializedOperationQueue(): {
  run<T>(operation: () => Promise<T>): Promise<T>;
} {
  let tail: Promise<void> = Promise.resolve();
  return {
    run(operation) {
      const result = tail.then(operation, operation);
      tail = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    }
  };
}
