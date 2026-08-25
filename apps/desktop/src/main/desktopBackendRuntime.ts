import { randomUUID } from "node:crypto";
import {
  isTuttidProtocolError,
  type TuttidClient
} from "@tutti-os/client-tuttid-ts";
import type {
  DesktopRemoteMergeRequestEnsureRequest,
  DesktopRemoteMergeRequestStatus,
  DesktopRemoteMergeRequestStatusRequest,
  DesktopRemotePreviewUrlRequest,
  DesktopTerminalStreamUrlRequest,
  DesktopAgentEnvironmentIssueReport
} from "../shared/contracts/ipc.ts";
import type {
  DesktopBackendConfig,
  RemoteBackendConfig
} from "../shared/contracts/runtime.ts";
import type { TuttidManager } from "./daemon/tuttidManager.ts";
import type { DesktopDaemonEndpoint } from "./transport/paths.ts";
import {
  createDesktopRemoteAuthorizationLease,
  DesktopRemoteAuthorizationError,
  type DesktopRemoteAuthorizationLease
} from "./desktopRemoteAuthorization.ts";
import {
  normalizeDesktopRemotePreviewUrlRequest,
  validateDesktopRemotePreviewUrl
} from "./desktopRemotePreview.ts";
import {
  normalizeDesktopRemoteMergeRequestEnsureRequest,
  normalizeDesktopRemoteMergeRequestEnsureResult,
  normalizeDesktopRemoteMergeRequestStatus,
  normalizeDesktopRemoteMergeRequestStatusRequest,
  type DesktopRemoteMergeRequestEnsureClient,
  type DesktopRemoteMergeRequestStatusClient
} from "./desktopRemoteMergeRequest.ts";
import {
  createDesktopRemoteWebSocketTicketRegistry,
  requestDesktopRemoteWebSocketTicket,
  type DesktopRemoteWebSocketTicketClient,
  type DesktopRemoteWebSocketTicketContext
} from "./desktopRemoteWebSocketTicket.ts";
import {
  copyRemoteBackendConfig,
  normalizeRemoteBackendConfig,
  requireRemoteDesktopCapability
} from "./desktopRemoteBackendConfig.ts";
import { normalizeDesktopAgentEnvironmentIssueReport } from "./desktopRemoteDiagnostics.ts";

export {
  hasRemoteDesktopCapability,
  normalizeRemoteBackendConfig,
  resolveDesktopRemoteNetworkPolicy
} from "./desktopRemoteBackendConfig.ts";

export type {
  DesktopRemoteWebSocketTicketClient,
  DesktopRemoteWebSocketTicketContext
} from "./desktopRemoteWebSocketTicket.ts";

