import { createRequire } from "node:module";
import { desktopIpcChannels } from "../shared/contracts/ipc.ts";
import type { WorkspaceLaunch } from "./host/workspaceLaunch";
import type { DesktopLogger } from "./logging";
import type { DesktopBackendRuntime } from "./desktopBackendRuntime.ts";
import type { AppUpdateService } from "./update/appUpdateService";

const require = createRequire(import.meta.url);

interface DesktopElectronApp {
  on(event: string, listener: (...args: never[]) => void): void;
  quit(): void;
}

interface DesktopElectronBrowserWindow {
  getAllWindows(): Array<{
    destroy(): void;
    focus(): void;
    isDestroyed(): boolean;
    isMinimized(): boolean;
    restore(): void;
    show(): void;
    webContents: {
      isDestroyed(): boolean;
      send(channel: string): void;
    };
  }>;
}

interface DesktopElectronModule {
  app: DesktopElectronApp;
  BrowserWindow: DesktopElectronBrowserWindow;
}

export interface DesktopAppLifecycleDependencies {
  backendRuntime: Pick<DesktopBackendRuntime, "mode" | "stop"> & {
    refreshRendererSession?: () => Promise<void>;
  };
  disposables?: readonly DesktopAppLifecycleDisposable[];
  logger: DesktopLogger;
  updateService: AppUpdateService;
  waitForRemoteAuthorizationCleanup?: () => Promise<void>;
  workspaceLaunch: WorkspaceLaunch;
}

export interface DesktopAppLifecycleDisposable {
  dispose(): void;
}

export interface DesktopAppLifecycleHandlers {
  activate(this: void): void;
  beforeQuit(this: void, event: { preventDefault(): void }): void;
  willQuit(this: void): void;
  windowAllClosed(this: void): void;
}

export interface DesktopAppLifecycleRuntime {
  destroyAllWindows(): void;
  restorePrimaryWindow(): boolean;
  quit(): void;
  showQuitShortcutToast(): void;
}

const quitShortcutConfirmationWindowMs = 5_000;
let quitShortcutArmedUntilMs = 0;

export interface DesktopAppQuitRequestRuntime {
  now(): number;
  quit(): void;
  showQuitShortcutToast(): void;
}

export function requestDesktopAppQuitFromCommandShortcut(
  runtime: DesktopAppQuitRequestRuntime
): void {
  const now = runtime.now();
  if (now <= quitShortcutArmedUntilMs) {
    quitShortcutArmedUntilMs = 0;
    runtime.quit();
    return;
  }

  quitShortcutArmedUntilMs = now + quitShortcutConfirmationWindowMs;
  runtime.showQuitShortcutToast();
}

export function resetDesktopAppQuitShortcutForTest(): void {
  quitShortcutArmedUntilMs = 0;
}

export function registerDesktopAppLifecycle(
  deps: DesktopAppLifecycleDependencies
): void {
  const electron = loadDesktopElectronModule();
  const { app } = electron;
  const handlers = createDesktopAppLifecycleHandlers(
    deps,
    createElectronDesktopAppLifecycleRuntime(electron)
  );
  app.on("activate", handlers.activate);
  app.on("window-all-closed", handlers.windowAllClosed);
  app.on("before-quit", handlers.beforeQuit);
  app.on("will-quit", handlers.willQuit);
}

