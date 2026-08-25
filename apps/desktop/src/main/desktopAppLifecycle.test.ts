import assert from "node:assert/strict";
import test from "node:test";
import {
  createDesktopAppLifecycleHandlers,
  requestDesktopAppQuitFromCommandShortcut,
  resetDesktopAppQuitShortcutForTest,
  type DesktopAppLifecycleRuntime
} from "./desktopAppLifecycle.ts";
import type { DesktopBackendRuntime } from "./desktopBackendRuntime.ts";
import type { WorkspaceLaunch } from "./host/workspaceLaunch";
import type { DesktopLogger } from "./logging";
import type { AppUpdateService } from "./update/appUpdateService";

function createLogger(events: string[]): DesktopLogger {
  return {
    debug() {},
    info(message) {
      events.push(`info:${message}`);
    },
    warn(message) {
      events.push(`warn:${message}`);
    },
    error(message) {
      events.push(`error:${message}`);
    },
    async close() {
      events.push("logger:close");
    }
  };
}

function createWorkspaceLaunch(): WorkspaceLaunch {
  return {
    async openStartupWindow() {},
    async showAgentWindow() {},
    async showRemotePreview() {},
    async showWorkspace() {}
  };
}

function createUpdateService(
  events: string[],
  options: { quitAndInstallPending?: boolean } = {}
): AppUpdateService {
  return {
    async checkForUpdates() {
      throw new Error("not used");
    },
    async configure() {
      throw new Error("not used");
    },
    dispose() {
      events.push("update:dispose");
    },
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
      return options.quitAndInstallPending ?? false;
    },
    onStateChanged() {
      return () => undefined;
    }
  };
}

function createRuntime(events: string[]): DesktopAppLifecycleRuntime {
  return {
    destroyAllWindows() {
      events.push("windows:destroy-all");
    },
    quit() {
      events.push("app:quit");
    },
    restorePrimaryWindow() {
      return false;
    },
    showQuitShortcutToast() {
      events.push("windows:show-quit-shortcut-toast");
    }
  };
}

function createBackendRuntime(
  stop: () => Promise<void>,
  mode: "local" | "remote" = "local"
): Pick<DesktopBackendRuntime, "mode" | "stop"> {
  return {
    mode,
    stop
  };
}

test("before quit waits for managed tuttid stop before quitting the app", async () => {
  const events: string[] = [];
  const stopSignal: { resolve: null | (() => void) } = { resolve: null };
  const stopPromise = new Promise<void>((resolve) => {
    stopSignal.resolve = resolve;
  });
  const handlers = createDesktopAppLifecycleHandlers(
    {
      backendRuntime: createBackendRuntime(async () => {
        events.push("tuttid:stop:start");
        await stopPromise;
        events.push("tuttid:stop:done");
      }),
      logger: createLogger(events),
      updateService: createUpdateService(events),
      workspaceLaunch: createWorkspaceLaunch()
    },
    createRuntime(events)
  );

  let prevented = false;
  handlers.beforeQuit({
    preventDefault() {
      prevented = true;
      events.push("quit:prevented");
    }
  });

  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(prevented, true);
  assert.equal(
    events.join("|"),
    [
      "quit:prevented",
      "info:desktop app before quit",
      "tuttid:stop:start"
    ].join("|")
  );

  const releaseStop = stopSignal.resolve;
  if (!releaseStop) {
    throw new Error("expected stop resolver to be initialized");
  }
  releaseStop();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    events.slice(0, 3).join("|"),
    [
      "quit:prevented",
      "info:desktop app before quit",
      "tuttid:stop:start"
    ].join("|")
  );
  assert.equal(events.includes("tuttid:stop:done"), true);
  assert.equal(events.includes("windows:destroy-all"), true);
  assert.equal(events.at(-1), "app:quit");
});

