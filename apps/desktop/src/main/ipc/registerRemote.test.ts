import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import {
  desktopIpcChannels,
  type DesktopInvokeChannel
} from "../../shared/contracts/ipc.ts";
import type { IpcRegistrationDependencies } from "./registrationTypes.ts";

test("Remote IPC registration exposes the exact no-agent channel allowlist", async () => {
  const loaded = await loadRemoteIpcRegistration();
  loaded.handlers.clear();

  loaded.registerRemoteIpcHandlers(createRegistrationDependencies([]));

  assert.deepEqual(
    [...loaded.handlers.keys()].sort(),
    [
      desktopIpcChannels.host.window.approveClose,
      desktopIpcChannels.host.window.capturePreview,
      desktopIpcChannels.host.window.minimize,
      desktopIpcChannels.host.window.toggleMaximize,
      desktopIpcChannels.host.workspace.showWorkspace,
      desktopIpcChannels.runtime.getBackendConfig,
      desktopIpcChannels.runtime.getBusinessEventStreamUrl,
      desktopIpcChannels.runtime.ensureRemoteMergeRequest,
      desktopIpcChannels.runtime.getRemoteMergeRequestStatus,
      desktopIpcChannels.runtime.getTerminalStreamUrl,
      desktopIpcChannels.runtime.listWorkspaceAgentProbes,
      desktopIpcChannels.runtime.reportAgentEnvironmentIssue,
      desktopIpcChannels.runtime.logRendererDiagnostic,
      desktopIpcChannels.runtime.logTerminalDiagnostic,
      desktopIpcChannels.runtime.openRemotePreview,
      desktopIpcChannels.update.check,
      desktopIpcChannels.update.download,
      desktopIpcChannels.update.getState,
      desktopIpcChannels.update.install
    ].sort()
  );
  assert.equal(loaded.handlers.has(desktopIpcChannels.update.configure), false);
  assert.equal(
    loaded.handlers.has(
      desktopIpcChannels.host.workspace.openWorkspaceAppFolder
    ),
    false
  );
  assert.equal(
    loaded.handlers.has(desktopIpcChannels.host.files.selectUploadFiles),
    false
  );
  assert.equal(
    loaded.handlers.has(desktopIpcChannels.host.window.openAgentWindow),
    false
  );
});

test("Remote IPC registration exposes agent windows only when granted", async () => {
  const loaded = await loadRemoteIpcRegistration();
  loaded.handlers.clear();

  loaded.registerRemoteIpcHandlers(createRegistrationDependencies(["agent"]));

  assert.equal(
    loaded.handlers.has(desktopIpcChannels.host.window.openAgentWindow),
    true
  );
  assert.equal(loaded.handlers.size, 20);
});

test("Remote preview IPC keeps the resolved ticket URL in main", async () => {
  const loaded = await loadRemoteIpcRegistration();
  loaded.handlers.clear();
  const calls: unknown[] = [];
  const deps = createRegistrationDependencies(["preview"]);
  Object.assign(deps.backendRuntime, {
    async resolvePreviewUrl(input: unknown) {
      calls.push({ resolve: input });
      return "https://preview.example.test/assignment-1/port/3000/?ticket=1";
    }
  });
  Object.assign(deps.workspaceLaunch, {
    async showRemotePreview(input: unknown) {
      calls.push({ open: input });
    }
  });
  loaded.registerRemoteIpcHandlers(deps);

  const handler = loaded.handlers.get(
    desktopIpcChannels.runtime.openRemotePreview
  );
  assert.ok(handler);
  const result = await handler(
    { sender: {} },
    { assignmentId: "assignment-1", path: "docs/", port: 3000 }
  );
  assert.deepEqual(result, { data: undefined, ok: true });
  assert.deepEqual(calls, [
    {
      resolve: { assignmentId: "assignment-1", path: "docs/", port: 3000 }
    },
    {
      open: {
        previewUrl:
          "https://preview.example.test/assignment-1/port/3000/?ticket=1",
        workspaceID: "assignment-1"
      }
    }
  ]);
});

test("Remote IPC registration rejects mixed Local and Remote backend state", async () => {
  const loaded = await loadRemoteIpcRegistration();
  loaded.handlers.clear();

  assert.throws(
    () =>
      loaded.registerRemoteIpcHandlers({
        ...createRegistrationDependencies([]),
        backendConfig: { mode: "local" },
        backendRuntime: { mode: "remote" }
      } as unknown as IpcRegistrationDependencies),
    /requires Remote backend state/u
  );
  assert.equal(loaded.handlers.size, 0);
});

function createRegistrationDependencies(
  capabilities: readonly ("agent" | "preview")[]
): IpcRegistrationDependencies {
  return {
    backendConfig: {
      capabilities,
      mode: "remote"
    },
    backendRuntime: {
      mode: "remote"
    },
    logger: {},
    updateService: {},
    workspaceLaunch: {
      async showAgentWindow() {},
      async showRemotePreview() {},
      async showWorkspace() {}
    }
  } as unknown as IpcRegistrationDependencies;
}

let loadedRemoteIpcRegistration:
  | Promise<{
      handlers: Map<DesktopInvokeChannel, (...args: unknown[]) => unknown>;
      registerRemoteIpcHandlers: (deps: IpcRegistrationDependencies) => void;
    }>
  | undefined;

function loadRemoteIpcRegistration() {
  loadedRemoteIpcRegistration ??= loadRemoteIpcRegistrationOnce();
  return loadedRemoteIpcRegistration;
}

async function loadRemoteIpcRegistrationOnce() {
  const electronStubUrl = "tutti-test:remote-ipc-electron";
  const handlers = new Map<
    DesktopInvokeChannel,
    (...args: unknown[]) => unknown
  >();
  const electronStubKey = Symbol.for("tutti.test.remote-ipc.electron");
  Object.assign(globalThis, {
    [electronStubKey]: {
      handle(
        channel: DesktopInvokeChannel,
        handler: (...args: unknown[]) => unknown
      ) {
        assert.equal(
          handlers.has(channel),
          false,
          `duplicate IPC handler: ${channel}`
        );
        handlers.set(channel, handler);
      }
    }
  });
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url === electronStubUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: [
            "export class BrowserWindow { static fromWebContents() { return null; } }",
            `export const ipcMain = globalThis[Symbol.for(${JSON.stringify(electronStubKey.description)})];`
          ].join("\n")
        };
      }
      return nextLoad(url, context);
    },
    resolve(specifier, context, nextResolve) {
      if (specifier === "electron") {
        return {
          shortCircuit: true,
          url: electronStubUrl
        };
      }
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (
          !specifier.startsWith(".") ||
          /\.[a-z0-9]+$/iu.test(specifier) ||
          !(error instanceof Error && "code" in error) ||
          error.code !== "ERR_MODULE_NOT_FOUND"
        ) {
          throw error;
        }
        return nextResolve(`${specifier}.ts`, context);
      }
    }
  });

  try {
    const module = await import(
      `./registerRemote.ts?test=${crypto.randomUUID()}`
    );
    return {
      handlers,
      registerRemoteIpcHandlers: module.registerRemoteIpcHandlers
    };
  } finally {
    hooks.deregister();
  }
}