interface DesktopBackendRuntimeBase {
  readonly mode: "local" | "remote";
  readonly tuttidClient: TuttidClient;
  getBackendConfig(): Promise<DesktopBackendConfig>;
  getBusinessEventStreamUrl(): Promise<string>;
  getTerminalStreamUrl(input: DesktopTerminalStreamUrlRequest): Promise<string>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface DesktopLocalBackendRuntime extends DesktopBackendRuntimeBase {
  readonly mode: "local";
  readonly daemonEndpoint: DesktopDaemonEndpoint;
  readonly tuttid: TuttidManager;
  getBackendConfig(): Promise<Extract<DesktopBackendConfig, { mode: "local" }>>;
}

export interface DesktopRemoteBackendRuntime extends DesktopBackendRuntimeBase {
  readonly mode: "remote";
  readonly authorization: DesktopRemoteAuthorizationLease;
  getBackendConfig(): Promise<
    Extract<DesktopBackendConfig, { mode: "remote" }>
  >;
  ensureMergeRequest(
    input: DesktopRemoteMergeRequestEnsureRequest
  ): Promise<DesktopRemoteMergeRequestStatus>;
  getMergeRequestStatus(
    input: DesktopRemoteMergeRequestStatusRequest
  ): Promise<DesktopRemoteMergeRequestStatus>;
  consumeWebSocketTicketUrl(url: string): boolean;
  refreshRendererSession(): Promise<void>;
  resolvePreviewUrl(input: DesktopRemotePreviewUrlRequest): Promise<string>;
  reportAgentEnvironmentIssue?(
    input: DesktopAgentEnvironmentIssueReport
  ): Promise<void>;
}

export interface DesktopRemoteDiagnosticsClient {
  reportAgentEnvironmentIssue(input: {
    accessToken: string;
    apiBaseUrl: string;
    assignmentId: string;
    report: DesktopAgentEnvironmentIssueReport;
    signal: AbortSignal;
  }): Promise<void>;
}

export type DesktopBackendRuntime =
  | DesktopLocalBackendRuntime
  | DesktopRemoteBackendRuntime;

export interface DesktopRemotePreviewResolverContext {
  accessToken: string;
  assignmentId: string;
  path: string;
  port: number;
  previewBaseUrl: string;
  signal: AbortSignal;
}

export interface DesktopRemotePreviewResolverClient {
  /**
   * Main-process integration seam. Implementations must exchange the access
   * token for preview-scoped authorization, return a server-generated raster
   * snapshot URL rather than executable assignment HTML, and never return that
   * token in the resolved URL.
   */
  resolvePreviewUrl(
    context: DesktopRemotePreviewResolverContext
  ): Promise<string>;
}

export interface DesktopRemoteAccessTokenProvider {
  getValidAccessToken(): Promise<string | null>;
}

export interface DesktopRemoteRendererSessionBootstrap {
  clear(input: { backendConfig: Readonly<RemoteBackendConfig> }): Promise<void>;
  establish(input: {
    accessToken: string;
    backendConfig: Readonly<RemoteBackendConfig>;
    signal: AbortSignal;
  }): Promise<void>;
  renew?(input: {
    accessToken: string;
    backendConfig: Readonly<RemoteBackendConfig>;
    signal: AbortSignal;
  }): Promise<void>;
}

export interface DesktopRemoteRendererSessionRenewalScheduler {
  clearTimeout(timer: DesktopRemoteRendererSessionRenewalTimer): void;
  setTimeout(
    callback: () => void,
    delayMs: number
  ): DesktopRemoteRendererSessionRenewalTimer;
}

type DesktopRemoteRendererSessionRenewalTimer = number | { unref?: () => void };

export interface CreateDesktopRemoteBackendRuntimeInput {
  accessTokenProvider: DesktopRemoteAccessTokenProvider;
  authorization?: DesktopRemoteAuthorizationLease;
  backendConfig: RemoteBackendConfig;
  diagnosticsClient?: DesktopRemoteDiagnosticsClient;
  mergeRequestEnsureClient?: DesktopRemoteMergeRequestEnsureClient;
  mergeRequestStatusClient?: DesktopRemoteMergeRequestStatusClient;
  previewResolverClient: DesktopRemotePreviewResolverClient;
  rendererSessionBootstrap: DesktopRemoteRendererSessionBootstrap;
  rendererSessionRenewalIntervalMs?: number;
  rendererSessionRenewalScheduler?: DesktopRemoteRendererSessionRenewalScheduler;
  tuttidClient: TuttidClient;
  wsTicketClient: DesktopRemoteWebSocketTicketClient;
}

const defaultRendererSessionRenewalScheduler: DesktopRemoteRendererSessionRenewalScheduler =
  {
    clearTimeout(timer) {
      clearTimeout(timer as ReturnType<typeof setTimeout>);
    },
    setTimeout(callback, delayMs) {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return timer;
    }
  };

export function createDesktopRemoteBackendRuntime({
  accessTokenProvider,
  authorization = createDesktopRemoteAuthorizationLease(),
  backendConfig,
  diagnosticsClient,
  mergeRequestEnsureClient,
  mergeRequestStatusClient,
  previewResolverClient,
  rendererSessionBootstrap,
  rendererSessionRenewalIntervalMs = 30_000,
  rendererSessionRenewalScheduler = defaultRendererSessionRenewalScheduler,
  tuttidClient,
  wsTicketClient
}: CreateDesktopRemoteBackendRuntimeInput): DesktopRemoteBackendRuntime {
  const remoteConfig = normalizeRemoteBackendConfig(backendConfig);
  if (
    !Number.isSafeInteger(rendererSessionRenewalIntervalMs) ||
    rendererSessionRenewalIntervalMs < 1_000 ||
    rendererSessionRenewalIntervalMs > 5 * 60 * 1_000
  ) {
    throw new Error("Remote renderer session renewal interval is invalid.");
  }
  if (
    remoteConfig.capabilities.includes("merge-request") &&
    (typeof mergeRequestStatusClient?.getMergeRequestStatus !== "function" ||
      typeof mergeRequestEnsureClient?.ensureMergeRequest !== "function")
  ) {
    throw new Error(
      "Remote merge-request capability requires injected status and ensure clients."
    );
  }
  const ticketContext: Omit<
    DesktopRemoteWebSocketTicketContext,
    "accessToken" | "correlation" | "idempotencyKey" | "signal"
  > = {
    assignmentId: remoteConfig.assignmentId,
    wsTicketUrl: remoteConfig.wsTicketUrl
  };
  const guardedTuttidClient = createAuthorizationGuardedTuttidClient(
    tuttidClient,
    authorization,
    accessTokenProvider
  );
  const rendererSessionAbortController = new AbortController();
  const privateResolverAbortController = new AbortController();
  const ticketIssuanceAbortController = new AbortController();
  const ticketRegistry = createDesktopRemoteWebSocketTicketRegistry();
  const effectRequestIdentities = createRemoteEffectRequestIdentityRegistry();
  let rendererSessionClearTail: Promise<void> = Promise.resolve();
  let rendererSessionStartPromise: Promise<void> | null = null;
  let rendererSessionRenewalPromise: Promise<void> | null = null;
  let rendererSessionRenewalTimer: DesktopRemoteRendererSessionRenewalTimer | null =
    null;
  let rendererSessionStopPromise: Promise<void> | null = null;
  const clearRendererSession = (): Promise<void> => {
    const operation = rendererSessionClearTail.then(() =>
      rendererSessionBootstrap.clear({
        backendConfig: copyRemoteBackendConfig(remoteConfig)
      })
    );
    rendererSessionClearTail = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  };
  const cancelRendererSessionRenewal = (): void => {
    if (rendererSessionRenewalTimer === null) {
      return;
    }
    rendererSessionRenewalScheduler.clearTimeout(rendererSessionRenewalTimer);
    rendererSessionRenewalTimer = null;
  };
  const scheduleRendererSessionRenewal = (): void => {
    if (
      typeof rendererSessionBootstrap.renew !== "function" ||
      rendererSessionRenewalTimer !== null ||
      rendererSessionRenewalPromise !== null ||
      rendererSessionStopPromise !== null ||
      !authorization.snapshot().active
    ) {
      return;
    }
    rendererSessionRenewalTimer = rendererSessionRenewalScheduler.setTimeout(
      () => {
        rendererSessionRenewalTimer = null;
        void refreshRendererSession().catch(() => undefined);
      },
      rendererSessionRenewalIntervalMs
    );
  };
  const refreshRendererSession = (): Promise<void> => {
    const epoch = authorization.snapshot().epoch;
    authorization.assertCurrent(epoch);
    if (typeof rendererSessionBootstrap.renew !== "function") {
      return Promise.resolve();
    }
    cancelRendererSessionRenewal();
    if (rendererSessionRenewalPromise) {
      return rendererSessionRenewalPromise;
    }

    const operation = (async () => {
      const accessToken = await requireRemoteAccessToken(
        accessTokenProvider,
        authorization,
        epoch
      );
      await rendererSessionBootstrap.renew!({
        accessToken,
        backendConfig: copyRemoteBackendConfig(remoteConfig),
        signal: rendererSessionAbortController.signal
      });
      authorization.assertCurrent(epoch);
    })();
    let tracked!: Promise<void>;
    tracked = operation.then(
      () => {
        if (rendererSessionRenewalPromise === tracked) {
          rendererSessionRenewalPromise = null;
          scheduleRendererSessionRenewal();
        }
      },
      () => {
        if (rendererSessionRenewalPromise === tracked) {
          rendererSessionRenewalPromise = null;
        }
        const snapshot = authorization.snapshot();
        if (snapshot.active && snapshot.epoch === epoch) {
          invalidateRemoteAuthorization(authorization);
        }
        throw new DesktopRemoteAuthorizationError();
      }
    );
    rendererSessionRenewalPromise = tracked;
    return tracked;
  };
  authorization.subscribe(() => {
    cancelRendererSessionRenewal();
    rendererSessionAbortController.abort();
    privateResolverAbortController.abort();
    ticketIssuanceAbortController.abort();
    ticketRegistry.clear();
    effectRequestIdentities.clear();
  });

  return {
    authorization,
    consumeWebSocketTicketUrl(url) {
      return ticketRegistry.consume(url);
    },
    mode: "remote",
    tuttidClient: guardedTuttidClient,
    refreshRendererSession,
    async getBackendConfig() {
      const epoch = authorization.snapshot().epoch;
      await requireRemoteAccessToken(accessTokenProvider, authorization, epoch);
      return {
        mode: "remote",
        ...copyRemoteBackendConfig(remoteConfig)
      };
    },
    async getBusinessEventStreamUrl() {
      const epoch = authorization.snapshot().epoch;
      const accessToken = await requireRemoteAccessToken(
        accessTokenProvider,
        authorization,
        epoch
      );
      const effectScope = "events";
      return effectRequestIdentities.run(effectScope, (requestIdentity) =>
        requestDesktopRemoteWebSocketTicket({
          accessToken,
          assignmentId: ticketContext.assignmentId,
          authorization,
          channel: "events",
          epoch,
          idempotencyKey: requestIdentity.idempotencyKey,
          register: (url) => ticketRegistry.register(url),
          request: (signal) =>
            wsTicketClient.createBusinessEventStreamUrl({
              accessToken,
              signal,
              ...requestIdentity,
              ...ticketContext
            }),
          signal: ticketIssuanceAbortController.signal,
          ticketEndpoint: remoteConfig.wsTicketUrl
        })
      );
    },
    async getTerminalStreamUrl(input) {
      const epoch = authorization.snapshot().epoch;
      authorization.assertCurrent(epoch);
      requireRemoteDesktopCapability(remoteConfig, "terminal");
      const workspaceId = input.workspaceId.trim();
      const sessionId = input.sessionId.trim();
      if (workspaceId !== remoteConfig.assignmentId) {
        throw new Error(
          "Remote terminal workspaceId must match the authenticated assignment."
        );
      }
      if (!sessionId) {
        throw new Error("Remote terminal sessionId is required.");
      }
      assertRemoteEffectScopeText(sessionId, "terminal sessionId", 256);
      if (
        input.afterSeq !== undefined &&
        (!Number.isSafeInteger(input.afterSeq) || input.afterSeq < 0)
      ) {
        throw new Error(
          "Remote terminal afterSeq must be a non-negative integer."
        );
      }
      const accessToken = await requireRemoteAccessToken(
        accessTokenProvider,
        authorization,
        epoch
      );
      const effectScope = JSON.stringify([
        "terminal",
        sessionId,
        input.afterSeq ?? null
      ]);
      return effectRequestIdentities.run(effectScope, (requestIdentity) =>
        requestDesktopRemoteWebSocketTicket({
          accessToken,
          afterSeq: input.afterSeq,
          assignmentId: ticketContext.assignmentId,
          authorization,
          channel: "terminal",
          epoch,
          idempotencyKey: requestIdentity.idempotencyKey,
          register: (url) => ticketRegistry.register(url),
          request: (signal) =>
            wsTicketClient.createTerminalStreamUrl({
              accessToken,
              signal,
              ...requestIdentity,
              ...ticketContext,
              ...(input.afterSeq === undefined
                ? {}
                : { afterSeq: input.afterSeq }),
              sessionId,
              workspaceId
            }),
          signal: ticketIssuanceAbortController.signal,
          sessionId,
          ticketEndpoint: remoteConfig.wsTicketUrl
        })
      );
    },
    async resolvePreviewUrl(input) {
      const epoch = authorization.snapshot().epoch;
      authorization.assertCurrent(epoch);
      requireRemoteDesktopCapability(remoteConfig, "preview");
      const request = normalizeDesktopRemotePreviewUrlRequest(
        input,
        remoteConfig.assignmentId
      );
      const accessToken = await requireRemoteAccessToken(
        accessTokenProvider,
        authorization,
        epoch
      );
      let previewUrl: string;
      try {
        previewUrl = await previewResolverClient.resolvePreviewUrl({
          accessToken,
          assignmentId: request.assignmentId,
          path: request.path,
          port: request.port,
          previewBaseUrl: remoteConfig.previewBaseUrl,
          signal: privateResolverAbortController.signal
        });
      } catch {
        authorization.assertCurrent(epoch);
        throw new Error("Remote preview request failed.");
      }
      authorization.assertCurrent(epoch);
      return validateDesktopRemotePreviewUrl(
        previewUrl,
        remoteConfig.previewBaseUrl,
        accessToken
      );
    },
    async reportAgentEnvironmentIssue(input) {
      if (!diagnosticsClient) {
        throw new Error(
          "Remote agent environment diagnostics are unavailable."
        );
      }
      const epoch = authorization.snapshot().epoch;
      authorization.assertCurrent(epoch);
      const report = normalizeDesktopAgentEnvironmentIssueReport(input);
      const accessToken = await requireRemoteAccessToken(
        accessTokenProvider,
        authorization,
        epoch
      );
      try {
        await diagnosticsClient.reportAgentEnvironmentIssue({
          accessToken,
          apiBaseUrl: remoteConfig.apiBaseUrl,
          assignmentId: remoteConfig.assignmentId,
          report,
          signal: privateResolverAbortController.signal
        });
      } catch {
        authorization.assertCurrent(epoch);
        throw new Error("Remote agent environment diagnostics failed.");
      }
      authorization.assertCurrent(epoch);
    },
    async ensureMergeRequest(input) {
      const epoch = authorization.snapshot().epoch;
      authorization.assertCurrent(epoch);
      requireRemoteDesktopCapability(remoteConfig, "merge-request");
      const request = normalizeDesktopRemoteMergeRequestEnsureRequest(
        input,
        remoteConfig.assignmentId
      );
      const accessToken = await requireRemoteAccessToken(
        accessTokenProvider,
        authorization,
        epoch
      );
      if (!mergeRequestEnsureClient) {
        throw new Error(
          "Remote merge-request capability requires an injected ensure client."
        );
      }
      const effectScope = "merge-request-ensure";
      return effectRequestIdentities.run(
        effectScope,
        async (requestIdentity) => {
          let response: unknown;
          try {
            response = await mergeRequestEnsureClient.ensureMergeRequest({
              accessToken,
              apiBaseUrl: remoteConfig.apiBaseUrl,
              assignmentId: request.assignmentId,
              ...requestIdentity,
              signal: privateResolverAbortController.signal
            });
          } catch {
            authorization.assertCurrent(epoch);
            throw new Error("Remote merge-request ensure request failed.");
          }
          authorization.assertCurrent(epoch);
          const status = normalizeDesktopRemoteMergeRequestEnsureResult(
            response,
            request.assignmentId,
            accessToken,
            requestIdentity.idempotencyKey
          );
          authorization.assertCurrent(epoch);
          return status;
        }
      );
    },
    async getMergeRequestStatus(input) {
      const epoch = authorization.snapshot().epoch;
      authorization.assertCurrent(epoch);
      requireRemoteDesktopCapability(remoteConfig, "merge-request");
      const request = normalizeDesktopRemoteMergeRequestStatusRequest(
        input,
        remoteConfig.assignmentId
      );
      const accessToken = await requireRemoteAccessToken(
        accessTokenProvider,
        authorization,
        epoch
      );
      if (!mergeRequestStatusClient) {
        throw new Error(
          "Remote merge-request capability requires an injected status client."
        );
      }
      let response: unknown;
      try {
        response = await mergeRequestStatusClient.getMergeRequestStatus({
          accessToken,
          apiBaseUrl: remoteConfig.apiBaseUrl,
          assignmentId: request.assignmentId,
          signal: privateResolverAbortController.signal
        });
      } catch {
        authorization.assertCurrent(epoch);
        throw new Error("Remote merge-request status request failed.");
      }
      authorization.assertCurrent(epoch);
      const status = normalizeDesktopRemoteMergeRequestStatus(
        response,
        request.assignmentId,
        accessToken
      );
      authorization.assertCurrent(epoch);
      return status;
    },
    async start() {
      const epoch = authorization.snapshot().epoch;
      authorization.assertCurrent(epoch);
      if (rendererSessionStartPromise) {
        return rendererSessionStartPromise;
      }
      rendererSessionStartPromise = (async () => {
        const accessToken = await requireRemoteAccessToken(
          accessTokenProvider,
          authorization,
          epoch
        );
        try {
          await rendererSessionBootstrap.establish({
            accessToken,
            backendConfig: copyRemoteBackendConfig(remoteConfig),
            signal: rendererSessionAbortController.signal
          });
          authorization.assertCurrent(epoch);
          scheduleRendererSessionRenewal();
        } catch (error) {
          const snapshot = authorization.snapshot();
          const invalidatedDuringEstablish =
            !snapshot.active || snapshot.epoch !== epoch;
          if (!invalidatedDuringEstablish) {
            invalidateRemoteAuthorization(authorization);
          }
          const surfacedError = invalidatedDuringEstablish
            ? new DesktopRemoteAuthorizationError()
            : error;
          try {
            await clearRendererSession();
          } catch (clearError) {
            throw new AggregateError(
              [surfacedError, clearError],
              "Remote renderer session bootstrap and cleanup failed."
            );
          }
          throw surfacedError;
        }
      })();
      return rendererSessionStartPromise;
    },
    stop() {
      if (rendererSessionStopPromise) {
        return rendererSessionStopPromise;
      }

      let resolveStop!: () => void;
      let rejectStop!: (error: unknown) => void;
      rendererSessionStopPromise = new Promise<void>((resolve, reject) => {
        resolveStop = resolve;
        rejectStop = reject;
      });
      const errors: unknown[] = [];
      try {
        cancelRendererSessionRenewal();
        authorization.invalidate("runtime_stop");
      } catch (error) {
        errors.push(error);
      }
      rendererSessionAbortController.abort();
      const startToSettle = rendererSessionStartPromise;
      const renewalToSettle = rendererSessionRenewalPromise;
      const earlyClearResult = clearRendererSession().then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ error, ok: false as const })
      );

