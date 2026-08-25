import { app, safeStorage, session, shell } from "electron";
import { createTuttidClient } from "../../../packages/clients/tuttid-ts/src/index.ts";
import {
  createDesktopRemoteBackendRuntime,
  type DesktopRemoteAccessTokenProvider,
} from "../../../apps/desktop/src/main/desktopBackendRuntime.ts";
import { createElectronEnterpriseDesktopAuthenticationFromRuntime } from "../../../apps/desktop/src/main/enterprise/electronAuthentication.ts";
import type { EnterpriseDesktopComposition } from "../../../apps/desktop/src/main/enterprise/entrypoint.ts";
import { createEnterpriseOIDCTokenClient } from "../../../apps/desktop/src/main/enterprise/oidcTokenClient.ts";
import { createEnterpriseRemoteBootstrapClient } from "../../../apps/desktop/src/main/enterprise/remoteBootstrapClient.ts";
import type {
  DesktopRemoteMergeRequestEnsureClient,
  DesktopRemoteMergeRequestStatusClient,
} from "../../../apps/desktop/src/main/desktopRemoteMergeRequest.ts";
import type { AppUpdateService } from "../../../apps/desktop/src/main/update/appUpdateService.ts";
import { resolveRemoteWorkspacePartition } from "../../../apps/desktop/src/main/windows/workspaceWindowSecurity.ts";
import type { AppUpdateState } from "../../../apps/desktop/src/shared/contracts/ipc.ts";
import type { RemoteBackendConfig } from "../../../apps/desktop/src/shared/contracts/runtime.ts";

const gatewayBaseUrl = "https://router.singularity-x.ai/tutti-sandbox/gateway";
const oidcBaseUrl = "https://router.singularity-x.ai/tutti-sandbox/oidc";
const remoteBootstrapClient = createEnterpriseRemoteBootstrapClient({
  gatewayBaseUrl,
});
let trustedRemoteConfig: Readonly<RemoteBackendConfig> | null = null;

const oidcClientId = "tutti-enterprise-local";
const oidcRedirectUri = "tutti-enterprise://oidc/callback";

prepareUnpackagedElectronCommandLine();
observeFunctionalClientWindows();
reportFunctionalClientStage("product-module.loaded");

