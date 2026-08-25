import type { EnterpriseDesktopAuthentication } from "./bootstrap.ts";
import { waitForEnterpriseOIDCBoundedOperation } from "./oidcOperationDeadline.ts";

const maximumEnterpriseSignOutTimeoutMs = 60_000;

export interface EnterpriseSignOutLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface CreateEnterpriseSignOutCommandInput {
  authentication: Pick<
    EnterpriseDesktopAuthentication,
    "logout" | "waitForAuthorizationCleanup"
  >;
  logger: EnterpriseSignOutLogger;
  quit(): void;
  timeoutMs?: number;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeEnterpriseSignOutTimeoutMs(
  value: number | undefined
): number {
  const timeoutMs = value ?? maximumEnterpriseSignOutTimeoutMs;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > maximumEnterpriseSignOutTimeoutMs
  ) {
    throw new Error(
      "Enterprise sign out timeout must be between 1 and 60000 milliseconds."
    );
  }
  return timeoutMs;
}

/**
 * Creates a single-flight, fail-closed sign-out command for the Electron main
 * process. OIDC cleanup failures are logged, but never leave the desktop open
 * with an invalidated Remote authorization lease.
 */
export function createEnterpriseSignOutCommand(
  input: CreateEnterpriseSignOutCommandInput
): () => Promise<void> {
  let pending: Promise<void> | undefined;
  const timeoutMs = normalizeEnterpriseSignOutTimeoutMs(input.timeoutMs);

  return () => {
    pending ??= (async () => {
      try {
        const cleanup = (async () => {
          try {
            await input.authentication.logout();
          } catch (error) {
            input.logger.warn("enterprise sign out cleanup failed", {
              error: formatError(error)
            });
          }

          try {
            await input.authentication.waitForAuthorizationCleanup();
          } catch (error) {
            input.logger.warn(
              "enterprise authorization cleanup did not finish before exit",
              { error: formatError(error) }
            );
          }
        })();
        try {
          await waitForEnterpriseOIDCBoundedOperation({
            operation: cleanup,
            timeoutError: new Error("OIDC sign out cleanup timed out."),
            timeoutMs
          });
        } catch (error) {
          input.logger.warn(
            "enterprise authorization cleanup did not finish before exit",
            { error: formatError(error) }
          );
        }
      } finally {
        input.quit();
      }
    })();

    return pending;
  };
}
