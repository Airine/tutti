import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";
import {
  initializeDesktopEnvironment,
  resolveDesktopDevelopmentAppName,
  resolveDesktopLoginCallbackUrl,
  resolveDesktopLoginProtocolClientRegistration,
  resolveDesktopUserDataPath
} from "./defaults";
import {
  registerDesktopAppLifecycle,
  type DesktopAppLifecycleDisposable
} from "./desktopAppLifecycle";
import {
  createDesktopAppServices,
  type DesktopAppServices,
  type DesktopAppServiceFactories
} from "./desktopAppServices";
import type { DesktopBackendRuntime } from "./desktopBackendRuntime.ts";
import { resolveDesktopBootstrapRuntimeMode } from "./desktopBootstrapRuntimePolicy.ts";
import type { DesktopRuntimeMode } from "../shared/contracts/runtime.ts";
import {
  allowDesktopElectronDiagnosticSwitches,
  resolveDesktopDevelopmentRendererUrl
} from "./desktopHostPolicy.ts";
import { assertDesktopElectronCommandLineIsSafe } from "./desktopElectronCommandLinePolicy.ts";
import {
  configureApplicationMenu,
  type ApplicationMenuOptions
} from "./applicationMenu.ts";
import { connectAgentPowerSaveBlocker } from "./agentPowerSaveBlocker.ts";
import {
  connectDesktopHostPreferencesEventStream,
  createDesktopHostPreferencesEventStreamClient
} from "./desktopHostPreferencesEventStream";
import {
  applyDesktopThemeSource,
  syncDesktopWindowBackgroundColors
} from "./desktopTheme";
import { registerRemoteIpcHandlers } from "./ipc/registerRemote.ts";
import type { IpcRegistrationDependencies } from "./ipc/registrationTypes.ts";
import type { WorkspaceFileIconCacheStore } from "./host/workspaceFileIconCacheStore.ts";
import {
  flushDesktopLogger,
  setupDesktopLogger,
  type DesktopLogger
} from "./logging";
import { ensureMacosApplicationInstalled } from "./macosApplicationInstallGuard.ts";
import { ensureSingleInstance } from "./singleInstance";
import {
  completeDesktopLoginCallbackUrl,
  findDesktopLoginCallbackUrl
} from "./desktopLoginCallback";
import { getSystemDesktopLocale } from "./desktopLocale";
import {
  clearRemoteWorkspaceSessionData,
  destroyRemoteWorkspaceWindows
} from "./windows/workspaceWindow.ts";
import { createTranslator } from "../shared/i18n/index.ts";
import {
  registerTuttiAssetProtocol,
  registerTuttiAssetProtocolScheme
} from "./host/tuttiAssetProtocol.ts";
import type { EnterpriseDesktopAuthentication } from "./enterprise/bootstrap.ts";
import { registerEnterpriseDesktopProtocolClient } from "./enterprise/protocolRegistration.ts";
import { createRemoteAuthorizationCleanupController } from "./enterprise/remoteAuthorizationCleanup.ts";
import { createEnterpriseSignOutCommand } from "./enterprise/signOut.ts";

declare const __TUTTI_ENTERPRISE_REMOTE_BUILD__: boolean | undefined;

function envFlagEnabled(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/iu.test(value?.trim() ?? "");
}

function applyElectronDiagnosticSwitches(enabled: boolean): void {
  if (!enabled) {
    return;
  }
  const remoteDebuggingPort =
    process.env.TUTTI_ELECTRON_REMOTE_DEBUGGING_PORT?.trim();
  if (remoteDebuggingPort) {
    app.commandLine.appendSwitch("remote-debugging-port", remoteDebuggingPort);
  }

  const jsFlags = process.env.TUTTI_ELECTRON_JS_FLAGS?.trim();
  if (jsFlags) {
    app.commandLine.appendSwitch("js-flags", jsFlags);
  }
}

