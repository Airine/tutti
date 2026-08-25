import { waitForEnterpriseOIDCBoundedOperation } from "./oidcOperationDeadline.ts";
import { EnterpriseOIDCAuthorizationCleanupError } from "./oidcSessionError.ts";

/**
 * Gives an abort-ignorant refresh one bounded window to finish its epoch-safe
 * compensation. A never-settling dependency cannot block sign-out forever,
 * while cleanup failures observed inside the window remain part of the stable
 * authorization cleanup barrier.
 */
export async function observeEnterpriseOIDCLateCleanup(
  operation: Promise<unknown>,
  timeoutMs: number,
  timeoutIsFailure: boolean
): Promise<void> {
  const observation = operation.then(
    () => undefined,
    (error: unknown) => {
      if (error instanceof EnterpriseOIDCAuthorizationCleanupError) {
        throw new EnterpriseOIDCAuthorizationCleanupError();
      }
    }
  );
  const observationTimeout = new Error("OIDC late cleanup observation ended.");
  try {
    await waitForEnterpriseOIDCBoundedOperation({
      operation: observation,
      timeoutError: observationTimeout,
      timeoutMs
    });
  } catch (error) {
    if (error !== observationTimeout || timeoutIsFailure) {
      throw new EnterpriseOIDCAuthorizationCleanupError();
    }
  }
}
