import assert from "node:assert/strict";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID
} from "node:crypto";
import { app, session, type Session } from "electron";
import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type { AppUpdateState } from "../../src/shared/contracts/ipc.ts";
import type { RemoteBackendConfig } from "../../src/shared/contracts/runtime.ts";
import {
  createDesktopRemoteBackendRuntime,
  type DesktopRemoteBackendRuntime
} from "../../src/main/desktopBackendRuntime.ts";
import { createElectronEnterpriseDesktopAuthenticationFromRuntime } from "../../src/main/enterprise/electronAuthentication.ts";
import type { EnterpriseDesktopAuthentication } from "../../src/main/enterprise/bootstrap.ts";
import type { EnterpriseDesktopComposition } from "../../src/main/enterprise/entrypoint.ts";
import type { EnterpriseOIDCTokenClient } from "../../src/main/enterprise/oidcContracts.ts";
import type { AppUpdateService } from "../../src/main/update/appUpdateService.ts";
import { resolveRemoteWorkspacePartition } from "../../src/main/windows/workspaceWindowSecurity.ts";
import { resolveRemotePreviewWindowPartition } from "../../src/main/windows/remotePreviewWindowSecurity.ts";
import {
  createEnterpriseRemoteNetworkFixture,
  type EnterpriseRemoteSmokeGatewayRequest
} from "./enterpriseRemoteNetworkFixture.ts";

export const enterpriseRemoteClientSmokeScope =
  "public-client-composition-fixture";
export const enterpriseRemoteClientSmokeAssignmentId = "assignment-smoke-1";
export const enterpriseRemoteClientSmokeTerminalSessionId = "terminal-smoke-1";

const oidcOrigin = "https://id.enterprise-smoke.invalid";
const oidcConfig = {
  authorizationEndpoint: `${oidcOrigin}/oauth2/authorize?audience=tutti-smoke`,
  clientId: "tutti-enterprise-smoke-client",
  credentialKey: "enterprise-remote-client-smoke",
  redirectUri: "tutti-enterprise-smoke://oidc/callback",
  scopes: ["openid", "profile", "offline_access"]
} as const;

export interface EnterpriseRemoteClientSmokeFixture {
  accessToken: string;
  authorizationInvalidationWebSocketsClosed(): boolean;
  automaticEventStreamReconnectVerified(): boolean;
  authentication: EnterpriseDesktopAuthentication;
  callbackPrevented(): boolean;
  cleanup(): Promise<void>;
  composition: EnterpriseDesktopComposition;
  cookieName: string;
  cookieValue: string;
  events: string[];
  gatewayRequests: EnterpriseRemoteSmokeGatewayRequest[];
  getRemoteSession(): Session;
  getPreviewSession(): Session;
  getRuntime(): DesktopRemoteBackendRuntime | null;
  mergeRequestEnsureVerified(): boolean;
  oidcExchangeVerified(): boolean;
  partition: string;
  refreshCredential: string;
  remoteConfig: RemoteBackendConfig;
  revokedRefreshCredentials: string[];
  terminalSessionId: string;
  terminalStreamVerified(): boolean;
  tlsPinVerified(): boolean;
  websocketVerified(): boolean;
}

