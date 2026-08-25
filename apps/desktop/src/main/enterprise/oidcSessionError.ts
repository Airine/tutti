import { createHash } from "node:crypto";

export class EnterpriseOIDCSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnterpriseOIDCSessionError";
  }
}

export class EnterpriseOIDCAuthorizationCleanupError extends EnterpriseOIDCSessionError {
  constructor() {
    super("OIDC authorization cleanup failed.");
    this.name = "EnterpriseOIDCAuthorizationCleanupError";
  }
}

export function preserveEnterpriseOIDCSessionError(
  error: unknown,
  fallbackMessage: string
): EnterpriseOIDCSessionError {
  return error instanceof EnterpriseOIDCSessionError
    ? error
    : new EnterpriseOIDCSessionError(fallbackMessage);
}

export function createEnterpriseOIDCRefreshCredentialRevoker(input: {
  clientId: string;
  tokenClient: {
    revoke(input: {
      clientId: string;
      refreshCredential: string;
    }): Promise<void>;
  };
}): (refreshCredential: string) => Promise<void> {
  const inFlight = new Map<string, Promise<void>>();
  return (refreshCredential) => {
    const fingerprint = createHash("sha256")
      .update("tutti.enterprise.oidc.revocation\0", "utf8")
      .update(refreshCredential, "utf8")
      .digest("base64url");
    const existing = inFlight.get(fingerprint);
    if (existing) {
      return existing;
    }
    const operation = Promise.resolve().then(async () => {
      try {
        await input.tokenClient.revoke({
          clientId: input.clientId,
          refreshCredential
        });
      } catch {
        throw new EnterpriseOIDCSessionError(
          "OIDC refresh credential revocation failed."
        );
      }
    });
    inFlight.set(fingerprint, operation);
    void operation.then(
      () => {
        if (inFlight.get(fingerprint) === operation) {
          inFlight.delete(fingerprint);
        }
      },
      () => {
        if (inFlight.get(fingerprint) === operation) {
          inFlight.delete(fingerprint);
        }
      }
    );
    return operation;
  };
}
