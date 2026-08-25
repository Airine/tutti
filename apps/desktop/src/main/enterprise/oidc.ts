import { randomBytes as nodeRandomBytes } from "node:crypto";
import { createEnterpriseOIDCCredentialState } from "./oidcCredentialState.ts";
import type {
  CreateEnterpriseOIDCSessionInput,
  EnterpriseOIDCAuthorizationInvalidationListener,
  EnterpriseOIDCAuthorizationInvalidationReason,
  EnterpriseOIDCSession,
  VerifiedEnterpriseOIDCTokenResult
} from "./oidcContracts.ts";
import {
  normalizeEnterpriseOIDCRefreshTimeoutMs,
  runWithEnterpriseOIDCRefreshDeadline
} from "./oidcOperationDeadline.ts";
import { observeEnterpriseOIDCLateCleanup } from "./oidcLateCleanup.ts";
import { runEnterpriseOIDCLogoutCleanup } from "./oidcLogoutCleanup.ts";
import {
  createEnterpriseOIDCAuthorizationOperationTracker,
  createEnterpriseOIDCSerializedOperationQueue
} from "./oidcAuthorizationOperations.ts";
import {
  constantTimeTextEqual,
  normalizeEnterpriseOIDCConfig,
  resolveCallbackProtocolScheme,
  validateOIDCCallbackUrl
} from "./oidcProtocol.ts";
import {
  createPendingEnterpriseOIDCAuthorization,
  type PendingEnterpriseOIDCAuthorization
} from "./oidcAuthorizationRequest.ts";
import {
  createEnterpriseOIDCRefreshCredentialRevoker,
  EnterpriseOIDCAuthorizationCleanupError,
  EnterpriseOIDCSessionError,
  preserveEnterpriseOIDCSessionError
} from "./oidcSessionError.ts";
import { createEnterpriseOIDCRefreshCleanupController } from "./oidcRefreshCleanup.ts";
import {
  normalizeEnterpriseOIDCOpaqueToken,
  normalizeVerifiedEnterpriseOIDCTokens,
  readValidEnterpriseOIDCAccessToken,
  type InMemoryEnterpriseOIDCAuthorization
} from "./oidcTokenValues.ts";
export type {
  CreateEnterpriseOIDCSessionInput,
  EnterpriseOIDCAuthorizationBrowser,
  EnterpriseOIDCAuthorizationInvalidationListener,
  EnterpriseOIDCAuthorizationInvalidationReason,
  EnterpriseOIDCConfig,
  EnterpriseOIDCSession,
  EnterpriseOIDCTokenClient,
  EnterpriseOIDCTokenClientCredentialContext,
  SecureDesktopCredentialStore,
  VerifiedEnterpriseOIDCTokenResult
} from "./oidcContracts.ts";