export async function createEnterpriseRemoteClientSmokeFixture(): Promise<EnterpriseRemoteClientSmokeFixture> {
  const events: string[] = [];
  const revokedRefreshCredentials: string[] = [];
  const accessToken = `enterprise-smoke-access-${randomUUID()}`;
  const refreshCredential = `enterprise-smoke-refresh-${randomUUID()}`;
  const cookieValue = `enterprise-smoke-cookie-${randomUUID()}`;
  const cookieName = "__Host-tutti-enterprise-smoke";
  const networkFixture = await createEnterpriseRemoteNetworkFixture({
    assignmentId: enterpriseRemoteClientSmokeAssignmentId,
    cookieName,
    cookieValue,
    events,
    scope: enterpriseRemoteClientSmokeScope,
    terminalSessionId: enterpriseRemoteClientSmokeTerminalSessionId
  });
  const { gatewayOrigin, gatewayRequests, previewOrigin } = networkFixture;
  const partition = resolveRemoteWorkspacePartition(
    enterpriseRemoteClientSmokeAssignmentId
  );
  const previewPartition = resolveRemotePreviewWindowPartition(
    enterpriseRemoteClientSmokeAssignmentId
  );
  let remoteSession: Session | null = null;
  let previewSession: Session | null = null;
  const resolveRemoteSession = (): Session => {
    remoteSession ??= session.fromPartition(partition);
    return remoteSession;
  };
  const resolvePreviewSession = (): Session => {
    previewSession ??= session.fromPartition(previewPartition);
    return previewSession;
  };
  const remoteConfig: RemoteBackendConfig = Object.freeze({
    apiBaseUrl: `${gatewayOrigin}/api/`,
    assignmentId: enterpriseRemoteClientSmokeAssignmentId,
    capabilities: Object.freeze([
      "files",
      "merge-request",
      "preview",
      "terminal"
    ] as const),
    minimumClientVersion: "0.0.0",
    previewBaseUrl: `${previewOrigin}/snapshots/`,
    schemaVersion: 1,
    watermarkText: "enterprise-smoke@example.invalid · assignment-smoke-1",
    wsTicketUrl: `${gatewayOrigin}/api/ws-tickets`
  });

  let callbackWasPrevented = false;
  let exchangeVerified = false;
  let mergeRequestEnsureWasVerified = false;
  const effectRequestIds = new Set<string>();
  const assertEffectRequestIdentity = (input: {
    correlation: { correlationId: string };
    idempotencyKey: string;
  }): void => {
    for (const value of [
      input.idempotencyKey,
      input.correlation.correlationId
    ]) {
      assert.match(
        value,
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
      );
      assert.equal(effectRequestIds.has(value), false);
      effectRequestIds.add(value);
    }
  };
  let authorizationUrl: URL | null = null;
  let authentication: EnterpriseDesktopAuthentication | null = null;
  const fixtureSafeStorage = createFixtureSafeStorage();
  const tokenClient: EnterpriseOIDCTokenClient = {
    credentialContext: Object.freeze({
      clientId: oidcConfig.clientId,
      issuer: `${oidcOrigin}/`,
      revocationEndpoint: `${oidcOrigin}/oauth2/revoke`,
      tokenEndpoint: `${oidcOrigin}/oauth2/token`
    }),
    async exchangeAuthorizationCode(input) {
      events.push("oidc:exchange");
      assert.equal(input.clientId, oidcConfig.clientId);
      assert.equal(input.code, "enterprise-smoke-authorization-code");
      assert.equal(input.redirectUri, oidcConfig.redirectUri);
      assert.ok(authorizationUrl);
      assert.equal(
        base64Url(createHash("sha256").update(input.codeVerifier).digest()),
        authorizationUrl.searchParams.get("code_challenge")
      );
      assert.equal(
        input.expectedNonce,
        authorizationUrl.searchParams.get("nonce")
      );
      exchangeVerified = true;
      return {
        accessToken,
        expiresAtUnixMs: Date.now() + 60 * 60_000,
        refreshCredential,
        subject: "enterprise-smoke-subject"
      };
    },
    async refresh() {
      throw new Error(
        "Enterprise Remote client smoke must not refresh tokens."
      );
    },
    async revoke(input) {
      events.push("oidc:revoke");
      revokedRefreshCredentials.push(input.refreshCredential);
    }
  };

  authentication = createElectronEnterpriseDesktopAuthenticationFromRuntime(
    { config: oidcConfig, tokenClient },
    {
      app: {
        getPath(name) {
          assert.equal(name, "userData");
          return app.getPath("userData");
        }
      },
      safeStorage: fixtureSafeStorage,
      shell: {
        async openExternal(value) {
          events.push("oidc:browser");
          authorizationUrl = new URL(value);
          assert.equal(
            authorizationUrl.searchParams.get("code_challenge_method"),
            "S256"
          );
          assert.ok(authorizationUrl.searchParams.get("state"));
          assert.ok(authorizationUrl.searchParams.get("nonce"));
          setImmediate(() => {
            const state = authorizationUrl?.searchParams.get("state") ?? "";
            const callback = new URL(oidcConfig.redirectUri);
            callback.searchParams.set(
              "code",
              "enterprise-smoke-authorization-code"
            );
            callback.searchParams.set("state", state);
            const event = {
              preventDefault() {
                callbackWasPrevented = true;
              }
            };
            events.push("oidc:callback");
            app.emit("open-url", event as Electron.Event, callback.toString());
          });
        }
      }
    }
  );

  const updateService = createFixtureUpdateService(events);
  const tuttidClient = createFixtureTuttidClient(events);
  let runtime: DesktopRemoteBackendRuntime | null = null;
  let businessTicketSequence = 0;
  let terminalTicketSequence = 0;

  const composition: EnterpriseDesktopComposition = {
    authentication,
    bootstrapVerifier: {
      async verifyRemoteBackendConfig(config) {
        events.push("bootstrap:verify");
        const { mode, ...remoteFields } = config as Readonly<
          RemoteBackendConfig & { mode: "remote" }
        >;
        assert.equal(mode, "remote");
        assert.deepEqual(remoteFields, remoteConfig);
      }
    },
    createEnterpriseUpdateService() {
      events.push("updater:create");
      return updateService;
    },
    createRemoteBackendRuntime({ authorization }) {
      events.push("runtime:create");
      runtime = createDesktopRemoteBackendRuntime({
        accessTokenProvider: authorization,
        backendConfig: remoteConfig,
        mergeRequestEnsureClient: {
          async ensureMergeRequest(input) {
            events.push("merge-request:ensure");
            assert.equal(input.accessToken, accessToken);
            assert.equal(input.apiBaseUrl, remoteConfig.apiBaseUrl);
            assert.equal(
              input.assignmentId,
              enterpriseRemoteClientSmokeAssignmentId
            );
            assertEffectRequestIdentity(input);
            assert.equal(input.signal.aborted, false);
            mergeRequestEnsureWasVerified = true;
            return createFixtureMergeRequestStatus();
          }
        },
        mergeRequestStatusClient: {
          async getMergeRequestStatus(input) {
            events.push("merge-request:status");
            assert.equal(input.accessToken, accessToken);
            assert.equal(input.apiBaseUrl, remoteConfig.apiBaseUrl);
            assert.equal(
              input.assignmentId,
              enterpriseRemoteClientSmokeAssignmentId
            );
            assert.equal(input.signal.aborted, false);
            return createFixtureMergeRequestStatus();
          }
        },
        previewResolverClient: {
          async resolvePreviewUrl(input) {
            events.push("preview:resolve");
            assert.equal(input.accessToken, accessToken);
            assert.equal(
              input.assignmentId,
              enterpriseRemoteClientSmokeAssignmentId
            );
            assert.equal(input.port, 3000);
            assert.equal(input.path, "dashboard/");
            assert.equal(input.signal.aborted, false);
            return `${previewOrigin}/snapshots/assignment-smoke-1/3000/dashboard/?ticket=fixture-preview-ticket`;
          }
        },
        rendererSessionBootstrap: {
          async clear() {
            events.push("renderer-session:clear");
            const currentSession = resolveRemoteSession();
            await currentSession.clearStorageData();
            await currentSession.clearCache();
          },
          async establish(input) {
            events.push("renderer-session:establish");
            assert.equal(input.accessToken, accessToken);
            assert.deepEqual(input.backendConfig, remoteConfig);
            input.signal.throwIfAborted();
            const currentSession = resolveRemoteSession();
            const currentPreviewSession = resolvePreviewSession();
            networkFixture.installCertificatePin(currentSession);
            networkFixture.installCertificatePin(currentPreviewSession);
            await currentPreviewSession.cookies.set({
              httpOnly: true,
              name: cookieName,
              path: "/",
              sameSite: "no_restriction",
              secure: true,
              url: previewOrigin,
              value: cookieValue
            });
          }
        },
        tuttidClient,
        wsTicketClient: {
          async createBusinessEventStreamUrl(input) {
            assertEffectRequestIdentity(input);
            businessTicketSequence += 1;
            return createFixtureWebSocketTicketResult({
              assignmentId: input.assignmentId,
              channel: "events",
              idempotencyKey: input.idempotencyKey,
              ticketId: `business-${businessTicketSequence}`,
              url: `${gatewayOrigin.replace(/^https:/u, "wss:")}/events?ticket=business-${businessTicketSequence}`
            });
          },
          async createTerminalStreamUrl(input) {
            assertEffectRequestIdentity(input);
            assert.equal(input.accessToken, accessToken);
            assert.equal(
              input.assignmentId,
              enterpriseRemoteClientSmokeAssignmentId
            );
            assert.equal(input.afterSeq, 6);
            assert.equal(
              input.sessionId,
              enterpriseRemoteClientSmokeTerminalSessionId
            );
            assert.equal(
              input.workspaceId,
              enterpriseRemoteClientSmokeAssignmentId
            );
            assert.equal(input.signal.aborted, false);
            terminalTicketSequence += 1;
            return createFixtureWebSocketTicketResult({
              afterSeq: input.afterSeq,
              assignmentId: input.assignmentId,
              channel: "terminal",
              idempotencyKey: input.idempotencyKey,
              sessionId: input.sessionId,
              ticketId: `terminal-${terminalTicketSequence}`,
              url: `${gatewayOrigin.replace(/^https:/u, "wss:")}/terminals/${encodeURIComponent(input.sessionId)}?ticket=terminal-${terminalTicketSequence}`
            });
          }
        }
      });
      return runtime;
    },
    async handleRequiredClientUpdate() {
      throw new Error(
        "Enterprise Remote client smoke unexpectedly required an update."
      );
    }
  };

  return {
    accessToken,
    authorizationInvalidationWebSocketsClosed:
      networkFixture.authorizationInvalidationWebSocketsClosed,
    automaticEventStreamReconnectVerified:
      networkFixture.automaticEventStreamReconnectVerified,
    authentication,
    callbackPrevented: () => callbackWasPrevented,
    async cleanup() {
      try {
        await runtime?.stop();
      } finally {
        await networkFixture.stop();
      }
    },
    composition,
    cookieName,
    cookieValue,
    events,
    gatewayRequests,
    getRemoteSession: resolveRemoteSession,
    getPreviewSession: resolvePreviewSession,
    getRuntime: () => runtime,
    mergeRequestEnsureVerified: () => mergeRequestEnsureWasVerified,
    oidcExchangeVerified: () => exchangeVerified,
    partition,
    refreshCredential,
    remoteConfig,
    revokedRefreshCredentials,
    terminalSessionId: enterpriseRemoteClientSmokeTerminalSessionId,
    terminalStreamVerified: networkFixture.terminalStreamVerified,
    tlsPinVerified: networkFixture.tlsPinVerified,
    websocketVerified: networkFixture.websocketVerified
  };
}