export function createEnterpriseDesktopComposition(): EnterpriseDesktopComposition {
  reportFunctionalClientStage("composition.create.start");
  const callback = {
    handle: null as ((url: string) => boolean) | null,
  };
  let authentication: ReturnType<
    typeof createElectronEnterpriseDesktopAuthenticationFromRuntime
  >;
  try {
    authentication = createElectronEnterpriseDesktopAuthenticationFromRuntime(
      {
        config: {
          authorizationEndpoint: `${oidcBaseUrl}/oauth/authorize`,
          clientId: oidcClientId,
          credentialKey: "tutti-enterprise-sandbox-v1",
          redirectUri: oidcRedirectUri,
          scopes: ["openid", "profile", "offline_access"],
        },
        tokenClient: createEnterpriseOIDCTokenClient({
          config: {
            clientId: oidcClientId,
            issuer: oidcBaseUrl,
            jwksUri: `${oidcBaseUrl}/.well-known/jwks.json`,
            revocationEndpoint: `${oidcBaseUrl}/oauth/revoke`,
            tokenEndpoint: `${oidcBaseUrl}/oauth/token`,
          },
        }),
      },
      {
        app,
        safeStorage,
        shell: app.isPackaged
          ? shell
          : createUnpackagedSyntheticAuthorizationBrowser(callback),
      },
    );
  } catch (error) {
    reportFunctionalClientFailure("composition.create", error);
    throw error;
  }
  reportFunctionalClientStage("composition.create.authentication-ready");
  callback.handle = (url) => authentication.handleCallbackUrl(url);
  const tracedAuthentication = {
    ...authentication,
    async prepare() {
      reportFunctionalClientStage("authentication.prepare.start");
      try {
        await authentication.prepare();
        reportFunctionalClientStage("authentication.prepare.ready");
      } catch (error) {
        reportFunctionalClientFailure("authentication.prepare", error);
        throw error;
      }
    },
  };

  return {
    authentication: tracedAuthentication,
    bootstrapVerifier: {
      async verifyRemoteBackendConfig(config) {
        if (
          trustedRemoteConfig === null ||
          !remoteBackendConfigsEqual(config, trustedRemoteConfig)
        ) {
          throw new Error("Enterprise remote backend config is not trusted.");
        }
      },
    },
    createEnterpriseUpdateService: createFunctionalUpdateService,
    async createRemoteBackendRuntime({ authorization }) {
      reportFunctionalClientStage("remote-runtime.create");
      const accessToken = await authorization.getValidAccessToken();
      if (!accessToken) {
        throw new Error("Enterprise access token is unavailable.");
      }
      const remoteConfig = await remoteBootstrapClient.resolve({ accessToken });
      trustedRemoteConfig = Object.freeze({
        ...remoteConfig,
        capabilities: Object.freeze([...remoteConfig.capabilities]),
      });
      const assignmentId = remoteConfig.assignmentId;
      const mergeRequestClients = remoteConfig.capabilities.includes(
        "merge-request",
      )
        ? createMergeRequestClients(remoteConfig)
        : {};
      return createDesktopRemoteBackendRuntime({
        accessTokenProvider: authorization,
        backendConfig: remoteConfig,
        ...mergeRequestClients,
        previewResolverClient: {
          async resolvePreviewUrl(input) {
            if (
              input.assignmentId !== assignmentId ||
              input.previewBaseUrl !== remoteConfig.previewBaseUrl
            ) {
              throw new Error("Enterprise preview scope is invalid.");
            }
            const response = await globalThis.fetch(
              `${remoteConfig.apiBaseUrl}/preview-url`,
              {
                body: JSON.stringify({ path: input.path, port: input.port }),
                cache: "no-store",
                headers: {
                  Authorization: `Bearer ${input.accessToken}`,
                  "Content-Type": "application/json",
                },
                method: "POST",
                redirect: "error",
                signal: input.signal,
              },
            );
            const value = await readBoundedJson(response, [201]);
            if (
              !value ||
              typeof value !== "object" ||
              Array.isArray(value) ||
              typeof value.url !== "string" ||
              typeof value.expiresAt !== "string"
            ) {
              throw new Error("Enterprise preview response is invalid.");
            }
            return value.url;
          },
        },
        rendererSessionBootstrap: createRendererSessionBootstrap(remoteConfig),
        tuttidClient: createTuttidClient({
          baseUrl: remoteConfig.apiBaseUrl,
          fetch: createAuthorizedTuttidFetch(authorization, remoteConfig),
        }),
        wsTicketClient: {
          createBusinessEventStreamUrl(input) {
            return requestWebSocketTicket(input, "events", remoteConfig);
          },
          createTerminalStreamUrl(input) {
            return requestWebSocketTicket(input, "terminal", remoteConfig);
          },
        },
      });
    },
    async handleRequiredClientUpdate() {
      throw new Error("This Enterprise desktop build must be updated.");
    },
  };
}

function reportFunctionalClientStage(stage: string): void {
  process.stderr.write(`[functional-remote-client] ${stage}\n`);
}

function prepareUnpackagedElectronCommandLine(): void {
  if (!app.isPackaged) {
    app.commandLine.removeSwitch("allow-file-access-from-files");
  }
}

function observeFunctionalClientWindows(): void {
  if (app.isPackaged) return;
  app.on("browser-window-created", (_event, window) => {
    const bounds = window.getBounds();
    process.stderr.write(
      `[functional-remote-client] workspace-window.created:${bounds.width}x${bounds.height}\n`,
    );
    window.once("ready-to-show", () => {
      reportFunctionalClientStage("workspace-window.ready-to-show");
    });
    window.webContents.once("did-finish-load", () => {
      reportFunctionalClientStage("workspace-renderer.did-finish-load");
    });
  });
}

