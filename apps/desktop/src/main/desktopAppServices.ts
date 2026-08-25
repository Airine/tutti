import type { DesktopLocale } from "../shared/i18n";
import {
  classifyDesktopErrorCode,
  formatErrorMessage
} from "../shared/errors/desktopErrors.ts";
import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import {
  resolveDesktopRemoteNetworkPolicy,
  type DesktopBackendRuntime
} from "./desktopBackendRuntime.ts";
import type {
  CreateDesktopHostServicesOptions,
  DesktopHostServices
} from "./desktopHostServices.ts";
import type { DesktopLogger } from "./logging.ts";
import type { AppUpdateService } from "./update/appUpdateService.ts";
import type {
  DesktopCliShimState,
  EnsureDesktopCliShimOptions
} from "./cli/cliInstaller.ts";
import {
  flushStartupFailureEvents,
  recordStartupFailureEvent
} from "./startupFailureAnalytics.ts";
import type {
  DesktopBackendConfig,
  DesktopRuntimeMode
} from "../shared/contracts/runtime.ts";
import {
  enforceDesktopMinimumClientVersion,
  type RequiredClientUpdateHandler
} from "./enterprise/minimumClientVersion.ts";
import type { EnterpriseBootstrapVerifier } from "./enterprise/bootstrap.ts";
import {
  createEnterpriseDesktopUpdateReadinessGuard,
  prepareEnterpriseDesktopUpdateReadiness,
  type EnterpriseDesktopUpdateReadinessGuard
} from "./enterprise/updateReadiness.ts";

declare const __TUTTI_ENTERPRISE_REMOTE_BUILD__: boolean | undefined;

export interface DesktopAppServices extends DesktopHostServices {
  backendConfig: DesktopBackendConfig;
  backendRuntime: DesktopBackendRuntime;
  tuttidClient: TuttidClient;
  updateService: AppUpdateService;
  enterpriseUpdateReadinessGuard?: EnterpriseDesktopUpdateReadinessGuard;
}

export interface CreateDesktopAppServicesOptions {
  appVersion?: string;
  enableDevelopmentReloadShortcut?: boolean;
  expectedRuntimeMode?: DesktopRuntimeMode;
  fallbackLocale: DesktopLocale;
  browserNodeGuestPreloadPath?: string;
  isPackaged?: boolean;
  logger: DesktopLogger;
  preloadPath: string;
  remotePreloadPath: string;
  remotePreviewPreloadPath?: string;
  remoteContentProtection?: boolean;
  rendererUrl?: string;
  startupFailureQueuePath?: string;
  workspaceAppPreloadPath?: string;
}

export interface DesktopAppServiceFactories {
  createBackendRuntime():
    | Promise<DesktopBackendRuntime>
    | DesktopBackendRuntime;
  createHostServices(
    options: CreateDesktopHostServicesOptions
  ): Promise<DesktopHostServices>;
  createUpdateService(): Promise<AppUpdateService> | AppUpdateService;
  ensureCliShim(
    options: EnsureDesktopCliShimOptions
  ): Promise<DesktopCliShimState> | DesktopCliShimState;
  handleRequiredClientUpdate?: RequiredClientUpdateHandler;
  enterpriseBootstrapVerifier?: EnterpriseBootstrapVerifier;
}

