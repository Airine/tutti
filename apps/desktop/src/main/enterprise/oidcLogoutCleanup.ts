import type { StoredRefreshCredentialV2 } from "./oidcCredentialBinding.ts";
import { waitForEnterpriseOIDCBoundedOperation } from "./oidcOperationDeadline.ts";
import { EnterpriseOIDCAuthorizationCleanupError } from "./oidcSessionError.ts";

/**
 * Takes a bounded source snapshot before deleting it. This ordering prevents a
 * fast delete from turning an existing refresh family into an indistinguishable
 * `null` load, while a poisoned credential queue still cannot block logout.
 */
export async function runEnterpriseOIDCLogoutCleanup(input: {
  deleteCurrentCredential(): Promise<void>;
  loadCurrentCredential(): Promise<StoredRefreshCredentialV2 | null>;
  revokeRefreshCredential(refreshCredential: string): Promise<void>;
  shouldRevokeLateBinding(): boolean;
  timeoutMs: number;
}): Promise<void> {
  const loadTimeoutMs = Math.max(1, Math.floor(input.timeoutMs / 2));
  const cleanupTimeoutMs = Math.max(1, input.timeoutMs - loadTimeoutMs);
  const loadOperation = Promise.resolve().then(input.loadCurrentCredential);
  let binding: StoredRefreshCredentialV2 | null = null;
  let loadFailed = false;
  try {
    binding = await waitForEnterpriseOIDCBoundedOperation({
      operation: loadOperation,
      timeoutError: new EnterpriseOIDCAuthorizationCleanupError(),
      timeoutMs: loadTimeoutMs
    });
  } catch {
    loadFailed = true;
    // Preserve best-effort family revocation if a non-compliant store returns
    // after its bounded snapshot phase. The logout result already fails closed.
    void loadOperation.then(
      async (lateBinding) => {
        if (lateBinding && input.shouldRevokeLateBinding()) {
          try {
            await input.revokeRefreshCredential(lateBinding.refreshCredential);
          } catch {
            // The fixed logout failure was already recorded by this branch.
          }
        }
      },
      () => undefined
    );
  }

  const cleanupOperations: Promise<unknown>[] = [
    input.deleteCurrentCredential()
  ];
  if (binding) {
    cleanupOperations.push(
      input.revokeRefreshCredential(binding.refreshCredential)
    );
  }
  const results = await Promise.allSettled(
    cleanupOperations.map((operation) =>
      waitForEnterpriseOIDCBoundedOperation({
        operation,
        timeoutError: new EnterpriseOIDCAuthorizationCleanupError(),
        timeoutMs: cleanupTimeoutMs
      })
    )
  );
  if (loadFailed || results.some((result) => result.status === "rejected")) {
    throw new EnterpriseOIDCAuthorizationCleanupError();
  }
}
