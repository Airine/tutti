import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { CreateDesktopHostServicesOptions } from "../desktopHostServices.ts";
import type { DesktopLogger } from "../logging.ts";
import { createEnterpriseRemoteFileDialogAccess } from "./remoteFileDialogAccess.ts";

test("enterprise Remote host services expose no local file chooser", async () => {
  const dialogs = createEnterpriseRemoteFileDialogAccess();
  assert.equal(await dialogs.selectAppArchive(), null);
  assert.equal(await dialogs.selectAppArchiveExportPath("ignored.zip"), null);
  assert.equal(await dialogs.selectAppIconImage(), null);
  assert.equal(await dialogs.selectDirectory(), null);
  assert.deepEqual(await dialogs.selectUploadFiles(), []);
});

test("enterprise Remote host composition excludes Local guest security and local file access", async () => {
  const loaded = await loadEnterpriseRemoteHostServicesWithoutElectron();
  const warnings: string[] = [];
  const services = await loaded.createEnterpriseRemoteHostServices(
    createHostServiceOptions(warnings)
  );

  assert.equal(loaded.localGuestModuleRequests(), 0);
  assert.deepEqual(Object.keys(services).sort(), [
    "fileDialogs",
    "preferences",
    "workspaceLaunch"
  ]);
  assert.equal(await services.fileDialogs.selectAppArchive(), null);
  assert.equal(
    await services.fileDialogs.selectAppArchiveExportPath("ignored.zip"),
    null
  );
  assert.equal(await services.fileDialogs.selectAppIconImage(), null);
  assert.equal(await services.fileDialogs.selectDirectory(), null);
  assert.deepEqual(await services.fileDialogs.selectUploadFiles(), []);
  assert.equal(typeof services.workspaceLaunch.openStartupWindow, "function");
  assert.equal(typeof services.workspaceLaunch.showAgentWindow, "function");
  assert.equal(typeof services.workspaceLaunch.showWorkspace, "function");
  assert.deepEqual(warnings, [
    "failed to resolve desktop preferences from tuttid"
  ]);
});

test("enterprise Remote host composition rejects Local runtime mode before setup", async () => {
  const loaded = await loadEnterpriseRemoteHostServicesWithoutElectron();

  await assert.rejects(
    loaded.createEnterpriseRemoteHostServices({
      ...createHostServiceOptions([]),
      runtimeMode: "local"
    }),
    /require Remote runtime mode/u
  );
});

function createHostServiceOptions(
  warnings: string[]
): CreateDesktopHostServicesOptions {
  const logger: DesktopLogger = {
    async close() {},
    debug() {},
    error() {},
    info() {},
    warn(message) {
      warnings.push(message);
    }
  };
  return {
    fallbackLocale: "en",
    logger,
    preloadPath: "/local-preload.cjs",
    remotePreloadPath: "/remote-preload.cjs",
    runtimeMode: "remote",
    tuttidClient: {
      async getDesktopPreferences() {
        throw new Error("synthetic unavailable preferences");
      },
      async getStartupWorkspace() {
        return null;
      },
      async putDesktopPreferences() {
        throw new Error("unexpected preference write");
      }
    }
  };
}

async function loadEnterpriseRemoteHostServicesWithoutElectron() {
  const electronStubUrl = "tutti-test:electron";
  let localGuestModuleRequestCount = 0;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url === electronStubUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: [
            "export class BrowserWindow { static getAllWindows() { return []; } }",
            "export const app = {};",
            "export const nativeTheme = { shouldUseDarkColors: false, themeSource: 'system' };",
            "export const net = {};",
            "export const protocol = {};",
            "export const screen = {};",
            "export const session = {};",
            "export const shell = {};"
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
      let resolved: ReturnType<typeof nextResolve>;
      try {
        resolved = nextResolve(specifier, context);
      } catch (error) {
        if (
          !specifier.startsWith(".") ||
          /\.[a-z0-9]+$/iu.test(specifier) ||
          !(error instanceof Error && "code" in error) ||
          error.code !== "ERR_MODULE_NOT_FOUND"
        ) {
          throw error;
        }
        resolved = nextResolve(`${specifier}.ts`, context);
      }
      if (resolved.url.endsWith("/workspaceWindowLocalGuests.ts")) {
        localGuestModuleRequestCount += 1;
        throw new Error(
          "Enterprise Remote host composition loaded Local guest security"
        );
      }
      return resolved;
    }
  });

  try {
    const module = await import(
      `./remoteHostServices.ts?test=${crypto.randomUUID()}`
    );
    return {
      createEnterpriseRemoteHostServices:
        module.createEnterpriseRemoteHostServices,
      localGuestModuleRequests: () => localGuestModuleRequestCount
    };
  } finally {
    hooks.deregister();
  }
}