function createFixtureMergeRequestStatus() {
  return {
    assignmentId: enterpriseRemoteClientSmokeAssignmentId,
    sourceBranch: "sandbox/enterprise-smoke/assignment-smoke-1",
    status: "open",
    targetBranch: "main",
    title: "Enterprise smoke merge request",
    updatedAt: "2026-07-13T00:00:00.000Z",
    url: "https://gitlab.enterprise-smoke.invalid/group/project/-/merge_requests/1"
  } as const;
}

function createFixtureWebSocketTicketResult(input: {
  afterSeq?: number;
  assignmentId: string;
  channel: "events" | "terminal";
  idempotencyKey: string;
  sessionId?: string;
  ticketId: string;
  url: string;
}) {
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + 30_000);
  const auditRecordId = `audit-${randomUUID()}`;
  return {
    receipt: {
      assignmentId: input.assignmentId,
      auditRecordId,
      completedAt: issuedAt.toISOString(),
      idempotencyKey: input.idempotencyKey,
      operation: "websocket-ticket",
      outcome: "applied",
      requestFingerprint: `sha256:${createHash("sha256")
        .update(
          JSON.stringify({
            afterSeq: input.afterSeq ?? null,
            assignmentId: input.assignmentId,
            channel: input.channel,
            sessionId: input.sessionId ?? null
          }),
          "utf8"
        )
        .digest("hex")}`
    },
    ticket: {
      assignmentId: input.assignmentId,
      auditRecordId,
      channel: input.channel,
      expiresAt: expiresAt.toISOString(),
      issuedAt: issuedAt.toISOString(),
      outcome: "issued",
      policyVersion: 1,
      ticketId: input.ticketId,
      url: input.url,
      ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId })
    }
  };
}