function focusPrimaryDesktopWindow(): void {
  const target = BrowserWindow.getAllWindows().find(
    (window) => !window.isDestroyed()
  );
  if (!target) {
    return;
  }
  if (target.isMinimized()) {
    target.restore();
  }
  target.show();
  target.focus();
}

export interface BootstrapDesktopAppOptions {
  createBackendRuntime?: () =>
    | DesktopBackendRuntime
    | Promise<DesktopBackendRuntime>;
  serviceFactories?: Omit<
    Partial<DesktopAppServiceFactories>,
    "createBackendRuntime"
  >;
  enterpriseAuthentication?: EnterpriseDesktopAuthentication;
  remoteContentProtection?: boolean;
  runtimeMode?: DesktopRuntimeMode;
}

export async function bootstrapDesktopApp(
  options: BootstrapDesktopAppOptions = {}
): Promise<void> {
  const runtimeMode = resolveDesktopBootstrapRuntimeMode({
    declaredRuntimeMode: options.runtimeMode,
    hasCreateBackendRuntime: options.createBackendRuntime !== undefined,
    hasEnterpriseAuthentication: options.enterpriseAuthentication !== undefined
  });
  assertDesktopElectronCommandLineIsSafe({
    argv: process.argv,
    environment: process.env,
    hasCommandLineSwitch: (name) => app.commandLine.hasSwitch(name),
    hasInjectedBackendRuntime: options.createBackendRuntime !== undefined,
    isPackaged: app.isPackaged,
    runtimeMode
  });
  // Packaged builds and injected enterprise runtimes must never honor local
  // CDP/V8 diagnostic environment overrides. These switches are accepted only
  // by the unpackaged default Local composition, before Chromium starts.
  applyElectronDiagnosticSwitches(
    allowDesktopElectronDiagnosticSwitches({
      hasInjectedBackendRuntime: options.createBackendRuntime !== undefined,
      isPackaged: app.isPackaged
    })
  );
  initializeDesktopEnvironment({
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged
  });
  registerTuttiAssetProtocolScheme();
  const loginCallbackUrl = resolveDesktopLoginCallbackUrl();
  const protocolClientRegistration =
    resolveDesktopLoginProtocolClientRegistration({
      isPackaged: app.isPackaged
    });
  if (app.isPackaged) {
    if (options.enterpriseAuthentication) {
      registerEnterpriseDesktopProtocolClient({
        callbackProtocolScheme:
          options.enterpriseAuthentication.callbackProtocolScheme,
        isProtocolClientRegistered: (scheme) =>
          app.isDefaultProtocolClient(scheme),
        isPackaged: true,
        registerProtocolClient: (scheme) =>
          app.setAsDefaultProtocolClient(scheme)
      });
    } else if (protocolClientRegistration.scheme) {
      app.setAsDefaultProtocolClient(protocolClientRegistration.scheme);
    }
  }
  const handleLoginCallbackUrl = (url: string): boolean => {
    if (options.enterpriseAuthentication) {
      return options.enterpriseAuthentication.handleCallbackUrl(url);
    }
    if (!url.startsWith(loginCallbackUrl)) {
      return false;
    }
    void completeDesktopLoginCallbackUrl(url).catch(() => undefined);
    return true;
  };
  app.on("open-url", (event, url) => {
    if (handleLoginCallbackUrl(url)) {
      event.preventDefault();
      focusPrimaryDesktopWindow();
    }
  });
  const appName = app.getName();
  const userDataPath = resolveDesktopUserDataPath({
    appDataDir: app.getPath("appData"),
    appName
  });
  if (userDataPath) {
    app.setPath("userData", userDataPath);
  }
  const developmentAppName = resolveDesktopDevelopmentAppName(appName);
  if (developmentAppName) {
    app.setName(developmentAppName);
  }
  const logger = await setupDesktopLogger({
    runtimeMode
  });

  // A single live desktop instance per environment. The managed tuttid daemon is
  // a global singleton (one pid/listener file per env root); a second instance
  // would otherwise reap the first instance's live daemon as a "stale" orphan,
  // breaking the first instance until it is restarted manually.
  const isPrimaryInstance = ensureSingleInstance({
    requestSingleInstanceLock: () => app.requestSingleInstanceLock(),
    quit: () => app.quit(),
    onSecondInstance: (handler) => {
      app.on("second-instance", (_event, commandLine) => handler(commandLine));
    },
    handleSecondInstanceArgv: (argv) => {
      const callbackUrl = options.enterpriseAuthentication
        ? argv.find((value) => handleLoginCallbackUrl(value))
        : findDesktopLoginCallbackUrl(argv, loginCallbackUrl);
      if (callbackUrl) {
        if (!options.enterpriseAuthentication) {
          handleLoginCallbackUrl(callbackUrl);
        }
      }
    },
    focusPrimaryWindow: focusPrimaryDesktopWindow
  });
  if (!isPrimaryInstance) {
    logger.info(
      "secondary tutti instance detected; focusing existing window and quitting"
    );
    return;
  }

  const currentDir = dirname(fileURLToPath(import.meta.url));
  const preloadPath = join(currentDir, "../preload/index.cjs");
  const remotePreloadPath = join(currentDir, "../preload/remote.cjs");
  const remotePreviewPreloadPath = join(
    currentDir,
    "../preload/remote-preview.cjs"
  );
  const browserNodeGuestPreloadPath = join(
    currentDir,
    "../preload/browser-node-guest.cjs"
  );
  const workspaceAppPreloadPath = join(
    currentDir,
    "../preload/workspace-app.cjs"
  );
  const rendererUrl = resolveDesktopDevelopmentRendererUrl({
    environmentValue: process.env.ELECTRON_RENDERER_URL,
    isPackaged: app.isPackaged,
    runtimeMode
  });

  await app.whenReady();
  const systemLocale = getSystemDesktopLocale();
  const canContinueStartup = await ensureMacosApplicationInstalled({
    appPath: process.execPath,
    isPackaged: app.isPackaged,
    locale: systemLocale,
    logger
  });
  if (!canContinueStartup) {
    return;
  }

  await options.enterpriseAuthentication?.prepare();

  registerTuttiAssetProtocol();
  const desktopAppServices = await createDesktopAppServices(
    {
      appVersion: app.getVersion(),
      enableDevelopmentReloadShortcut: Boolean(rendererUrl) && !app.isPackaged,
      expectedRuntimeMode: runtimeMode,
      fallbackLocale: systemLocale,
      browserNodeGuestPreloadPath,
      isPackaged: app.isPackaged,
      logger,
      preloadPath,
      remotePreloadPath,
      remotePreviewPreloadPath,
      remoteContentProtection: options.remoteContentProtection,
      rendererUrl,
      workspaceAppPreloadPath
    },
    options.createBackendRuntime || options.serviceFactories
      ? {
          ...options.serviceFactories,
          ...(options.createBackendRuntime
            ? { createBackendRuntime: options.createBackendRuntime }
            : {})
        }
      : undefined
  ).catch(async (error: unknown) => {
    await waitForEnterpriseAuthorizationCleanup(
      options.enterpriseAuthentication,
      logger
    );
    throw error;
  });
  const startupDisposables: DesktopAppLifecycleDisposable[] = [];
  try {
    const localRuntime = desktopAppServices.backendRuntime.mode === "local";
    const remoteAssignmentId =
      desktopAppServices.backendConfig.mode === "remote"
        ? desktopAppServices.backendConfig.assignmentId
        : undefined;
    const remoteAuthorizationCleanup =
      desktopAppServices.backendRuntime.mode === "remote" && remoteAssignmentId
        ? createRemoteAuthorizationCleanupController({
            authorization: desktopAppServices.backendRuntime.authorization,
            clearSessionData: () =>
              clearRemoteWorkspaceSessionData(remoteAssignmentId),
            destroyWindows: () =>
              destroyRemoteWorkspaceWindows(remoteAssignmentId),
            logger
          })
        : undefined;
    if (remoteAuthorizationCleanup) {
      startupDisposables.push(remoteAuthorizationCleanup);
    }
    const enterpriseUpdateReadinessGuard =
      desktopAppServices.enterpriseUpdateReadinessGuard;
    if (enterpriseUpdateReadinessGuard) {
      if (remoteAuthorizationCleanup) {
        remoteAuthorizationCleanup.register(enterpriseUpdateReadinessGuard);
      } else {
        startupDisposables.push(enterpriseUpdateReadinessGuard);
      }
    }
    const workspaceFileIconCache = await prepareWorkspaceFileIconCache(
      localRuntime,
      join(app.getPath("userData"), "workspace-file-icons")
    );
    const theme = applyDesktopThemeSource(
      desktopAppServices.preferences.getThemeSource()
    );
    syncDesktopWindowBackgroundColors();

    void import("electron").then(({ nativeTheme }) => {
      nativeTheme.on("updated", () => {
        if (desktopAppServices.preferences.getThemeSource() !== "system") {
          return;
        }

        syncDesktopWindowBackgroundColors();
      });
    });

    logger.info("desktop app ready", {
      locale: desktopAppServices.preferences.getLocale(),
      rendererUrl: rendererUrl ?? null,
      themeAppearance: theme.appearance,
      themeSource: theme.source
    });
    await flushDesktopLogger();
    const signOut = options.enterpriseAuthentication
      ? createEnterpriseSignOutCommand({
          authentication: options.enterpriseAuthentication,
          logger,
          quit: () => app.quit()
        })
      : undefined;
    const localApplicationMenuOptions = createLocalApplicationMenuOptions({
      isPackaged: app.isPackaged,
      localRuntime,
      logger,
      preferences: desktopAppServices.preferences,
      rendererUrl,
      tuttidClient: desktopAppServices.tuttidClient
    });
    await configureApplicationMenu({
      ...localApplicationMenuOptions,
      checkForUpdates: () => desktopAppServices.updateService.checkForUpdates(),
      getLocale: () => desktopAppServices.preferences.getLocale(),
      logger,
      signOut
    });

    const ipcRegistrationDependencies: IpcRegistrationDependencies = {
      backendConfig: desktopAppServices.backendConfig,
      backendRuntime: desktopAppServices.backendRuntime,
      fileDialogs: desktopAppServices.fileDialogs,
      logger,
      workspaceFileIconCache,
      tuttidClient: desktopAppServices.tuttidClient,
      preferences: desktopAppServices.preferences,
      updateService: desktopAppServices.updateService,
      workspaceLaunch: desktopAppServices.workspaceLaunch
    };
    await registerDesktopIpcHandlers(ipcRegistrationDependencies);
    const hostPreferencesEventStream = connectDesktopHostPreferencesEventStream(
      {
        applyThemeSource: applyDesktopThemeSource,
        eventStreamClient: createDesktopHostPreferencesEventStreamClient(
          desktopAppServices.backendRuntime
        ),
        logger,
        preferences: desktopAppServices.preferences,
        updateService: localRuntime
          ? desktopAppServices.updateService
          : undefined,
        syncWindowBackgroundColors: syncDesktopWindowBackgroundColors
      }
    );
    if (remoteAuthorizationCleanup) {
      remoteAuthorizationCleanup.register(hostPreferencesEventStream);
    } else {
      startupDisposables.push(hostPreferencesEventStream);
    }
    const agentPowerSaveBlocker =
      localRuntime ||
      (desktopAppServices.backendConfig.mode === "remote" &&
        desktopAppServices.backendConfig.capabilities.includes("agent"))
        ? connectAgentPowerSaveBlocker({
            eventStreamClient: createDesktopHostPreferencesEventStreamClient(
              desktopAppServices.backendRuntime
            ),
            logger,
            tuttidClient: desktopAppServices.tuttidClient,
            preferences: desktopAppServices.preferences
          })
        : { dispose() {} };
    if (remoteAuthorizationCleanup) {
      remoteAuthorizationCleanup.register(agentPowerSaveBlocker);
    } else {
      startupDisposables.push(agentPowerSaveBlocker);
    }

    // The public remote contract deliberately contains no analytics credential
    // or control-plane telemetry route. Enterprise packaging can add audited
    // telemetry privately; never fall back to the assignment business API.
    const appUpdateAnalytics = await startLocalAppUpdateAnalytics(
      localRuntime,
      desktopAppServices,
      logger
    );
    startupDisposables.push({
      dispose() {
        appUpdateAnalytics.release();
      }
    });

    if (localRuntime) {
      void desktopAppServices.updateService
        .configure({
          channel: desktopAppServices.preferences.getUpdateChannel(),
          policy: desktopAppServices.preferences.getUpdatePolicy()
        })
        .catch((error: unknown) => {
          logger.warn("failed to configure desktop updater", {
            error: error instanceof Error ? error.message : String(error)
          });
        });
    }

    await desktopAppServices.workspaceLaunch.openStartupWindow();
    registerDesktopAppLifecycle({
      backendRuntime: desktopAppServices.backendRuntime,
      logger,
      disposables: startupDisposables,
      updateService: desktopAppServices.updateService,
      waitForRemoteAuthorizationCleanup:
        desktopAppServices.backendRuntime.mode === "remote"
          ? () =>
              options.enterpriseAuthentication?.waitForAuthorizationCleanup() ??
              Promise.resolve()
          : undefined,
      workspaceLaunch: desktopAppServices.workspaceLaunch
    });
  } catch (error) {
    try {
      await desktopAppServices.backendRuntime.stop();
    } catch (stopError) {
      logger.warn(
        "failed to stop desktop backend after desktop startup failure",
        {
          error:
            stopError instanceof Error ? stopError.message : String(stopError)
        }
      );
    }
    await waitForEnterpriseAuthorizationCleanup(
      options.enterpriseAuthentication,
      logger
    );
    for (const disposable of startupDisposables) {
      try {
        disposable.dispose();
      } catch (disposeError) {
        logger.warn("failed to release desktop startup resource", {
          error:
            disposeError instanceof Error
              ? disposeError.message
              : String(disposeError)
        });
      }
    }
    try {
      desktopAppServices.updateService.dispose();
    } catch (disposeError) {
      logger.warn("failed to release desktop updater after startup failure", {
        error:
          disposeError instanceof Error
            ? disposeError.message
            : String(disposeError)
      });
    }
    throw error;
  }
}