test("before quit waits for managed tuttid stop when update install is pending", async () => {
  const events: string[] = [];
  const handlers = createDesktopAppLifecycleHandlers(
    {
      backendRuntime: createBackendRuntime(async () => {
        events.push("tuttid:stop");
      }),
      logger: createLogger(events),
      updateService: createUpdateService(events, {
        quitAndInstallPending: true
      }),
      workspaceLaunch: createWorkspaceLaunch()
    },
    createRuntime(events)
  );

  let prevented = false;
  handlers.beforeQuit({
    preventDefault() {
      prevented = true;
      events.push("quit:prevented");
    }
  });

  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(prevented, true);
  assert.equal(
    events.join("|"),
    [
      "quit:prevented",
      "info:desktop app before quit for update install",
      "tuttid:stop",
      "windows:destroy-all",
      "app:quit"
    ].join("|")
  );
});

test("before quit keeps repeated quit requests gated without a second stop", async () => {
  const events: string[] = [];
  const handlers = createDesktopAppLifecycleHandlers(
    {
      backendRuntime: createBackendRuntime(async () => {
        events.push("tuttid:stop");
      }),
      logger: createLogger(events),
      updateService: createUpdateService(events),
      workspaceLaunch: createWorkspaceLaunch()
    },
    createRuntime(events)
  );

  handlers.beforeQuit({
    preventDefault() {
      events.push("quit:prevented");
    }
  });
  handlers.beforeQuit({
    preventDefault() {
      events.push("quit:prevented:again");
    }
  });

  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    events.join("|"),
    [
      "quit:prevented",
      "info:desktop app before quit",
      "tuttid:stop",
      "quit:prevented:again",
      "windows:destroy-all",
      "app:quit"
    ].join("|")
  );
});

test("remote quit releases resources and destroys windows before stop settles", async () => {
  const events: string[] = [];
  let releaseStop!: () => void;
  const stopWait = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  const handlers = createDesktopAppLifecycleHandlers(
    {
      backendRuntime: createBackendRuntime(async () => {
        events.push("remote:stop:start");
        await stopWait;
        events.push("remote:stop:done");
      }, "remote"),
      disposables: [
        {
          dispose() {
            events.push("disposable:first");
            throw new Error("first failed");
          }
        },
        {
          dispose() {
            events.push("disposable:second");
          }
        }
      ],
      logger: createLogger(events),
      updateService: createUpdateService(events),
      workspaceLaunch: createWorkspaceLaunch()
    },
    createRuntime(events)
  );

  handlers.beforeQuit({
    preventDefault() {
      events.push("quit:prevented");
    }
  });

  assert.deepEqual(events, [
    "quit:prevented",
    "info:desktop app before quit",
    "remote:stop:start",
    "disposable:first",
    "error:desktop lifecycle disposable cleanup failed",
    "disposable:second",
    "windows:destroy-all"
  ]);

  releaseStop();
  await stopWait;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.includes("remote:stop:done"), true);
  assert.equal(events.at(-1), "app:quit");

  handlers.willQuit();
  assert.equal(
    events.filter((event) => event === "disposable:second").length,
    1
  );
  assert.equal(events.includes("update:dispose"), true);
});