export async function createDesktopAppServices(
  options: CreateDesktopAppServicesOptions,
  factories?: Partial<DesktopAppServiceFactories>
): Promise<DesktopAppServices> {
  const backendRuntime = await resolveBackendRuntime(factories);
  let enterpriseUpdateReadinessGuard:
    | EnterpriseDesktopUpdateReadinessGuard
    | undefined;
  let updateService: AppUpdateService | undefined;
  try {
    if (
      options.expectedRuntimeMode &&
      backendRuntime.mode !== options.expectedRuntimeMode
    ) {
      throw new Error(
        `Desktop backend runtime mode ${backendRuntime.mode} does not match declared bootstrap mode ${options.expectedRuntimeMode}.`
      );
    }
    if (backendRuntime.mode === "remote" && options.rendererUrl !== undefined) {
      throw new Error(
        "Remote desktop composition does not support a development renderer URL."
      );
    }
    const enterpriseBootstrapVerifier = factories?.enterpriseBootstrapVerifier;
    const handleRequiredClientUpdate = factories?.handleRequiredClientUpdate;
    if (backendRuntime.mode === "remote" && !factories?.createUpdateService) {
      throw new Error(
        "Remote desktop composition requires an enterprise update service."
      );
    }
    if (backendRuntime.mode === "remote" && !enterpriseBootstrapVerifier) {
      throw new Error(
        "Remote desktop composition requires an enterprise bootstrap verifier."
      );
    }
    if (backendRuntime.mode === "remote" && !handleRequiredClientUpdate) {
      throw new Error(
        "Remote desktop composition requires an enterprise required-update handler."
      );
    }
    updateService = await resolveUpdateService(factories);
    let backendConfig: DesktopBackendConfig | null = null;

    // A remote runtime may establish authenticated network transports in
    // start(). Validate the complete bootstrap and enforce the client floor
    // first so untrusted or obsolete configurations never reach that point.
    if (backendRuntime.mode === "remote") {
      backendConfig = await backendRuntime.getBackendConfig();
      if (backendConfig.mode !== "remote") {
        throw new Error(
          "Desktop backend runtime mode does not match its config."
        );
      }
      await enterpriseBootstrapVerifier!.verifyRemoteBackendConfig(
        backendConfig
      );
      await enforceDesktopMinimumClientVersion({
        currentVersion: options.appVersion ?? "",
        minimumVersion: backendConfig.minimumClientVersion,
        handleRequiredUpdate: handleRequiredClientUpdate
      });
      await prepareEnterpriseDesktopUpdateReadiness({ updateService });
      enterpriseUpdateReadinessGuard =
        createEnterpriseDesktopUpdateReadinessGuard({
          authorization: backendRuntime.authorization,
          logger: options.logger,
          updateService
        });
      // Guard construction subscribes before its snapshot and may invalidate
      // synchronously if updater state drifted after the initial check. Do not
      // let an already-invalid runtime establish authenticated transports.
      backendRuntime.authorization.assertCurrent();
    }

    try {
      await backendRuntime.start();
      if (backendRuntime.mode === "remote") {
        backendRuntime.authorization.assertCurrent();
      }
    } catch (error) {
      if (backendRuntime.mode === "local") {
        await recordStartupFailureEvent({
          error,
          name: "daemon.startup_failed",
          queuePath: options.startupFailureQueuePath
        }).catch((recordError) => {
          options.logger.warn(
            "failed to record daemon startup failure analytics",
            {
              error: formatErrorMessage(recordError)
            }
          );
        });
        options.logger.error("failed to start managed tuttid", {
          error: formatErrorMessage(error),
          error_code: classifyDesktopErrorCode(error)
        });
      } else {
        options.logger.error("failed to start remote desktop backend", {
          error: formatErrorMessage(error),
          error_code: classifyDesktopErrorCode(error)
        });
      }
      throw error;
    }

    if (backendRuntime.mode === "local") {
      await flushStartupFailureEvents({
        tuttidClient: backendRuntime.tuttidClient,
        queuePath: options.startupFailureQueuePath
      }).catch((error) => {
        options.logger.warn("failed to flush startup failure analytics", {
          error: formatErrorMessage(error)
        });
      });

      try {
        await resolveCliShim(factories, {
          isPackaged: Boolean(options.isPackaged)
        });
      } catch (error) {
        options.logger.warn("failed to install tutti cli shim", {
          error: formatErrorMessage(error),
          error_code: classifyDesktopErrorCode(error)
        });
      }
    }

    backendConfig ??= await backendRuntime.getBackendConfig();
    if (backendConfig.mode !== backendRuntime.mode) {
      throw new Error(
        "Desktop backend runtime mode does not match its config."
      );
    }
    const remoteNetworkPolicy =
      backendConfig.mode === "remote"
        ? resolveDesktopRemoteNetworkPolicy(backendConfig)
        : undefined;

    const hostServices = await resolveHostServices(factories, {
      assertWorkspaceLaunchAuthorized:
        backendRuntime.mode === "remote"
          ? () => backendRuntime.authorization.assertCurrent()
          : undefined,
      browserNodeGuestPreloadPath: options.browserNodeGuestPreloadPath,
      consumeRemoteWebSocketTicketUrl:
        backendRuntime.mode === "remote"
          ? (url) => backendRuntime.consumeWebSocketTicketUrl(url)
          : undefined,
      enableDevelopmentReloadShortcut: options.enableDevelopmentReloadShortcut,
      appVersion: options.appVersion,
      expectedWorkspaceID:
        backendConfig.mode === "remote"
          ? backendConfig.assignmentId
          : undefined,
      fallbackLocale: options.fallbackLocale,
      logger: options.logger,
      invalidateRemoteAuthorization:
        backendRuntime.mode === "remote"
          ? () =>
              backendRuntime.authorization.invalidate(
                "authorization_invalidated"
              )
          : undefined,
      refreshRemoteAuthorization:
        backendRuntime.mode === "remote"
          ? () => backendRuntime.refreshRendererSession()
          : undefined,
      runtimeMode: backendRuntime.mode,
      tuttidClient: backendRuntime.tuttidClient,
      preloadPath: options.preloadPath,
      remotePreloadPath: options.remotePreloadPath,
      remotePreviewPreloadPath: options.remotePreviewPreloadPath,
      remoteContentProtection: options.remoteContentProtection,
      remoteNetworkPolicy,
      remoteCapabilities:
        backendConfig.mode === "remote"
          ? backendConfig.capabilities
          : undefined,
      remoteWatermarkText:
        backendConfig.mode === "remote"
          ? backendConfig.watermarkText
          : undefined,
      rendererUrl:
        backendRuntime.mode === "local" ? options.rendererUrl : undefined,
      workspaceAppPreloadPath: options.workspaceAppPreloadPath
    });

    return {
      backendConfig,
      backendRuntime,
      ...hostServices,
      ...(enterpriseUpdateReadinessGuard
        ? { enterpriseUpdateReadinessGuard }
        : {}),
      tuttidClient: backendRuntime.tuttidClient,
      updateService
    };
  } catch (error) {
    enterpriseUpdateReadinessGuard?.dispose();
    try {
      updateService?.dispose();
    } catch (disposeError) {
      options.logger.warn("failed to dispose updater after startup failure", {
        error: formatErrorMessage(disposeError)
      });
    }
    if (backendRuntime.mode === "remote") {
      try {
        await backendRuntime.stop();
      } catch (stopError) {
        options.logger.warn(
          "failed to invalidate remote desktop after startup failure",
          { error: formatErrorMessage(stopError) }
        );
      }
    }
    throw error;
  }
}

