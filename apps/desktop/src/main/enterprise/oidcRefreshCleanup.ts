import type { StoredRefreshCredentialV2 } from "./oidcCredentialBinding.ts";
import { waitForEnterpriseOIDCBoundedOperation } from "./oidcOperationDeadline.ts";
import { EnterpriseOIDCAuthorizationCleanupError } from "./oidcSessionError.ts";

export interface EnterpriseOIDCRefreshCleanupController {
  readonly binding: StoredRefreshCredentialV2 | null;
  readonly deadlineCleanup: Promise<void> | null;
  readonly sourceRevocationStarted: boolean;
  revokeSource(binding?: StoredRefreshCredentialV2 | null): Promise<void>;
  setBinding(binding: StoredRefreshCredentialV2 | null): void;
  startDeadlineCleanup(): Promise<void>;
}

export function createEnterpriseOIDCRefreshCleanupController(input: {
  deleteCurrentCredential(): Promise<void>;
  loadCurrentCredential(): Promise<StoredRefreshCredentialV2 | null>;
  revokeRefreshCredential(refreshCredential: string): Promise<void>;
  timeoutMs: number;
}): EnterpriseOIDCRefreshCleanupController {
  let binding: StoredRefreshCredentialV2 | null = null;
  let deadlineCleanup: Promise<void> | null = null;
  let sourceRevocation: Promise<void> | null = null;

  const bounded = <T>(operation: Promise<T>): Promise<T> =>
    waitForEnterpriseOIDCBoundedOperation({
      operation,
      timeoutError: new EnterpriseOIDCAuthorizationCleanupError(),
      timeoutMs: input.timeoutMs
    });

  const controller: EnterpriseOIDCRefreshCleanupController = {
    get binding() {
      return binding;
    },
    get deadlineCleanup() {
      return deadlineCleanup;
    },
    get sourceRevocationStarted() {
      return sourceRevocation !== null;
    },
    revokeSource(candidate = binding) {
      if (!candidate) {
        return Promise.resolve();
      }
      sourceRevocation ??= input.revokeRefreshCredential(
        candidate.refreshCredential
      );
      return sourceRevocation;
    },
    setBinding(value) {
      binding ??= value;
    },
    startDeadlineCleanup() {
      if (deadlineCleanup) {
        return deadlineCleanup;
      }
      const recoveredBinding = binding
        ? Promise.resolve(binding)
        : Promise.resolve().then(input.loadCurrentCredential);
      const sourceCleanup = recoveredBinding.then((value) => {
        // A timed-out load that cannot recover a source credential is not a
        // successful remote cleanup. Local deletion still runs independently,
        // but the caller must retain a fixed failure latch for sign-out/audit.
        if (!value) {
          throw new EnterpriseOIDCAuthorizationCleanupError();
        }
        controller.setBinding(value);
        return controller.revokeSource(value);
      });
      // Start deletion independently from the serialized store tail. A hung
      // refresh/load must not keep the current encrypted credential forever.
      const localCleanup = Promise.resolve().then(
        input.deleteCurrentCredential
      );
      deadlineCleanup = Promise.allSettled([
        bounded(sourceCleanup),
        bounded(localCleanup)
      ]).then((results) => {
        if (results.some((result) => result.status === "rejected")) {
          throw new EnterpriseOIDCAuthorizationCleanupError();
        }
      });
      return deadlineCleanup;
    }
  };

  return controller;
}
