import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createDesktopAppServices,
  type CreateDesktopAppServicesOptions
} from "./desktopAppServices.ts";
import type { DesktopDaemonRuntime } from "./desktopDaemonRuntime";
import type { DesktopBackendRuntime } from "./desktopBackendRuntime.ts";
import type { DesktopHostServices } from "./desktopHostServices";
import type { DesktopLogger } from "./logging";
import type { AppUpdateService } from "./update/appUpdateService";
import { defaultDesktopWorkbenchShortcuts } from "../shared/preferences/index.ts";
import {
  createDesktopRemoteAuthorizationLease,
  DesktopRemoteAuthorizationError
} from "./desktopRemoteAuthorization.ts";

function createLogger(events: string[]): DesktopLogger {
  return {
    debug() {},
    info() {},
    warn(message) {
      events.push(`warn:${message}`);
    },
    error(message) {
      events.push(`error:${message}`);
    },
    async close() {}
  };
}

function createOptions(events: string[]): CreateDesktopAppServicesOptions {
  return {
    appVersion: "1.2.3",
    fallbackLocale: "en",
    logger: createLogger(events),
    preloadPath: "/tmp/preload.mjs",
    remotePreloadPath: "/tmp/remote-preload.mjs"
  };
}

function createHostServices(): DesktopHostServices {
  return {
    fileDialogs: {
      async selectAppArchive() {
        throw new Error("not used");
      },
      async selectAppArchiveExportPath() {
        throw new Error("not used");
      },
      async selectAppIconImage() {
        throw new Error("not used");
      },
      async selectDirectory() {
        throw new Error("not used");
      },
      async selectUploadFiles() {
        throw new Error("not used");
      }
    },
    preferences: {
      getAgentComposerDefaultsByProvider() {
        return {};
      },
      getAgentGUIConversationRailCollapsedByProvider() {
        return {};
      },
      getAgentConversationDetailMode() {
        return "coding";
      },
      getAppCatalogChannel() {
        return "production";
      },
      getDefaultAgentProvider() {
        return "codex";
      },
      getFeatureFlags() {
        return {};
      },
      getBrowserUseConnectionMode() {
        return "isolated";
      },
      getDockIconStyle() {
        return "default";
      },
      getDockPlacement() {
        return "bottom";
      },
      getFileDefaultOpenersByExtension() {
        return { html: "defaultBrowser" };
      },
      getLocale() {
        return "en";
      },
      getMinimizeAnimation() {
        return "scale";
      },
      getSleepPreventionMode() {
        return "never";
      },
      getThemeSource() {
        return "system";
      },
      getUpdateChannel() {
        return "stable";
      },
      getUpdatePolicy() {
        return "prompt";
      },
      getWorkbenchShortcuts() {
        return defaultDesktopWorkbenchShortcuts;
      },
      getWorkbenchWindowSnapping() {
        return {
          enabled: false,
          shortcutPreset: "commandArrows"
        };
      },
      subscribe() {
        return () => undefined;
      },
      sync() {
        return undefined;
      }
    },
    workspaceLaunch: {
      async openStartupWindow() {},
      async showAgentWindow() {},
      async showRemotePreview() {},
      async showWorkspace() {}
    }
  };
}