async function registerDesktopIpcHandlers(
  dependencies: IpcRegistrationDependencies
): Promise<void> {
  if (
    typeof __TUTTI_ENTERPRISE_REMOTE_BUILD__ !== "undefined" &&
    __TUTTI_ENTERPRISE_REMOTE_BUILD__
  ) {
    registerRemoteIpcHandlers(dependencies);
    return;
  }
  if (dependencies.backendRuntime.mode === "remote") {
    registerRemoteIpcHandlers(dependencies);
    return;
  }

  const [{ registerIpcHandlers }, { openDesktopWorkspaceAppFolder }] =
    await Promise.all([
      import("./ipc/register.ts"),
      import("./host/workspaceAppFolderAccess.ts")
    ]);
  registerIpcHandlers({
    ...dependencies,
    openWorkspaceAppFolder: openDesktopWorkspaceAppFolder
  });
}

async function prepareWorkspaceFileIconCache(
  localRuntime: boolean,
  directory: string
): Promise<WorkspaceFileIconCacheStore | undefined> {
  if (
    typeof __TUTTI_ENTERPRISE_REMOTE_BUILD__ !== "undefined" &&
    __TUTTI_ENTERPRISE_REMOTE_BUILD__
  ) {
    return undefined;
  }
  if (!localRuntime) {
    return undefined;
  }

  const [cacheModule, protocolModule] = await Promise.all([
    import("./host/workspaceFileIconCacheStore.ts"),
    import("./host/workspaceFileIconProtocol.ts")
  ]);
  const cache = cacheModule.createWorkspaceFileIconCacheStore({ directory });
  protocolModule.registerWorkspaceFileIconProtocol(cache);
  return cache;
}