export function createDesktopAppLifecycleHandlers(
  deps: DesktopAppLifecycleDependencies,
  runtime: DesktopAppLifecycleRuntime = createElectronDesktopAppLifecycleRuntime()
): DesktopAppLifecycleHandlers {
  let isStoppingBackend = false;
  let quitReady = false;
  let disposablesReleased = false;
  let activationPromise: Promise<void> | null = null;

  const releaseDisposables = (): void => {
    if (disposablesReleased) {
      return;
    }
    disposablesReleased = true;
    for (const disposable of deps.disposables ?? []) {
      try {
        disposable.dispose();
      } catch (error) {
        deps.logger.error("desktop lifecycle disposable cleanup failed", {
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
  };

  return {
    activate() {
      if (activationPromise) {
        return;
      }
      activationPromise = (async () => {
        if (deps.backendRuntime.mode === "remote") {
          await deps.backendRuntime.refreshRendererSession?.();
        }
        if (runtime.restorePrimaryWindow()) {
          return;
        }
        await deps.workspaceLaunch.openStartupWindow();
      })()
        .catch((error: unknown) => {
          deps.logger.warn("failed to reopen desktop startup window", {
            error: error instanceof Error ? error.message : String(error)
          });
        })
        .finally(() => {
          activationPromise = null;
        });
    },

    beforeQuit(event) {
      if (quitReady) {
        return;
      }
      event.preventDefault();
      if (isStoppingBackend) {
        return;
      }

      const isUpdateInstall = deps.updateService.isQuitAndInstallPending();
      isStoppingBackend = true;
      deps.logger.info(
        isUpdateInstall
          ? "desktop app before quit for update install"
          : "desktop app before quit"
      );
      void (async () => {
        let stopPromise: Promise<void> | undefined;
        try {
          stopPromise = deps.backendRuntime.stop();
        } catch (error: unknown) {
          deps.logger.error(
            deps.backendRuntime.mode === "local"
              ? "failed to stop managed tuttid during quit"
              : "failed to stop remote desktop backend during quit",
            {
              error: error instanceof Error ? error.message : String(error)
            }
          );
        }

        if (deps.backendRuntime.mode === "remote") {
          releaseDisposables();
          runtime.destroyAllWindows();
        }
        if (stopPromise) {
          try {
            await stopPromise;
          } catch (error: unknown) {
            deps.logger.error(
              deps.backendRuntime.mode === "local"
                ? "failed to stop managed tuttid during quit"
                : "failed to stop remote desktop backend during quit",
              {
                error: error instanceof Error ? error.message : String(error)
              }
            );
          }
        }
        if (
          deps.backendRuntime.mode === "remote" &&
          deps.waitForRemoteAuthorizationCleanup
        ) {
          try {
            await deps.waitForRemoteAuthorizationCleanup();
          } catch (error: unknown) {
            deps.logger.error(
              "failed to finish remote authorization cleanup during quit",
              {
                error: error instanceof Error ? error.message : String(error)
              }
            );
          }
        }
        if (deps.backendRuntime.mode === "local") {
          runtime.destroyAllWindows();
        }
        quitReady = true;
        runtime.quit();
      })();
    },

    willQuit() {
      releaseDisposables();
      try {
        deps.updateService.dispose();
      } catch (error) {
        deps.logger.error("desktop update service cleanup failed", {
          error: error instanceof Error ? error.message : String(error)
        });
      }
      void deps.logger.close();
    },

    windowAllClosed() {
      deps.logger.info("all desktop windows closed");
      if (process.platform !== "darwin") {
        runtime.quit();
      }
    }
  };
}

function createElectronDesktopAppLifecycleRuntime(
  electron = loadDesktopElectronModule()
): DesktopAppLifecycleRuntime {
  const { app, BrowserWindow } = electron;
  return {
    destroyAllWindows: () => {
      for (const window of BrowserWindow.getAllWindows()) {
        window.destroy();
      }
    },
    restorePrimaryWindow: () => {
      const target = BrowserWindow.getAllWindows().find(
        (window) => !window.isDestroyed() && !window.webContents.isDestroyed()
      );
      if (!target) {
        return false;
      }
      if (target.isMinimized()) {
        target.restore();
      }
      target.show();
      target.focus();
      return true;
    },
    quit: () => app.quit(),
    showQuitShortcutToast: () => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.webContents?.isDestroyed() === false) {
          window.webContents.send(
            desktopIpcChannels.host.window.quitShortcutToast
          );
        }
      }
    }
  };
}

function loadDesktopElectronModule(): DesktopElectronModule {
  return require("electron") as DesktopElectronModule;
}