      void (async () => {
        if (startToSettle) {
          try {
            await startToSettle;
          } catch {
            // start() owns its bootstrap error. stop() waits only so no late
            // establish commit can race the final serialized clear below.
          }
        }

        if (renewalToSettle) {
          try {
            await renewalToSettle;
          } catch {
            // Refresh failure already invalidated the authorization lease.
          }
        }

        const earlyClear = await earlyClearResult;
        if (!earlyClear.ok) {
          errors.push(earlyClear.error);
        }
        try {
          await clearRendererSession();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length > 0) {
          throw new AggregateError(
            errors,
            "Remote desktop runtime cleanup failed."
          );
        }
      })().then(resolveStop, rejectStop);

      return rendererSessionStopPromise;
    }
  };
}

function createAuthorizationGuardedTuttidClient(
  client: TuttidClient,
  authorization: DesktopRemoteAuthorizationLease,
  accessTokenProvider: DesktopRemoteAccessTokenProvider
): TuttidClient {
  return new Proxy(client, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) => {
        const epoch = authorization.snapshot().epoch;
        return Promise.resolve()
          .then(async () => {
            await requireRemoteAccessToken(
              accessTokenProvider,
              authorization,
              epoch
            );
            return Reflect.apply(value, target, args);
          })
          .then(
            (result) => {
              authorization.assertCurrent(epoch);
              return result;
            },
            (error: unknown) => {
              if (isAuthoritativeTuttidUnauthorizedError(error)) {
                invalidateRemoteAuthorization(authorization);
                throw new DesktopRemoteAuthorizationError();
              }
              authorization.assertCurrent(epoch);
              throw error;
            }
          );
      };
    }
  }) as TuttidClient;
}