function createFixtureSafeStorage() {
  const key = randomBytes(32);
  return {
    decryptString(encrypted: Buffer): string {
      if (encrypted.byteLength < 28) {
        throw new Error("Enterprise smoke encrypted credential is invalid.");
      }
      const iv = encrypted.subarray(0, 12);
      const tag = encrypted.subarray(12, 28);
      const ciphertext = encrypted.subarray(28);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([
        decipher.update(ciphertext),
        decipher.final()
      ]).toString("utf8");
    },
    encryptString(plaintext: string): Buffer {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ciphertext = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final()
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
    },
    getSelectedStorageBackend() {
      return "gnome_libsecret";
    },
    isEncryptionAvailable() {
      return true;
    }
  };
}

function createFixtureTuttidClient(events: string[]): TuttidClient {
  const supported = {
    async getDesktopPreferences() {
      events.push("client:preferences");
      throw new Error("Enterprise smoke uses default desktop preferences.");
    },
    async getStartupWorkspace() {
      events.push("client:startup-workspace");
      return {
        id: enterpriseRemoteClientSmokeAssignmentId,
        lastOpenedAt: null,
        name: "Enterprise Smoke Assignment"
      };
    },
    async getWorkspaceAgentSession() {
      throw new Error("Enterprise smoke has no Agent sessions.");
    },
    async listWorkspaceAgentSessions() {
      return { sessions: [] };
    },
    async listWorkspaces() {
      return {
        workspaces: [
          {
            id: enterpriseRemoteClientSmokeAssignmentId,
            lastOpenedAt: null,
            name: "Enterprise Smoke Assignment"
          }
        ]
      };
    }
  };
  return new Proxy(supported, {
    get(target, property, receiver) {
      if (Reflect.has(target, property)) {
        return Reflect.get(target, property, receiver);
      }
      if (typeof property !== "string") {
        return undefined;
      }
      return async () => {
        throw new Error(
          `Enterprise smoke client method is unavailable: ${property}`
        );
      };
    }
  }) as unknown as TuttidClient;
}

function createFixtureUpdateService(events: string[]): AppUpdateService {
  const listeners = new Set<
    (state: AppUpdateState, previous: AppUpdateState) => void
  >();
  let state = createUpdateState("idle", null);
  const update = (next: AppUpdateState): AppUpdateState => {
    const previous = state;
    state = next;
    for (const listener of listeners) {
      listener({ ...state }, { ...previous });
    }
    return { ...state };
  };
  return {
    async checkForUpdates() {
      events.push("updater:check");
      return update(createUpdateState("up_to_date", new Date().toISOString()));
    },
    async configure(input) {
      events.push("updater:configure");
      assert.equal(input.channel, "stable");
      assert.equal(input.policy, "auto");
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
    }
  };
}

function createUpdateState(
  status: AppUpdateState["status"],
  checkedAt: string | null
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
    totalBytes: null
  };
}

function base64Url(value: Buffer): string {
  return value
    .toString("base64")
    .replace(/=/gu, "")
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_");
}
