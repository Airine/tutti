import assert from "node:assert/strict";
import test from "node:test";
import type { AppUpdateService } from "../update/appUpdateService.ts";
import type { DesktopRemoteBackendRuntime } from "../desktopBackendRuntime.ts";
import { createDesktopRemoteAuthorizationLease } from "../desktopRemoteAuthorization.ts";
import type { BootstrapDesktopAppOptions } from "../bootstrap.ts";
import {
  bootstrapEnterpriseDesktopApp,
  createEnterpriseDesktopBootstrapOptions,
  type EnterpriseDesktopBootstrap,
  type EnterpriseDesktopComposition
} from "./entrypoint.ts";

test("enterprise desktop entrypoint forwards only explicit remote composition", async () => {
  const calls: string[] = [];
  const runtime = createRemoteRuntime();
  const updateService = createUpdateService();
  const composition = createComposition({
    async createEnterpriseUpdateService() {
      calls.push("update:create");
      return updateService;
    },
    async createHostServices() {
      calls.push("host:create");
      return {} as never;
    },
    async createRemoteBackendRuntime(input) {
      calls.push("runtime:create");
      assert.deepEqual(Object.keys(input), ["authorization"]);
      assert.deepEqual(Object.keys(input.authorization), [
        "getValidAccessToken"
      ]);
      assert.equal(
        await input.authorization.getValidAccessToken(),
        "short-lived-access"
      );
      return runtime;
    },
    async handleRequiredClientUpdate() {
      calls.push("update:required");
    },
    remoteContentProtection: false
  });

  const options = createEnterpriseDesktopBootstrapOptions(composition);
  assert.equal(options.enterpriseAuthentication, composition.authentication);
  assert.equal(options.remoteContentProtection, false);
  assert.equal(options.runtimeMode, "remote");
  assert.equal(await options.createBackendRuntime?.(), runtime);
  assert.equal(
    await options.serviceFactories?.createUpdateService?.(),
    updateService
  );
  await options.serviceFactories?.createHostServices?.({} as never);
  await options.serviceFactories?.handleRequiredClientUpdate?.({
    currentVersion: "1.0.0",
    minimumVersion: "2.0.0"
  });
  assert.equal(
    options.serviceFactories?.enterpriseBootstrapVerifier,
    composition.bootstrapVerifier
  );
  assert.deepEqual(calls, [
    "runtime:create",
    "update:create",
    "host:create",
    "update:required"
  ]);
});

test("enterprise desktop entrypoint rejects a Local runtime without bootstrapping it", async () => {
  const options = createEnterpriseDesktopBootstrapOptions(
    createComposition({
      createRemoteBackendRuntime() {
        return {
          mode: "local"
        } as unknown as DesktopRemoteBackendRuntime;
      }
    })
  );

  await assert.rejects(
    async () => options.createBackendRuntime!(),
    /must return a remote backend runtime/u
  );
});

test("enterprise desktop entrypoint binds OIDC invalidation to the remote runtime", async () => {
  let notify: ((reason: "logout") => void) | undefined;
  const base = createComposition();
  const runtime = createRemoteRuntime();
  const options = createEnterpriseDesktopBootstrapOptions(
    createComposition({
      authentication: {
        ...base.authentication,
        subscribeAuthorizationInvalidation(listener) {
          notify = listener as (reason: "logout") => void;
          return () => undefined;
        }
      },
      createRemoteBackendRuntime() {
        return runtime;
      }
    })
  );
  assert.equal(await options.createBackendRuntime?.(), runtime);

  notify?.("logout");

  assert.deepEqual(runtime.authorization.snapshot(), {
    active: false,
    epoch: 1,
    reason: "logout"
  });
  assert.throws(
    () => runtime.authorization.assertCurrent(),
    /no longer active/u
  );
});

test("enterprise desktop entrypoint stops a runtime when authorization binding fails", async () => {
  const base = createComposition();
  const runtime = createRemoteRuntime();
  let stopCalls = 0;
  runtime.stop = async () => {
    stopCalls += 1;
    runtime.authorization.invalidate("runtime_stop");
  };
  const options = createEnterpriseDesktopBootstrapOptions(
    createComposition({
      authentication: {
        ...base.authentication,
        subscribeAuthorizationInvalidation() {
          throw new Error("authorization binding failed");
        }
      },
      createRemoteBackendRuntime() {
        return runtime;
      }
    })
  );

  await assert.rejects(
    async () => options.createBackendRuntime!(),
    /authorization binding failed/u
  );

  assert.equal(stopCalls, 1);
  assert.deepEqual(runtime.authorization.snapshot(), {
    active: false,
    epoch: 1,
    reason: "runtime_stop"
  });
});