function createLocalApplicationMenuOptions(input: {
  isPackaged: boolean;
  localRuntime: boolean;
  logger: DesktopLogger;
  preferences: DesktopAppServices["preferences"];
  rendererUrl?: string;
  tuttidClient: DesktopAppServices["tuttidClient"];
}): Pick<
  ApplicationMenuOptions,
  | "allowClipboard"
  | "allowDeveloperTools"
  | "clearDeveloperLogs"
  | "exportDeveloperLogs"
  | "openPerfMonitorDevTools"
> {
  if (
    typeof __TUTTI_ENTERPRISE_REMOTE_BUILD__ !== "undefined" &&
    __TUTTI_ENTERPRISE_REMOTE_BUILD__
  ) {
    return { allowClipboard: false, allowDeveloperTools: false };
  }
  if (!input.localRuntime) {
    return { allowClipboard: false, allowDeveloperTools: false };
  }

  return {
    allowClipboard: true,
    allowDeveloperTools: !input.isPackaged,
    async clearDeveloperLogs() {
      const { createDesktopDeveloperLogsService } =
        await import("./developerLogsDesktop.ts");
      return createDesktopDeveloperLogsService(
        input.preferences,
        input.tuttidClient
      ).clearLogs();
    },
    async exportDeveloperLogs() {
      const { exportDesktopDeveloperLogsAndNotify } =
        await import("./developerLogsDesktop.ts");
      return exportDesktopDeveloperLogsAndNotify(
        input.preferences,
        input.tuttidClient
      );
    },
    openPerfMonitorDevTools:
      input.rendererUrl && envFlagEnabled(process.env.TUTTI_ENABLE_PERF_MONITOR)
        ? async (ownerWindow) => {
            const { openPerfMonitorDevToolsWindow } =
              await import("./windows/perfMonitorDevToolsWindow.ts");
            const translator = createTranslator(input.preferences.getLocale());
            openPerfMonitorDevToolsWindow({
              logger: input.logger,
              ownerWindow:
                ownerWindow instanceof BrowserWindow ? ownerWindow : null,
              rendererUrl: input.rendererUrl!,
              title: translator.t("desktop.menu.openPerfMonitor")
            });
          }
        : undefined
  };
}