test("remote quit waits for in-flight authorization credential cleanup", async () => {
  const events: string[] = [];
  let releaseAuthorizationCleanup!: () => void;
  const authorizationCleanup = new Promise<void>((resolve) => {
    releaseAuthorizationCleanup = resolve;
  });
  const handlers = createDesktopAppLifecycleHandlers(
    {
      backendRuntime: createBackendRuntime(async () => {
        events.push("remote:stop");
      }, "remote"),
      logger: createLogger(events),
      updateService: createUpdateService(events),
      waitForRemoteAuthorizationCleanup: async () => {
        events.push("authorization-cleanup:wait");
        await authorizationCleanup;
        events.push("authorization-cleanup:done");
      },
      workspaceLaunch: createWorkspaceLaunch()
    },
    createRuntime(events)
  );

  handlers.beforeQuit({
    preventDefault() {
      events.push("quit:prevented");
    }
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(events.includes("windows:destroy-all"), true);
  assert.equal(events.includes("authorization-cleanup:wait"), true);
  assert.equal(events.includes("app:quit"), false);

  handlers.beforeQuit({
    preventDefault() {
      events.push("quit:prevented:while-cleaning");
    }
  });
  assert.equal(events.includes("quit:prevented:while-cleaning"), true);
  assert.equal(events.includes("app:quit"), false);

  releaseAuthorizationCleanup();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events.includes("authorization-cleanup:done"), true);
  assert.equal(events.at(-1), "app:quit");
});

test("activate contains a denied remote workspace reopen", async () => {
  const events: string[] = [];
  const handlers = createDesktopAppLifecycleHandlers(
    {
      backendRuntime: createBackendRuntime(async () => {}, "remote"),
      logger: createLogger(events),
      updateService: createUpdateService(events),
      workspaceLaunch: {
        ...createWorkspaceLaunch(),
        async openStartupWindow() {
          throw new Error("remote authorization inactive");
        }
      }
    },
    createRuntime(events)
  );

  handlers.activate();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(events, ["warn:failed to reopen desktop startup window"]);
});

test("activate restores an existing desktop window instead of leaving a Dock-only app", async () => {
  const events: string[] = [];
  const handlers = createDesktopAppLifecycleHandlers(
    {
      backendRuntime: createBackendRuntime(async () => {}),
      logger: createLogger(events),
      updateService: createUpdateService(events),
      workspaceLaunch: {
        ...createWorkspaceLaunch(),
        async openStartupWindow() {
          events.push("window:open-startup");
        }
      }
    },
    {
      ...createRuntime(events),
      restorePrimaryWindow() {
        events.push("window:restore-primary");
        return true;
      }
    }
  );

  handlers.activate();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(events, ["window:restore-primary"]);
});

test("remote activate renews the renderer session before restoring a window", async () => {
  const events: string[] = [];
  const handlers = createDesktopAppLifecycleHandlers(
    {
      backendRuntime: {
        ...createBackendRuntime(async () => {}, "remote"),
        async refreshRendererSession() {
          events.push("session:renew");
        }
      },
      logger: createLogger(events),
      updateService: createUpdateService(events),
      workspaceLaunch: createWorkspaceLaunch()
    },
    {
      ...createRuntime(events),
      restorePrimaryWindow() {
        events.push("window:restore-primary");
        return true;
      }
    }
  );

  handlers.activate();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(events, ["session:renew", "window:restore-primary"]);
});

test("command quit shortcut shows a toast before quitting on the next press", () => {
  const events: string[] = [];
  resetDesktopAppQuitShortcutForTest();

  requestDesktopAppQuitFromCommandShortcut({
    now: () => 1_000,
    quit: () => events.push("app:quit"),
    showQuitShortcutToast: () => events.push("toast")
  });
  requestDesktopAppQuitFromCommandShortcut({
    now: () => 2_000,
    quit: () => events.push("app:quit"),
    showQuitShortcutToast: () => events.push("toast")
  });

  assert.deepEqual(events, ["toast", "app:quit"]);
  resetDesktopAppQuitShortcutForTest();
});

test("command quit shortcut confirmation expires", () => {
  const events: string[] = [];
  resetDesktopAppQuitShortcutForTest();

  requestDesktopAppQuitFromCommandShortcut({
    now: () => 1_000,
    quit: () => events.push("app:quit"),
    showQuitShortcutToast: () => events.push("toast")
  });
  requestDesktopAppQuitFromCommandShortcut({
    now: () => 7_000,
    quit: () => events.push("app:quit"),
    showQuitShortcutToast: () => events.push("toast")
  });

  assert.deepEqual(events, ["toast", "toast"]);
  resetDesktopAppQuitShortcutForTest();
});