function isAuthoritativeTuttidUnauthorizedError(error: unknown): boolean {
  return (
    isTuttidProtocolError(error) &&
    error.statusCode === 401 &&
    error.code === "unauthorized"
  );
}

function createRemoteEffectRequestIdentity(): {
  correlation: { correlationId: string };
  idempotencyKey: string;
} {
  return {
    correlation: { correlationId: randomUUID() },
    idempotencyKey: randomUUID()
  };
}

interface RemoteEffectRequestIdentity {
  readonly correlation: { readonly correlationId: string };
  readonly idempotencyKey: string;
}

interface RemoteEffectRequestIdentityRegistry {
  clear(): void;
  run<T>(
    scope: string,
    operation: (identity: RemoteEffectRequestIdentity) => Promise<T>
  ): Promise<T>;
}

function createRemoteEffectRequestIdentityRegistry(): RemoteEffectRequestIdentityRegistry {
  interface PendingEffect {
    identity: RemoteEffectRequestIdentity;
    inFlight?: Promise<unknown>;
  }
  const pending = new Map<string, PendingEffect>();
  const maximumPendingEffects = 64;
  return {
    clear() {
      pending.clear();
    },
    run<T>(
      scope: string,
      operation: (identity: RemoteEffectRequestIdentity) => Promise<T>
    ): Promise<T> {
      assertRemoteEffectScopeText(scope, "effect scope");
      let entry = pending.get(scope);
      if (entry?.inFlight) {
        return entry.inFlight as Promise<T>;
      }
      if (!entry) {
        if (pending.size >= maximumPendingEffects) {
          throw new Error("Remote effect request identity capacity exceeded.");
        }
        entry = { identity: createRemoteEffectRequestIdentity() };
        pending.set(scope, entry);
      }
      const current = entry;
      const result = Promise.resolve().then(() => operation(current.identity));
      current.inFlight = result;
      void result.then(
        () => {
          if (pending.get(scope) === current) {
            pending.delete(scope);
          }
        },
        () => {
          if (pending.get(scope) === current) {
            current.inFlight = undefined;
          }
        }
      );
      return result;
    }
  };
}