async function resolveBackendRuntime(
  factories?: Partial<DesktopAppServiceFactories>
): Promise<DesktopBackendRuntime> {
  if (factories?.createBackendRuntime) {
    return factories.createBackendRuntime();
  }

  if (
    typeof __TUTTI_ENTERPRISE_REMOTE_BUILD__ !== "undefined" &&
    __TUTTI_ENTERPRISE_REMOTE_BUILD__
  ) {
    throw new Error(
      "Enterprise Remote builds require an injected backend runtime."
    );
  }

  const { createDesktopDaemonRuntime } =
    await import("./desktopDaemonRuntime.ts");
  return createDesktopDaemonRuntime();
}

async function resolveHostServices(
  factories: Partial<DesktopAppServiceFactories> | undefined,
  options: CreateDesktopHostServicesOptions
): Promise<DesktopHostServices> {
  if (factories?.createHostServices) {
    return factories.createHostServices(options);
  }

  if (
    typeof __TUTTI_ENTERPRISE_REMOTE_BUILD__ !== "undefined" &&
    __TUTTI_ENTERPRISE_REMOTE_BUILD__
  ) {
    throw new Error(
      "Enterprise Remote builds require injected Remote host services."
    );
  }

  const { createDesktopHostServices } =
    await import("./desktopHostServices.ts");
  return createDesktopHostServices(options);
}

async function resolveUpdateService(
  factories?: Partial<DesktopAppServiceFactories>
): Promise<AppUpdateService> {
  if (factories?.createUpdateService) {
    return factories.createUpdateService();
  }

  if (
    typeof __TUTTI_ENTERPRISE_REMOTE_BUILD__ !== "undefined" &&
    __TUTTI_ENTERPRISE_REMOTE_BUILD__
  ) {
    throw new Error(
      "Enterprise Remote builds require an injected update service."
    );
  }

  const { createAppUpdateService } =
    await import("./update/appUpdateService.ts");
  return createAppUpdateService();
}

async function resolveCliShim(
  factories: Partial<DesktopAppServiceFactories> | undefined,
  options: EnsureDesktopCliShimOptions
): Promise<DesktopCliShimState> {
  if (factories?.ensureCliShim) {
    return factories.ensureCliShim(options);
  }

  if (
    typeof __TUTTI_ENTERPRISE_REMOTE_BUILD__ !== "undefined" &&
    __TUTTI_ENTERPRISE_REMOTE_BUILD__
  ) {
    throw new Error(
      "Enterprise Remote builds cannot install a Local CLI shim."
    );
  }

  const { ensureDesktopCliShim } = await import("./cli/cliInstaller.ts");
  return ensureDesktopCliShim(options);
}