async function startLocalAppUpdateAnalytics(
  localRuntime: boolean,
  services: DesktopAppServices,
  logger: DesktopLogger
): Promise<{ release(): void }> {
  if (
    typeof __TUTTI_ENTERPRISE_REMOTE_BUILD__ !== "undefined" &&
    __TUTTI_ENTERPRISE_REMOTE_BUILD__
  ) {
    return { release() {} };
  }
  if (!localRuntime) {
    return { release() {} };
  }

  const { startDesktopAppUpdateAnalytics } =
    await import("./appUpdateAnalytics.ts");
  return startDesktopAppUpdateAnalytics({
    tuttidClient: services.tuttidClient,
    onError(error) {
      logger.warn("failed to record app update analytics", {
        error: error instanceof Error ? error.message : String(error)
      });
    },
    updateService: services.updateService
  });
}

async function waitForEnterpriseAuthorizationCleanup(
  authentication: EnterpriseDesktopAuthentication | undefined,
  logger: Pick<DesktopLogger, "warn">
): Promise<void> {
  if (!authentication) {
    return;
  }
  try {
    await authentication.waitForAuthorizationCleanup();
  } catch (error) {
    logger.warn("failed to finish enterprise authorization cleanup", {
      error: error instanceof Error ? error.message : String(error)
    });
  }
}