test("enterprise desktop entrypoint requires every security-critical dependency", () => {
  const valid = createComposition();
  for (const [name, composition, pattern] of [
    ["composition", null, /composition is required/u],
    [
      "authentication",
      { ...valid, authentication: undefined },
      /authentication is required/u
    ],
    [
      "bootstrap verifier",
      { ...valid, bootstrapVerifier: undefined },
      /bootstrap verifier is required/u
    ],
    [
      "runtime",
      { ...valid, createRemoteBackendRuntime: undefined },
      /runtime factory is required/u
    ],
    [
      "updater",
      { ...valid, createEnterpriseUpdateService: undefined },
      /update service factory is required/u
    ],
    [
      "required update",
      { ...valid, handleRequiredClientUpdate: undefined },
      /required client update handler is required/u
    ],
    [
      "host services",
      { ...valid, createHostServices: true },
      /host service factory is invalid/u
    ],
    [
      "content protection",
      { ...valid, remoteContentProtection: "disabled" },
      /content protection policy is invalid/u
    ]
  ] as const) {
    assert.throws(
      () =>
        createEnterpriseDesktopBootstrapOptions(
          composition as unknown as EnterpriseDesktopComposition
        ),
      pattern,
      name
    );
  }
});

test("enterprise desktop bootstrap delegates the validated options", async () => {
  const composition = createComposition();
  let received: BootstrapDesktopAppOptions | undefined;

  await bootstrapEnterpriseDesktopApp(composition, async (options) => {
    received = options;
  });

  assert.ok(received);
  assert.equal(received.enterpriseAuthentication, composition.authentication);
  assert.equal(received.runtimeMode, "remote");
  assert.equal((await received.createBackendRuntime?.())?.mode, "remote");
});

test("enterprise desktop entrypoint requires a statically supplied bootstrap", async () => {
  await assert.rejects(
    bootstrapEnterpriseDesktopApp(
      createComposition(),
      undefined as unknown as EnterpriseDesktopBootstrap
    ),
    /desktop bootstrap is required/u
  );
});

function createComposition(
  overrides: Partial<EnterpriseDesktopComposition> = {}
): EnterpriseDesktopComposition {
  return {
    authentication: {
      callbackProtocolScheme: "tutti-enterprise",
      async getValidAccessToken() {
        return "short-lived-access";
      },
      handleCallbackUrl() {
        return false;
      },
      async logout() {},
      async prepare() {},
      subscribeAuthorizationInvalidation() {
        return () => undefined;
      },
      async waitForAuthorizationCleanup() {
        return undefined;
      }
    },
    bootstrapVerifier: {
      async verifyRemoteBackendConfig() {}
    },
    createEnterpriseUpdateService: createUpdateService,
    createRemoteBackendRuntime: createRemoteRuntime,
    async handleRequiredClientUpdate() {},
    ...overrides
  };
}

function createRemoteRuntime(): DesktopRemoteBackendRuntime {
  return {
    authorization: createDesktopRemoteAuthorizationLease(),
    consumeWebSocketTicketUrl() {
      return false;
    },
    mode: "remote",
    tuttidClient: {} as DesktopRemoteBackendRuntime["tuttidClient"],
    async getBackendConfig() {
      return {
        apiBaseUrl: "https://gateway.example.test/api/",
        assignmentId: "assignment-1",
        capabilities: [],
        minimumClientVersion: "1.2.3",
        mode: "remote",
        previewBaseUrl: "https://preview.example.test/",
        schemaVersion: 1,
        watermarkText: "intern@example.test · assignment-1",
        wsTicketUrl: "https://gateway.example.test/ws-tickets"
      };
    },
    async getBusinessEventStreamUrl() {
      return "wss://gateway.example.test/events";
    },
    async refreshRendererSession() {},
    async ensureMergeRequest() {
      return {
        assignmentId: "assignment-1",
        sourceBranch: null,
        status: "unavailable",
        targetBranch: null,
        title: null,
        updatedAt: null,
        url: null
      };
    },
    async getMergeRequestStatus() {
      return {
        assignmentId: "assignment-1",
        sourceBranch: null,
        status: "unavailable",
        targetBranch: null,
        title: null,
        updatedAt: null,
        url: null
      };
    },
    async getTerminalStreamUrl() {
      return "wss://gateway.example.test/terminal";
    },
    async resolvePreviewUrl() {
      return "https://preview.example.test/assignment-1/port/3000/";
    },
    async start() {},
    async stop() {}
  };
}

function createUpdateService(): AppUpdateService {
  return {
    async checkForUpdates() {
      throw new Error("not used");
    },
    async configure() {
      throw new Error("not used");
    },
    dispose() {},
    async downloadUpdate() {
      throw new Error("not used");
    },
    getState() {
      throw new Error("not used");
    },
    async installUpdate() {
      throw new Error("not used");
    },
    isQuitAndInstallPending() {
      return false;
    },
    onStateChanged() {
      return () => undefined;
    }
  };
}