function reportFunctionalClientFailure(stage: string, error: unknown): void {
  const message =
    error instanceof Error &&
    error.message.length <= 240 &&
    /^[A-Za-z0-9 .,;:'()_-]+$/u.test(error.message) &&
    !/(?:access|authorization|refresh|session)[ _-]?token/iu.test(error.message)
      ? error.message
      : "redacted failure";
  process.stderr.write(
    `[functional-remote-client] ${stage}.failed: ${message}\n`,
  );
}

function createUnpackagedSyntheticAuthorizationBrowser(callback: {
  handle: ((url: string) => boolean) | null;
}): { openExternal(url: string): Promise<void> } {
  return {
    async openExternal(url) {
      const authorizationUrl = new URL(url);
      const expectedEndpoint = new URL(`${oidcBaseUrl}/oauth/authorize`);
      if (
        authorizationUrl.origin !== expectedEndpoint.origin ||
        authorizationUrl.pathname !== expectedEndpoint.pathname
      ) {
        throw new Error("Synthetic authorization escaped its fixed endpoint.");
      }
      const response = await globalThis.fetch(authorizationUrl, {
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      const location = response.headers.get("location");
      if (response.status !== 302 || !location) {
        await response.body?.cancel();
        throw new Error("Synthetic authorization did not return a callback.");
      }
      const callbackUrl = new URL(location);
      if (
        callbackUrl.protocol !== "tutti-enterprise:" ||
        callbackUrl.hostname !== "oidc" ||
        callbackUrl.pathname !== "/callback" ||
        !callback.handle?.(callbackUrl.toString())
      ) {
        throw new Error("Synthetic authorization callback was rejected.");
      }
    },
  };
}

function remoteBackendConfigsEqual(
  left: Readonly<RemoteBackendConfig>,
  right: Readonly<RemoteBackendConfig>,
): boolean {
  return (
    left.apiBaseUrl === right.apiBaseUrl &&
    left.assignmentId === right.assignmentId &&
    left.minimumClientVersion === right.minimumClientVersion &&
    left.previewBaseUrl === right.previewBaseUrl &&
    left.schemaVersion === right.schemaVersion &&
    left.watermarkText === right.watermarkText &&
    left.wsTicketUrl === right.wsTicketUrl &&
    left.capabilities.length === right.capabilities.length &&
    left.capabilities.every(
      (capability, index) => capability === right.capabilities[index],
    )
  );
}

function createRendererSessionBootstrap(
  remoteConfig: Readonly<RemoteBackendConfig>,
) {
  const assignmentId = remoteConfig.assignmentId;
  const remoteSession = session.fromPartition(
    resolveRemoteWorkspacePartition(assignmentId),
  );
  const sessionUrl = `${remoteConfig.apiBaseUrl}/desktop-session`;

  const clear = async (): Promise<void> => {
    await remoteSession.clearStorageData();
    await remoteSession.clearCache();
  };

  return {
    async clear() {
      await clear();
    },
    async establish(input: { accessToken: string; signal: AbortSignal }) {
      input.signal.throwIfAborted();
      await clear();
      const response = await remoteSession.fetch(sessionUrl, {
        cache: "no-store",
        headers: { Authorization: `Bearer ${input.accessToken}` },
        method: "POST",
        redirect: "error",
        signal: input.signal,
      });
      if (response.status !== 204) {
        await response.body?.cancel();
        throw new Error("Enterprise renderer session exchange failed.");
      }
      input.signal.throwIfAborted();
    },
  };
}

function createMergeRequestClients(
  remoteConfig: Readonly<RemoteBackendConfig>,
): {
  mergeRequestEnsureClient: DesktopRemoteMergeRequestEnsureClient;
  mergeRequestStatusClient: DesktopRemoteMergeRequestStatusClient;
} {
  return {
    mergeRequestEnsureClient: {
      async ensureMergeRequest(input) {
        assertMergeRequestContext(input, remoteConfig);
        const response = await globalThis.fetch(
          `${remoteConfig.apiBaseUrl}/merge-request/ensure`,
          {
            body: JSON.stringify({
              assignmentId: remoteConfig.assignmentId,
              correlation: input.correlation,
              idempotencyKey: input.idempotencyKey,
            }),
            cache: "no-store",
            headers: {
              Authorization: `Bearer ${input.accessToken}`,
              "Content-Type": "application/json",
              "Idempotency-Key": input.idempotencyKey,
            },
            method: "POST",
            redirect: "error",
            signal: input.signal,
          },
        );
        return readBoundedJson(response, [200, 201]);
      },
    },
    mergeRequestStatusClient: {
      async getMergeRequestStatus(input) {
        assertMergeRequestContext(input, remoteConfig);
        const response = await globalThis.fetch(
          `${remoteConfig.apiBaseUrl}/merge-request/status`,
          {
            cache: "no-store",
            headers: { Authorization: `Bearer ${input.accessToken}` },
            method: "GET",
            redirect: "error",
            signal: input.signal,
          },
        );
        return readBoundedJson(response, [200]);
      },
    },
  };
}

function assertMergeRequestContext(
  input: { apiBaseUrl: string; assignmentId: string },
  remoteConfig: Readonly<RemoteBackendConfig>,
): void {
  if (
    input.apiBaseUrl !== remoteConfig.apiBaseUrl ||
    input.assignmentId !== remoteConfig.assignmentId
  ) {
    throw new Error("Enterprise merge-request scope is invalid.");
  }
}

function createAuthorizedTuttidFetch(
  authorization: DesktopRemoteAccessTokenProvider,
  remoteConfig: Readonly<RemoteBackendConfig>,
): typeof globalThis.fetch {
  const base = new URL(remoteConfig.apiBaseUrl);
  const basePath = base.pathname.endsWith("/")
    ? base.pathname
    : `${base.pathname}/`;

  return async (requestInput, requestInit) => {
    const request = new Request(requestInput, {
      ...requestInit,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    const url = new URL(request.url);
    if (
      url.origin !== base.origin ||
      (url.pathname !== base.pathname && !url.pathname.startsWith(basePath)) ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== ""
    ) {
      throw new Error("Enterprise tuttid request escaped the assignment API.");
    }
    const accessToken = await authorization.getValidAccessToken();
    if (!accessToken) {
      throw new Error("Enterprise access token is unavailable.");
    }
    const headers = new Headers(request.headers);
    if (headers.has("authorization")) {
      throw new Error("Enterprise tuttid request supplied unexpected auth.");
    }
    headers.set("Authorization", `Bearer ${accessToken}`);
    return globalThis.fetch(new Request(request, { headers }));
  };
}

async function requestWebSocketTicket(
  input: {
    accessToken: string;
    afterSeq?: number;
    assignmentId: string;
    correlation: { correlationId: string; callerRequestId?: string };
    idempotencyKey: string;
    sessionId?: string;
    signal: AbortSignal;
    wsTicketUrl: string;
  },
  channel: "events" | "terminal",
  remoteConfig: Readonly<RemoteBackendConfig>,
): Promise<unknown> {
  const assignmentId = remoteConfig.assignmentId;
  if (
    input.assignmentId !== assignmentId ||
    input.wsTicketUrl !== remoteConfig.wsTicketUrl
  ) {
    throw new Error("Enterprise WebSocket ticket scope is invalid.");
  }
  const response = await globalThis.fetch(remoteConfig.wsTicketUrl, {
    body: JSON.stringify({
      ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
      assignmentId,
      channel,
      correlation: input.correlation,
      idempotencyKey: input.idempotencyKey,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    }),
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/json",
      "Idempotency-Key": input.idempotencyKey,
    },
    method: "POST",
    redirect: "error",
    signal: input.signal,
  });
  return readBoundedJson(response, [200, 201]);
}

async function readBoundedJson(
  response: Response,
  expectedStatuses: readonly number[],
): Promise<unknown> {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (
    (Number.isFinite(contentLength) && contentLength > 64 * 1024) ||
    !expectedStatuses.includes(response.status)
  ) {
    await response.body?.cancel();
    throw new Error("Enterprise Gateway request failed.");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > 64 * 1024) {
    throw new Error("Enterprise Gateway response is too large.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Enterprise Gateway response is invalid.");
  }
}

function createFunctionalUpdateService(): AppUpdateService {
  const listeners = new Set<
    (state: AppUpdateState, previous: AppUpdateState) => void
  >();
  let state = createUpdateState("idle", null);
  const update = (next: AppUpdateState): AppUpdateState => {
    const previous = state;
    state = next;
    for (const listener of listeners) {
      listener({ ...next }, { ...previous });
    }
    return { ...state };
  };
  return {
    async checkForUpdates() {
      return update(createUpdateState("up_to_date", new Date().toISOString()));
    },
    async configure(input) {
      if (input.channel !== "stable" || input.policy !== "auto") {
        throw new Error("Enterprise updates must remain automatic and stable.");
      }
      return update(createUpdateState("idle", state.checkedAt));
    },
    dispose() {
      listeners.clear();
    },
    async downloadUpdate() {
      return { ...state };
    },
    getState() {
      return { ...state };
    },
    async installUpdate() {},
    isQuitAndInstallPending() {
      return false;
    },
    onStateChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function createUpdateState(
  status: AppUpdateState["status"],
  checkedAt: string | null,
): AppUpdateState {
  return {
    channel: "stable",
    checkedAt,
    currentVersion: app.getVersion(),
    downloadedBytes: null,
    downloadPercent: null,
    latestVersion: app.getVersion(),
    message: null,
    policy: "auto",
    releaseDate: null,
    releaseName: null,
    releaseNotesUrl: null,
    status,
    totalBytes: null,
  };
}