function assertRemoteEffectScopeText(
  value: string,
  field: string,
  maximumLength = 512
): void {
  if (
    value.length === 0 ||
    value.length > maximumLength ||
    [...value].some((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 0x1f || codePoint === 0x7f;
    })
  ) {
    throw new Error(`Remote ${field} is invalid.`);
  }
}

async function requireRemoteAccessToken(
  provider: DesktopRemoteAccessTokenProvider,
  authorization: DesktopRemoteAuthorizationLease,
  epoch: number
): Promise<string> {
  authorization.assertCurrent(epoch);
  let accessToken: string | null;
  try {
    accessToken = await provider.getValidAccessToken();
  } catch {
    authorization.assertCurrent(epoch);
    invalidateRemoteAuthorization(authorization);
    throw new DesktopRemoteAuthorizationError();
  }
  authorization.assertCurrent(epoch);
  if (!accessToken?.trim()) {
    invalidateRemoteAuthorization(authorization);
    throw new DesktopRemoteAuthorizationError();
  }
  return accessToken.trim();
}

function invalidateRemoteAuthorization(
  authorization: DesktopRemoteAuthorizationLease
): void {
  try {
    authorization.invalidate("authorization_invalidated");
  } catch {
    // The lease flips before cleanup listeners run. Callers receive the fixed
    // fail-closed authorization error while concrete cleanup logs its failures.
  }
}