function createUpdateService(): AppUpdateService {
  let state = createUpdateState();
  return {
    async checkForUpdates() {
      state = createUpdateState({
        checkedAt: new Date().toISOString(),
        status: "up_to_date"
      });
      return state;
    },
    async configure(input) {
      state = createUpdateState({
        channel: input.channel ?? "stable",
        policy: input.policy
      });
      return state;
    },
    dispose() {},
    async downloadUpdate() {
      throw new Error("not used");
    },
    getState() {
      return state;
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

function createUpdateState(
  overrides: Partial<ReturnType<AppUpdateService["getState"]>> = {}
): ReturnType<AppUpdateService["getState"]> {
  return {
    channel: "stable",
    checkedAt: null,
    currentVersion: "1.2.3",
    downloadedBytes: null,
    downloadPercent: null,
    latestVersion: null,
    message: null,
    policy: "auto",
    releaseDate: null,
    releaseName: null,
    releaseNotesUrl: null,
    status: "idle",
    totalBytes: null,
    ...overrides
  };
}

test("createDesktopAppServices starts tuttid before creating host services", async () => {
  const events: string[] = [];
  let updateSubscriptions = 0;
  const updateService = createUpdateService();
  updateService.onStateChanged = () => {
    updateSubscriptions += 1;
    return () => undefined;
  };
  const daemonRuntime: DesktopDaemonRuntime = {
    mode: "local",
    daemonEndpoint: {
      accessToken: "token",
      boundAddr: null,
      listenerInfoPath: "/tmp/tuttid.listener.json",
      pidPath: "/tmp/tuttid.pid",
      requestedAddr: "127.0.0.1:0"
    },
    async getBackendConfig() {
      return {
        accessToken: "token",
        baseUrl: "http://127.0.0.1:1234",
        mode: "local"
      };
    },
    async getBusinessEventStreamUrl() {
      return "ws://127.0.0.1:1234/v1/events/ws";
    },
    async getTerminalStreamUrl() {
      return "ws://127.0.0.1:1234/v1/terminals/terminal-1/ws";
    },
    async start() {
      events.push("tuttid:start");
    },
    async stop() {},
    tuttid: {
      async getHealth() {
        throw new Error("not used");
      },
      async start() {
        throw new Error("not used");
      },
      async stop() {}
    },
    tuttidClient: {
      async createWorkspace() {
        throw new Error("not used");
      },
      async getStartupWorkspace() {
        throw new Error("not used");
      },
      async listWorkspaces() {
        throw new Error("not used");
      },
      async openWorkspace() {
        throw new Error("not used");
      }
    } as unknown as DesktopDaemonRuntime["tuttidClient"]
  };

  const services = await createDesktopAppServices(
    {
      ...createOptions(events),
      rendererUrl: "http://127.0.0.1:5173"
    },
    {
      createBackendRuntime() {
        events.push("daemon-runtime:create");
        return daemonRuntime;
      },
      async createHostServices(options) {
        events.push("host-services:create");
        assert.equal(options.expectedWorkspaceID, undefined);
        assert.equal(options.rendererUrl, "http://127.0.0.1:5173");
        return createHostServices();
      },
      createUpdateService() {
        events.push("update-service:create");
        return updateService;
      },
      ensureCliShim() {
        events.push("cli-shim:ensure");
        return {
          installed: false,
          shimPath: "/tmp/tutti/bin/tutti"
        };
      }
    }
  );

  assert.deepEqual(events, [
    "daemon-runtime:create",
    "update-service:create",
    "tuttid:start",
    "cli-shim:ensure",
    "host-services:create"
  ]);
  assert.equal(services.backendRuntime, daemonRuntime);
  assert.equal(services.tuttidClient, daemonRuntime.tuttidClient);
  assert.equal(updateSubscriptions, 0);
});

test("createDesktopAppServices rejects when managed tuttid fails to start", async () => {
  const events: string[] = [];
  const startError = new Error("listener info timeout");
  const dir = await mkdtemp(join(tmpdir(), "tutti-desktop-services-"));
  const startupFailureQueuePath = join(dir, "startup-failures.jsonl");
  const daemonRuntime: DesktopDaemonRuntime = {
    mode: "local",
    daemonEndpoint: {
      accessToken: "token",
      boundAddr: null,
      listenerInfoPath: "/tmp/tuttid.listener.json",
      pidPath: "/tmp/tuttid.pid",
      requestedAddr: "127.0.0.1:0"
    },
    async getBackendConfig() {
      return {
        accessToken: "token",
        baseUrl: "http://127.0.0.1:1234",
        mode: "local"
      };
    },
    async getBusinessEventStreamUrl() {
      return "ws://127.0.0.1:1234/v1/events/ws";
    },
    async getTerminalStreamUrl() {
      return "ws://127.0.0.1:1234/v1/terminals/terminal-1/ws";
    },
    async start() {
      events.push("tuttid:start");
      throw startError;
    },
    async stop() {},
    tuttid: {
      async getHealth() {
        throw new Error("not used");
      },
      async start() {
        throw new Error("not used");
      },
      async stop() {}
    },
    tuttidClient: {} as DesktopDaemonRuntime["tuttidClient"]
  };

  await assert.rejects(
    createDesktopAppServices(
      {
        ...createOptions(events),
        startupFailureQueuePath
      },
      {
        createBackendRuntime() {
          events.push("daemon-runtime:create");
          return daemonRuntime;
        },
        async createHostServices() {
          events.push("host-services:create");
          return createHostServices();
        },
        createUpdateService() {
          events.push("update-service:create");
          return createUpdateService();
        },
        ensureCliShim() {
          events.push("cli-shim:ensure");
          return {
            installed: false,
            shimPath: "/tmp/tutti/bin/tutti"
          };
        }
      }
    ),
    startError
  );

  assert.deepEqual(events, [
    "daemon-runtime:create",
    "update-service:create",
    "tuttid:start",
    "error:failed to start managed tuttid"
  ]);
  const queued = await readFile(startupFailureQueuePath, "utf8");
  assert.match(queued, /"name":"daemon.startup_failed"/);
});

test("createDesktopAppServices skips local startup work for a remote backend", async () => {
  const events: string[] = [];
  let invalidateRemoteAuthorization: (() => boolean) | undefined;
  const remoteRuntime = createRemoteBackendRuntime({
    consumeWebSocketTicketUrl(url) {
      events.push(`ticket:consume:${url}`);
      return url === "wss://gateway.example.test/events?ticket=one";
    },
    start() {
      events.push("remote:start");
      return Promise.resolve();
    }
  });

  const services = await createDesktopAppServices(createOptions(events), {
    createBackendRuntime() {
      events.push("backend-runtime:create");
      return remoteRuntime;
    },
    async createHostServices(options) {
      events.push("host-services:create");
      assert.equal(options.expectedWorkspaceID, "assignment-1");
      assert.equal(options.preloadPath, "/tmp/preload.mjs");
      assert.equal(options.remotePreloadPath, "/tmp/remote-preload.mjs");
      assert.equal(options.rendererUrl, undefined);
      assert.deepEqual(options.remoteCapabilities, []);
      invalidateRemoteAuthorization = options.invalidateRemoteAuthorization;
      assert.equal(typeof invalidateRemoteAuthorization, "function");
      assert.equal(
        options.consumeRemoteWebSocketTicketUrl?.(
          "wss://gateway.example.test/events?ticket=one"
        ),
        true
      );
      assert.equal(
        options.remoteWatermarkText,
        "intern@example.test · assignment-1"
      );
      return createHostServices();
    },
    createUpdateService() {
      events.push("update-service:create");
      return createUpdateService();
    },
    enterpriseBootstrapVerifier: {
      async verifyRemoteBackendConfig(config) {
        events.push("bootstrap:verify");
        assert.equal(config.assignmentId, "assignment-1");
      }
    },
    async handleRequiredClientUpdate() {},
    ensureCliShim() {
      events.push("cli-shim:ensure");
      return {
        installed: false,
        shimPath: "/tmp/tutti/bin/tutti"
      };
    }
  });

  assert.deepEqual(events, [
    "backend-runtime:create",
    "update-service:create",
    "bootstrap:verify",
    "remote:start",
    "host-services:create",
    "ticket:consume:wss://gateway.example.test/events?ticket=one"
  ]);
  assert.equal(services.backendRuntime, remoteRuntime);
  assert.equal(services.tuttidClient, remoteRuntime.tuttidClient);
  assert.equal(invalidateRemoteAuthorization?.(), true);
  assert.equal(invalidateRemoteAuthorization?.(), false);
  assert.equal(remoteRuntime.mode, "remote");
  if (remoteRuntime.mode !== "remote") {
    throw new Error("expected remote test runtime");
  }
  assert.throws(
    () => remoteRuntime.authorization.assertCurrent(),
    /Remote desktop authorization is no longer active/u
  );
});

test("remote desktop composition rejects development renderer URLs", async () => {
  const events: string[] = [];
  const remoteRuntime = createRemoteBackendRuntime({
    async stop() {
      events.push("remote:stop");
    }
  });

  await assert.rejects(
    createDesktopAppServices(
      {
        ...createOptions(events),
        rendererUrl: "https://gateway.example.test/renderer"
      },
      {
        createBackendRuntime() {
          return remoteRuntime;
        }
      }
    ),
    /does not support a development renderer URL/u
  );
  assert.deepEqual(events, ["remote:stop"]);
});

test("remote updater guard observes transient failure during backend startup", async () => {
  const events: string[] = [];
  let state = createUpdateState();
  const listeners = new Set<
    Parameters<AppUpdateService["onStateChanged"]>[0]
  >();
  const updateService: AppUpdateService = {
    ...createUpdateService(),
    async configure() {
      events.push("update:configure");
      return state;
    },
    async checkForUpdates() {
      events.push("update:check");
      state = createUpdateState({
        checkedAt: new Date().toISOString(),
        status: "up_to_date"
      });
      return state;
    },
    getState() {
      return state;
    },
    onStateChanged(listener) {
      events.push("update:subscribe");
      listeners.add(listener);
      return () => {
        events.push("update:unsubscribe");
        listeners.delete(listener);
      };
    }
  };
  const emit = (next: ReturnType<AppUpdateService["getState"]>): void => {
    const previous = state;
    state = next;
    for (const listener of [...listeners]) {
      listener(next, previous);
    }
  };
  const remoteRuntime = createRemoteBackendRuntime({
    async start() {
      events.push("remote:start");
      emit(createUpdateState({ status: "error" }));
      emit(createUpdateState({ status: "idle" }));
    },
    async stop() {
      events.push("remote:stop");
    }
  });

  await assert.rejects(
    createDesktopAppServices(createOptions(events), {
      createBackendRuntime: () => remoteRuntime,
      async createHostServices() {
        events.push("host-services:create");
        return createHostServices();
      },
      createUpdateService: () => updateService,
      enterpriseBootstrapVerifier: {
        async verifyRemoteBackendConfig() {}
      },
      async handleRequiredClientUpdate() {}
    }),
    DesktopRemoteAuthorizationError
  );

  assert.equal(
    events.indexOf("update:subscribe") < events.indexOf("remote:start"),
    true
  );
  assert.equal(events.includes("host-services:create"), false);
  assert.equal(events.includes("update:unsubscribe"), true);
  assert.equal(events.includes("remote:stop"), true);
  if (remoteRuntime.mode === "remote") {
    assert.deepEqual(remoteRuntime.authorization.snapshot(), {
      active: false,
      epoch: 1,
      reason: "update_readiness_failed"
    });
  }
});

test("remote updater drift before guard snapshot prevents backend startup", async () => {
  const events: string[] = [];
  let state = createUpdateState();
  const updateService: AppUpdateService = {
    ...createUpdateService(),
    async configure() {
      events.push("update:configure");
      return state;
    },
    async checkForUpdates() {
      events.push("update:check");
      state = createUpdateState({
        checkedAt: new Date().toISOString(),
        status: "up_to_date"
      });
      return state;
    },
    getState() {
      events.push("update:snapshot");
      return state;
    },
    onStateChanged() {
      events.push("update:subscribe");
      state = createUpdateState({ status: "error" });
      return () => events.push("update:unsubscribe");
    }
  };
  const remoteRuntime = createRemoteBackendRuntime({
    async start() {
      events.push("remote:start");
    },
    async stop() {
      events.push("remote:stop");
    }
  });

  await assert.rejects(
    createDesktopAppServices(createOptions(events), {
      createBackendRuntime: () => remoteRuntime,
      createUpdateService: () => updateService,
      enterpriseBootstrapVerifier: {
        async verifyRemoteBackendConfig() {}
      },
      async handleRequiredClientUpdate() {}
    }),
    DesktopRemoteAuthorizationError
  );

  assert.equal(events.includes("remote:start"), false);
  assert.equal(events.includes("update:unsubscribe"), true);
  assert.equal(events.includes("remote:stop"), true);
});

test("remote desktop composition fails closed without an enterprise updater", async () => {
  const events: string[] = [];
  const remoteRuntime = createRemoteBackendRuntime({
    async stop() {
      events.push("remote:stop");
    }
  });

  await assert.rejects(
    createDesktopAppServices(createOptions(events), {
      createBackendRuntime() {
        return remoteRuntime;
      }
    }),
    /requires an enterprise update service/u
  );
  assert.deepEqual(events, ["remote:stop"]);
});

test("desktop services reject a runtime that mismatches the declared bootstrap mode", async () => {
  const events: string[] = [];
  const remoteRuntime = createRemoteBackendRuntime({
    async getBackendConfig() {
      events.push("remote:config");
      throw new Error("must not fetch remote config");
    },
    async start() {
      events.push("remote:start");
    },
    async stop() {
      events.push("remote:stop");
    }
  });

  await assert.rejects(
    createDesktopAppServices(
      {
        ...createOptions(events),
        expectedRuntimeMode: "local"
      },
      {
        createBackendRuntime() {
          return remoteRuntime;
        }
      }
    ),
    /does not match declared bootstrap mode local/u
  );

  assert.deepEqual(events, ["remote:stop"]);
});

test("remote desktop composition fails closed without a bootstrap verifier", async () => {
  const remoteRuntime = createRemoteBackendRuntime();
  await assert.rejects(
    createDesktopAppServices(createOptions([]), {
      createBackendRuntime() {
        return remoteRuntime;
      },
      createUpdateService,
      async handleRequiredClientUpdate() {}
    }),
    /requires an enterprise bootstrap verifier/u
  );
});

test("remote desktop rejects an unavailable updater before runtime startup", async () => {
  const events: string[] = [];
  const remoteRuntime = createRemoteBackendRuntime({
    async start() {
      events.push("remote:start");
    },
    async stop() {
      events.push("remote:stop");
    }
  });
  const updateService = createUpdateService();
  updateService.configure = async () => {
    events.push("update:configure");
    return createUpdateState({ status: "unsupported" });
  };

  await assert.rejects(
    createDesktopAppServices(createOptions(events), {
      createBackendRuntime() {
        return remoteRuntime;
      },
      createUpdateService() {
        return updateService;
      },
      enterpriseBootstrapVerifier: {
        async verifyRemoteBackendConfig() {}
      },
      async handleRequiredClientUpdate() {}
    }),
    /updater is not ready \(unsupported\)/u
  );

  assert.deepEqual(events, ["update:configure", "remote:stop"]);
});

test("remote desktop composition fails closed without a required-update handler", async () => {
  const remoteRuntime = createRemoteBackendRuntime();
  await assert.rejects(
    createDesktopAppServices(createOptions([]), {
      createBackendRuntime() {
        return remoteRuntime;
      },
      createUpdateService,
      enterpriseBootstrapVerifier: {
        async verifyRemoteBackendConfig() {}
      }
    }),
    /requires an enterprise required-update handler/u
  );
});

test("remote backend startup failures do not write daemon failure analytics", async () => {
  const events: string[] = [];
  const dir = await mkdtemp(join(tmpdir(), "tutti-remote-services-"));
  const startupFailureQueuePath = join(dir, "startup-failures.jsonl");
  const startError = new Error("remote bootstrap failed");
  const remoteRuntime = createRemoteBackendRuntime({
    start() {
      events.push("remote:start");
      return Promise.reject(startError);
    },
    async stop() {
      events.push("remote:stop");
    }
  });

  await assert.rejects(
    createDesktopAppServices(
      {
        ...createOptions(events),
        startupFailureQueuePath
      },
      {
        createBackendRuntime() {
          events.push("backend-runtime:create");
          return remoteRuntime;
        },
        async createHostServices() {
          events.push("host-services:create");
          return createHostServices();
        },
        createUpdateService() {
          events.push("update-service:create");
          return createUpdateService();
        },
        enterpriseBootstrapVerifier: {
          async verifyRemoteBackendConfig() {}
        },
        async handleRequiredClientUpdate() {},
        ensureCliShim() {
          events.push("cli-shim:ensure");
          return {
            installed: false,
            shimPath: "/tmp/tutti/bin/tutti"
          };
        }
      }
    ),
    startError
  );

  assert.deepEqual(events, [
    "backend-runtime:create",
    "update-service:create",
    "remote:start",
    "error:failed to start remote desktop backend",
    "remote:stop"
  ]);
  await assert.rejects(readFile(startupFailureQueuePath, "utf8"), {
    code: "ENOENT"
  });
});

test("remote desktop fails closed and invokes forced update handling below the minimum version", async () => {
  const events: string[] = [];
  const remoteRuntime = createRemoteBackendRuntime({
    async getBackendConfig() {
      return {
        apiBaseUrl: "https://gateway.example.test/api/",
        assignmentId: "assignment-1",
        capabilities: [],
        minimumClientVersion: "2.0.0",
        mode: "remote",
        previewBaseUrl: "https://preview.example.test/",
        schemaVersion: 1,
        watermarkText: "intern@example.test · assignment-1",
        wsTicketUrl: "https://gateway.example.test/ws-tickets"
      };
    },
    async stop() {
      events.push("remote:stop");
    }
  });

  await assert.rejects(
    createDesktopAppServices(createOptions(events), {
      createBackendRuntime() {
        return remoteRuntime;
      },
      async createHostServices() {
        events.push("host-services:create");
        return createHostServices();
      },
      createUpdateService,
      enterpriseBootstrapVerifier: {
        async verifyRemoteBackendConfig() {}
      },
      async handleRequiredClientUpdate(input) {
        events.push(
          `forced-update:${input.currentVersion}->${input.minimumVersion}`
        );
      }
    }),
    /does not satisfy the remote minimum/u
  );
  assert.deepEqual(events, ["forced-update:1.2.3->2.0.0", "remote:stop"]);
});

test("remote bootstrap verification fails before runtime startup", async () => {
  const events: string[] = [];
  const remoteRuntime = createRemoteBackendRuntime({
    async start() {
      events.push("remote:start");
    },
    async stop() {
      events.push("remote:stop");
    }
  });
  await assert.rejects(
    createDesktopAppServices(createOptions(events), {
      createBackendRuntime() {
        return remoteRuntime;
      },
      createUpdateService,
      enterpriseBootstrapVerifier: {
        async verifyRemoteBackendConfig() {
          events.push("bootstrap:reject");
          throw new Error("invalid bootstrap signature");
        }
      },
      async handleRequiredClientUpdate() {}
    }),
    /invalid bootstrap signature/u
  );
  assert.deepEqual(events, ["bootstrap:reject", "remote:stop"]);
});

test("remote host composition failure invalidates runtime without hiding the original error", async () => {
  const events: string[] = [];
  const hostError = new Error("remote host composition failed");
  const remoteRuntime = createRemoteBackendRuntime({
    async stop() {
      events.push("remote:stop");
      throw new Error("stop cleanup failed");
    }
  });

  await assert.rejects(
    createDesktopAppServices(createOptions(events), {
      createBackendRuntime() {
        return remoteRuntime;
      },
      async createHostServices() {
        throw hostError;
      },
      createUpdateService,
      enterpriseBootstrapVerifier: {
        async verifyRemoteBackendConfig() {}
      },
      async handleRequiredClientUpdate() {}
    }),
    hostError
  );

  assert.deepEqual(events, [
    "remote:stop",
    "warn:failed to invalidate remote desktop after startup failure"
  ]);
});

function createRemoteBackendRuntime(
  overrides: Partial<DesktopBackendRuntime> = {}
): DesktopBackendRuntime {
  return {
    authorization: createDesktopRemoteAuthorizationLease(),
    consumeWebSocketTicketUrl() {
      return false;
    },
    mode: "remote",
    tuttidClient: {} as DesktopBackendRuntime["tuttidClient"],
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
    async getTerminalStreamUrl() {
      return "wss://gateway.example.test/terminal";
    },
    async start() {},
    async stop() {},
    ...overrides
  } as DesktopBackendRuntime;
}