export function createEnterpriseOIDCSession(
  input: CreateEnterpriseOIDCSessionInput
): EnterpriseOIDCSession {
  const config = normalizeEnterpriseOIDCConfig(input.config);
  if (typeof input.tokenClient.revoke !== "function") {
    throw new Error("Enterprise OIDC token-family revocation is required.");
  }
  const credentialState = createEnterpriseOIDCCredentialState({
    context: {
      ...input.tokenClient.credentialContext,
      credentialKey: config.credentialKey
    },
    store: input.credentialStore
  });
  if (
    credentialState.context.revocationEndpoint === null ||
    !constantTimeTextEqual(credentialState.context.clientId, config.clientId)
  ) {
    throw new Error("Enterprise OIDC client configuration does not match.");
  }
  const now = input.now ?? Date.now;
  const getRandomBytes = input.randomBytes ?? nodeRandomBytes;
  const refreshTimeoutMs = normalizeEnterpriseOIDCRefreshTimeoutMs(
    input.refreshTimeoutMs
  );
  let pending: PendingEnterpriseOIDCAuthorization | null = null;
  let authorization: InMemoryEnterpriseOIDCAuthorization | null = null;
  let authorizationEpoch = 0;
  let authorizationState: "active" | "invalidated" | "unauthenticated" =
    "unauthenticated";
  let lastInvalidationReason: EnterpriseOIDCAuthorizationInvalidationReason | null =
    null;
  let interactiveExchangeInFlight: Promise<string> | null = null;
  let refreshInFlight: Promise<boolean> | null = null;
  let logoutInFlight: Promise<void> | null = null;
  let refreshDeadlineExceeded = false;
  let logoutCleanupFailed = false;
  const authorizationOperations =
    createEnterpriseOIDCAuthorizationOperationTracker({
      timeoutMs: refreshTimeoutMs
    });
  const credentialStoreOperations =
    createEnterpriseOIDCSerializedOperationQueue();
  const invalidationListeners =
    new Set<EnterpriseOIDCAuthorizationInvalidationListener>();
  const revokeRefreshCredential = createEnterpriseOIDCRefreshCredentialRevoker({
    clientId: config.clientId,
    tokenClient: input.tokenClient
  });

  const invalidateAuthorization = (
    reason: EnterpriseOIDCAuthorizationInvalidationReason
  ): boolean => {
    if (authorizationState !== "active") {
      return false;
    }
    authorizationState = "invalidated";
    lastInvalidationReason = reason;
    authorization = null;
    // Authorization loss must be synchronous and must notify every local
    // fail-closed boundary. Listener failures cannot delay credential deletion
    // or IdP revocation; concrete main-process cleanup owns its own logging.
    for (const listener of [...invalidationListeners]) {
      try {
        listener(reason);
      } catch {
        // The authorization state is already irreversibly invalidated.
      }
    }
    return true;
  };

  const acceptTokens = async (
    tokens: VerifiedEnterpriseOIDCTokenResult,
    requireRefreshCredential: boolean,
    expectedAuthorizationEpoch: number,
    expectedSubject?: string,
    signal?: AbortSignal
  ): Promise<void> => {
    const normalized = normalizeVerifiedEnterpriseOIDCTokens(tokens, now());
    if (authorizationEpoch !== expectedAuthorizationEpoch) {
      throw new EnterpriseOIDCSessionError(
        "OIDC authorization changed while tokens were issued."
      );
    }
    if (
      expectedSubject !== undefined &&
      !constantTimeTextEqual(normalized.subject, expectedSubject)
    ) {
      throw new EnterpriseOIDCSessionError(
        "OIDC refresh changed the authenticated subject."
      );
    }
    const refreshCredential = tokens.refreshCredential
      ? normalizeEnterpriseOIDCOpaqueToken(
          tokens.refreshCredential,
          "refresh credential"
        )
      : "";
    if (requireRefreshCredential && !refreshCredential) {
      throw new EnterpriseOIDCSessionError(
        "OIDC token response did not include a refresh credential."
      );
    }
    if (refreshCredential) {
      await credentialStoreOperations.run(async () => {
        if (authorizationEpoch !== expectedAuthorizationEpoch) {
          throw new EnterpriseOIDCSessionError(
            "OIDC authorization changed while tokens were issued."
          );
        }
        await credentialState.save(
          { refreshCredential, subject: normalized.subject },
          signal
        );
        if (authorizationEpoch !== expectedAuthorizationEpoch) {
          // Credential mutations are serialized. Deleting before releasing
          // this operation cannot erase a newer authorization's credential;
          // its save is queued after the logout operation that changed epoch.
          await credentialState.delete();
          throw new EnterpriseOIDCSessionError(
            "OIDC authorization changed while tokens were issued."
          );
        }
      });
    }
    if (authorizationEpoch !== expectedAuthorizationEpoch) {
      throw new EnterpriseOIDCSessionError(
        "OIDC authorization changed while tokens were issued."
      );
    }
    authorization = normalized;
    authorizationState = "active";
    lastInvalidationReason = null;
  };

  const acceptTokensWithFailureRevocation = async (
    tokens: VerifiedEnterpriseOIDCTokenResult,
    requireRefreshCredential: boolean,
    expectedAuthorizationEpoch: number,
    expectedSubject?: string,
    failureRevocationCredentials:
      | readonly string[]
      | (() => readonly string[]) = [],
    onTerminalFailure?: () => void,
    signal?: AbortSignal
  ): Promise<void> => {
    try {
      await acceptTokens(
        tokens,
        requireRefreshCredential,
        expectedAuthorizationEpoch,
        expectedSubject,
        signal
      );
    } catch (error) {
      const safeError = preserveEnterpriseOIDCSessionError(
        error,
        "OIDC token acceptance failed."
      );
      // Token acceptance is terminal for the current authorization. Notify the
      // local fail-closed boundary before any best-effort revocation can block.
      onTerminalFailure?.();
      const refreshCredentials = new Set(
        typeof failureRevocationCredentials === "function"
          ? failureRevocationCredentials()
          : failureRevocationCredentials
      );
      try {
        if (tokens.refreshCredential) {
          refreshCredentials.add(
            normalizeEnterpriseOIDCOpaqueToken(
              tokens.refreshCredential,
              "refresh credential"
            )
          );
        }
      } catch {
        // An invalid returned value is not usable as a revocation credential.
      }
      let cleanupFailed = false;
      for (const refreshCredential of refreshCredentials) {
        try {
          await revokeRefreshCredential(refreshCredential);
        } catch {
          cleanupFailed = true;
        }
      }
      if (cleanupFailed) {
        throw new EnterpriseOIDCAuthorizationCleanupError();
      }
      throw safeError;
    }
  };

  const refreshAuthorization = (): Promise<boolean> => {
    if (logoutInFlight) {
      return Promise.reject(
        new EnterpriseOIDCSessionError("OIDC logout cleanup is in progress.")
      );
    }
    if (refreshDeadlineExceeded) {
      return Promise.reject(
        new EnterpriseOIDCSessionError(
          "OIDC refresh timed out; restart is required before authentication."
        )
      );
    }
    if (logoutCleanupFailed) {
      return Promise.reject(
        new EnterpriseOIDCSessionError(
          "OIDC logout cleanup failed; restart is required before authentication."
        )
      );
    }
    if (pending || interactiveExchangeInFlight) {
      return Promise.reject(
        new EnterpriseOIDCSessionError(
          "OIDC interactive authorization is already in progress."
        )
      );
    }
    if (refreshInFlight) {
      return refreshInFlight;
    }
    const expectedAuthorizationEpoch = authorizationEpoch;
    let invalidatedByTerminalRefreshFailure = false;
    let terminalFailureEpoch: number | null = null;
    const invalidateTerminalRefreshFailure = (): void => {
      if (
        invalidatedByTerminalRefreshFailure ||
        authorizationEpoch !== expectedAuthorizationEpoch
      ) {
        return;
      }
      invalidatedByTerminalRefreshFailure = true;
      authorizationEpoch += 1;
      terminalFailureEpoch = authorizationEpoch;
      invalidateAuthorization("credential_refresh_failed");
    };
    const refreshCleanup = createEnterpriseOIDCRefreshCleanupController({
      deleteCurrentCredential: () => credentialState.deleteCurrent(),
      loadCurrentCredential: () => credentialState.load(),
      revokeRefreshCredential,
      timeoutMs: refreshTimeoutMs
    });
    const startDeadlineCleanup = (
      lateRefreshOperation: Promise<boolean>
    ): void => {
      authorizationOperations.track(
        observeEnterpriseOIDCLateCleanup(
          lateRefreshOperation,
          Math.max(1, Math.floor(refreshTimeoutMs / 2)),
          refreshPhase === "accepting"
        ),
        true
      );
      // Logout may have advanced the epoch and removed the source credential
      // while an injected refresh ignored cancellation. Its cleanup owns the
      // old source, but the restart latch still quarantines a poisoned queue.
      refreshDeadlineExceeded = true;
      if (
        authorizationEpoch !== expectedAuthorizationEpoch &&
        !invalidatedByTerminalRefreshFailure
      ) {
        return;
      }
      invalidateTerminalRefreshFailure();
      authorizationOperations.track(
        refreshCleanup.startDeadlineCleanup(),
        true
      );
    };
    let operation!: Promise<boolean>;
    let refreshPhase: "accepting" | "loading" | "refreshing" = "loading";
    const runRefresh = async (signal: AbortSignal): Promise<boolean> => {
      let refreshBinding = refreshCleanup.binding;
      let sourceCredentialHandledByAcceptance = false;
      try {
        try {
          refreshBinding = await credentialStoreOperations.run(async () => {
            const binding = await credentialState.load(signal);
            refreshCleanup.setBinding(binding);
            if (authorizationEpoch === expectedAuthorizationEpoch) {
              await credentialState.purgeOtherContexts(signal);
            }
            return binding;
          });
        } catch {
          refreshBinding = refreshCleanup.binding;
          throw new EnterpriseOIDCSessionError(
            "OIDC secure credential loading failed."
          );
        }
        if (authorizationEpoch !== expectedAuthorizationEpoch) {
          throw new EnterpriseOIDCSessionError(
            "OIDC authorization changed while credentials were loaded."
          );
        }
        if (!refreshBinding) {
          authorizationEpoch += 1;
          invalidateAuthorization("credential_refresh_failed");
          return false;
        }
        const sourceBinding = refreshBinding;
        refreshPhase = "refreshing";
        let tokens: VerifiedEnterpriseOIDCTokenResult;
        try {
          tokens = await input.tokenClient.refresh({
            clientId: config.clientId,
            expectedSubject: sourceBinding.subject,
            onTerminalFailure: invalidateTerminalRefreshFailure,
            refreshCredential: sourceBinding.refreshCredential,
            signal
          });
        } catch {
          invalidateTerminalRefreshFailure();
          if (invalidatedByTerminalRefreshFailure) {
            try {
              await refreshCleanup.revokeSource(sourceBinding);
            } catch {
              throw new EnterpriseOIDCAuthorizationCleanupError();
            }
          }
          throw new EnterpriseOIDCSessionError(
            "OIDC credential refresh failed."
          );
        }
        refreshPhase = "accepting";
        try {
          await acceptTokensWithFailureRevocation(
            tokens,
            false,
            expectedAuthorizationEpoch,
            sourceBinding.subject,
            () =>
              authorizationEpoch === expectedAuthorizationEpoch ||
              (invalidatedByTerminalRefreshFailure &&
                refreshCleanup.deadlineCleanup === null &&
                !refreshCleanup.sourceRevocationStarted)
                ? [sourceBinding.refreshCredential]
                : [],
            invalidateTerminalRefreshFailure,
            signal
          );
        } catch (error) {
          sourceCredentialHandledByAcceptance = true;
          throw error;
        }
        return true;
      } catch (error) {
        const safeError = preserveEnterpriseOIDCSessionError(
          error,
          "OIDC credential refresh failed."
        );
        invalidateTerminalRefreshFailure();
        if (invalidatedByTerminalRefreshFailure) {
          let cleanupFailed = false;
          if (refreshCleanup.deadlineCleanup) {
            try {
              await refreshCleanup.deadlineCleanup;
            } catch {
              cleanupFailed = true;
            }
          }
          let failedBinding = refreshCleanup.binding;
          if (!failedBinding && signal.aborted) {
            try {
              failedBinding = await credentialStoreOperations.run(() =>
                credentialState.load()
              );
              refreshCleanup.setBinding(failedBinding);
            } catch {
              cleanupFailed = true;
            }
          }
          if (
            failedBinding &&
            !sourceCredentialHandledByAcceptance &&
            !refreshCleanup.sourceRevocationStarted
          ) {
            try {
              await refreshCleanup.revokeSource(failedBinding);
            } catch {
              cleanupFailed = true;
            }
          }
          if (authorizationEpoch === terminalFailureEpoch) {
            try {
              await credentialStoreOperations.run(() =>
                credentialState.deleteCurrent()
              );
            } catch {
              cleanupFailed = true;
            }
          }
          if (cleanupFailed) {
            throw new EnterpriseOIDCAuthorizationCleanupError();
          }
        }
        throw safeError;
      }
    };
    operation = authorizationOperations.start(async () => {
      try {
        return await runWithEnterpriseOIDCRefreshDeadline({
          onLateFailure(error) {
            if (error instanceof EnterpriseOIDCAuthorizationCleanupError) {
              authorizationOperations.recordFailure();
            }
          },
          onTimeout: startDeadlineCleanup,
          operation: runRefresh,
          timeoutError: new EnterpriseOIDCSessionError(
            "OIDC credential refresh timed out."
          ),
          timeoutMs: refreshTimeoutMs
        });
      } finally {
        if (refreshInFlight === operation) {
          refreshInFlight = null;
        }
      }
    });
    refreshInFlight = operation;
    return refreshInFlight;
  };

  return {
    callbackProtocolScheme: resolveCallbackProtocolScheme(config.redirectUri),
    beginAuthentication() {
      return authorizationOperations.start(async () => {
        if (refreshDeadlineExceeded) {
          throw new EnterpriseOIDCSessionError(
            "OIDC refresh timed out; restart is required before authentication."
          );
        }
        if (logoutCleanupFailed) {
          throw new EnterpriseOIDCSessionError(
            "OIDC logout cleanup failed; restart is required before authentication."
          );
        }
        if (logoutInFlight) {
          throw new EnterpriseOIDCSessionError(
            "OIDC logout cleanup is in progress."
          );
        }
        if (pending || interactiveExchangeInFlight) {
          throw new EnterpriseOIDCSessionError(
            "OIDC authorization request is already pending."
          );
        }
        if (refreshInFlight || authorization) {
          throw new EnterpriseOIDCSessionError(
            "Existing OIDC authorization must be logged out before reauthentication."
          );
        }
        authorizationEpoch += 1;
        invalidateAuthorization("authorization_invalidated");
        const { pending: current, url } =
          createPendingEnterpriseOIDCAuthorization({
            authorizationEpoch,
            config,
            randomBytes: getRandomBytes
          });
        pending = current;
        let hasStoredCredential = false;
        try {
          hasStoredCredential =
            (await credentialStoreOperations.run(() =>
              credentialState.load().then(async (binding) => {
                await credentialState.purgeOtherContexts();
                return binding;
              })
            )) !== null;
        } catch {
          if (pending === current) {
            pending = null;
          }
          throw new EnterpriseOIDCSessionError(
            "OIDC secure credential loading failed."
          );
        }
        if (
          pending !== current ||
          authorizationEpoch !== current.authorizationEpoch
        ) {
          throw new EnterpriseOIDCSessionError(
            "OIDC authorization changed while authentication was prepared."
          );
        }
        if (hasStoredCredential) {
          pending = null;
          throw new EnterpriseOIDCSessionError(
            "Stored OIDC authorization must be restored or logged out before reauthentication."
          );
        }
        current.phase = "awaiting_callback";
        try {
          await input.authorizationBrowser.openAuthorizationUrl(url);
        } catch {
          if (pending === current && current.phase === "awaiting_callback") {
            pending = null;
          }
          throw new EnterpriseOIDCSessionError(
            "OIDC authorization browser failed."
          );
        }
        if (
          pending !== current ||
          authorizationEpoch !== current.authorizationEpoch
        ) {
          throw new EnterpriseOIDCSessionError(
            "OIDC authorization changed while the browser was opened."
          );
        }
        return url;
      });
    },

    async completeCallback(callbackUrl) {
      const current = pending;
      if (!current || current.phase !== "awaiting_callback") {
        throw new EnterpriseOIDCSessionError(
          "OIDC callback has no pending authorization request."
        );
      }
      let callback: URL;
      try {
        callback = validateOIDCCallbackUrl(callbackUrl, config.redirectUri);
      } catch {
        pending = null;
        throw new EnterpriseOIDCSessionError("OIDC callback URL is invalid.");
      }
      if (
        !constantTimeTextEqual(
          callback.searchParams.get("state"),
          current.state
        )
      ) {
        pending = null;
        throw new EnterpriseOIDCSessionError(
          "OIDC callback state does not match."
        );
      }
      const providerError = callback.searchParams.get("error")?.trim();
      if (providerError) {
        pending = null;
        throw new EnterpriseOIDCSessionError(
          "OIDC authorization was rejected by the identity provider."
        );
      }
      const code = callback.searchParams.get("code")?.trim() ?? "";
      if (!code) {
        pending = null;
        throw new EnterpriseOIDCSessionError(
          "OIDC callback authorization code is required."
        );
      }
      current.phase = "exchanging";
      let operation!: Promise<string>;
      operation = authorizationOperations.start(async () => {
        try {
          try {
            let tokens: VerifiedEnterpriseOIDCTokenResult;
            try {
              tokens = await input.tokenClient.exchangeAuthorizationCode({
                clientId: config.clientId,
                code,
                codeVerifier: current.codeVerifier,
                expectedNonce: current.nonce,
                redirectUri: config.redirectUri
              });
            } catch {
              throw new EnterpriseOIDCSessionError(
                "OIDC authorization code exchange failed."
              );
            }
            await acceptTokensWithFailureRevocation(
              tokens,
              true,
              current.authorizationEpoch
            );
            if (!authorization) {
              throw new EnterpriseOIDCSessionError(
                "OIDC authorization did not become active."
              );
            }
            return authorization.subject;
          } catch (error) {
            const safeError = preserveEnterpriseOIDCSessionError(
              error,
              "OIDC authorization callback failed."
            );
            if (authorizationEpoch === current.authorizationEpoch) {
              try {
                await credentialStoreOperations.run(() =>
                  credentialState.delete()
                );
              } catch {
                throw new EnterpriseOIDCSessionError(
                  "OIDC callback and credential cleanup failed."
                );
              }
            }
            throw safeError;
          }
        } finally {
          if (pending === current) {
            pending = null;
          }
          if (interactiveExchangeInFlight === operation) {
            interactiveExchangeInFlight = null;
          }
        }
      });
      interactiveExchangeInFlight = operation;
      return operation;
    },

    getAccessToken() {
      if (!authorization || authorization.expiresAtUnixMs <= now()) {
        if (authorization) {
          authorizationEpoch += 1;
          invalidateAuthorization("authorization_invalidated");
        }
        return null;
      }
      return authorization.accessToken;
    },

    async getValidAccessToken() {
      const current = readValidEnterpriseOIDCAccessToken(authorization, now());
      if (current) {
        return current;
      }
      authorization = null;
      if (!(await refreshAuthorization())) {
        return null;
      }
      return readValidEnterpriseOIDCAccessToken(authorization, now());
    },

    getSubject() {
      return authorization?.subject ?? null;
    },

    logout() {
      if (logoutInFlight) {
        return logoutInFlight;
      }
      const logoutEpoch = authorizationEpoch + 1;
      let operation!: Promise<void>;
      operation = authorizationOperations.start(async () => {
        try {
          try {
            await runEnterpriseOIDCLogoutCleanup({
              deleteCurrentCredential: () => credentialState.deleteCurrent(),
              loadCurrentCredential: () => credentialState.load(),
              revokeRefreshCredential,
              shouldRevokeLateBinding: () => authorizationEpoch === logoutEpoch,
              timeoutMs: refreshTimeoutMs
            });
          } catch {
            logoutCleanupFailed = true;
            throw new EnterpriseOIDCSessionError("OIDC logout cleanup failed.");
          }
        } finally {
          if (logoutInFlight === operation) {
            logoutInFlight = null;
          }
        }
      });
      logoutInFlight = operation;
      authorizationEpoch = logoutEpoch;
      invalidateAuthorization("logout");
      pending = null;
      authorization = null;
      return operation;
    },

    matchesCallbackUrl(url) {
      try {
        validateOIDCCallbackUrl(url, config.redirectUri);
        return true;
      } catch {
        return false;
      }
    },

    async restore() {
      return refreshAuthorization();
    },

    subscribeAuthorizationInvalidation(listener) {
      invalidationListeners.add(listener);
      if (authorizationState === "invalidated" && lastInvalidationReason) {
        listener(lastInvalidationReason);
      }
      return () => {
        invalidationListeners.delete(listener);
      };
    },

    async waitForAuthorizationCleanup() {
      await authorizationOperations.wait();
    }
  };
}
