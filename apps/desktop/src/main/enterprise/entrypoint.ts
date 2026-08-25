import type { BootstrapDesktopAppOptions } from "../bootstrap.ts";
import type { DesktopAppServiceFactories } from "../desktopAppServices.ts";
import type {
  DesktopRemoteAccessTokenProvider,
  DesktopRemoteBackendRuntime
} from "../desktopBackendRuntime.ts";
import type { RequiredClientUpdateHandler } from "./minimumClientVersion.ts";
import type {
  EnterpriseBootstrapVerifier,
  EnterpriseDesktopAuthentication
} from "./bootstrap.ts";

export interface EnterpriseDesktopComposition {
  authentication: EnterpriseDesktopAuthentication;
  bootstrapVerifier: EnterpriseBootstrapVerifier;
  createEnterpriseUpdateService: DesktopAppServiceFactories["createUpdateService"];
  createHostServices?: DesktopAppServiceFactories["createHostServices"];
  createRemoteBackendRuntime(input: {
    authorization: DesktopRemoteAccessTokenProvider;
  }): DesktopRemoteBackendRuntime | Promise<DesktopRemoteBackendRuntime>;
  handleRequiredClientUpdate: RequiredClientUpdateHandler;
  remoteContentProtection?: boolean;
}

export type EnterpriseDesktopBootstrap = (
  options: BootstrapDesktopAppOptions
) => Promise<void>;

// Creates the only supported public handoff for an enterprise main entry. The
// private product owns concrete OIDC/bootstrap/Gateway/updater clients, while
// this wrapper prevents an enterprise package from silently falling through to
// the default Local daemon runtime or public updater.
export function createEnterpriseDesktopBootstrapOptions(
  composition: EnterpriseDesktopComposition
): BootstrapDesktopAppOptions {
  assertEnterpriseDesktopComposition(composition);
  let releaseAuthorizationBinding: (() => void) | undefined;

  return {
    enterpriseAuthentication: composition.authentication,
    remoteContentProtection: composition.remoteContentProtection,
    runtimeMode: "remote",
    async createBackendRuntime() {
      const runtime = await composition.createRemoteBackendRuntime({
        authorization: {
          getValidAccessToken: () =>
            composition.authentication.getValidAccessToken()
        }
      });
      if (!runtime || runtime.mode !== "remote") {
        throw new Error(
          "Enterprise desktop runtime factory must return a remote backend runtime."
        );
      }
      releaseAuthorizationBinding?.();
      try {
        releaseAuthorizationBinding =
          composition.authentication.subscribeAuthorizationInvalidation(
            (reason) => {
              runtime.authorization.invalidate(reason);
            }
          );
      } catch (error) {
        try {
          await runtime.stop();
        } catch {
          // Preserve the authentication binding failure. stop() flips the
          // runtime lease before any asynchronous renderer-session cleanup.
        }
        throw error;
      }
      return runtime;
    },
    serviceFactories: {
      ...(composition.createHostServices
        ? {
            createHostServices: (options) =>
              composition.createHostServices!(options)
          }
        : {
            async createHostServices(options) {
              const { createEnterpriseRemoteHostServices } =
                await import("./remoteHostServices.ts");
              return createEnterpriseRemoteHostServices(options);
            }
          }),
      createUpdateService: () => composition.createEnterpriseUpdateService(),
      enterpriseBootstrapVerifier: composition.bootstrapVerifier,
      handleRequiredClientUpdate: (input) =>
        composition.handleRequiredClientUpdate(input)
    }
  };
}

export async function bootstrapEnterpriseDesktopApp(
  composition: EnterpriseDesktopComposition,
  bootstrap: EnterpriseDesktopBootstrap
): Promise<void> {
  if (typeof bootstrap !== "function") {
    throw new Error("Enterprise desktop bootstrap is required.");
  }
  await bootstrap(createEnterpriseDesktopBootstrapOptions(composition));
}

function assertEnterpriseDesktopComposition(
  composition: EnterpriseDesktopComposition
): void {
  if (!composition || typeof composition !== "object") {
    throw new Error("Enterprise desktop composition is required.");
  }
  if (
    !composition.authentication ||
    typeof composition.authentication.prepare !== "function" ||
    typeof composition.authentication.handleCallbackUrl !== "function" ||
    typeof composition.authentication.getValidAccessToken !== "function" ||
    typeof composition.authentication.logout !== "function" ||
    typeof composition.authentication.subscribeAuthorizationInvalidation !==
      "function" ||
    typeof composition.authentication.waitForAuthorizationCleanup !== "function"
  ) {
    throw new Error("Enterprise desktop authentication is required.");
  }
  if (
    !composition.bootstrapVerifier ||
    typeof composition.bootstrapVerifier.verifyRemoteBackendConfig !==
      "function"
  ) {
    throw new Error("Enterprise desktop bootstrap verifier is required.");
  }
  if (typeof composition.createRemoteBackendRuntime !== "function") {
    throw new Error("Enterprise remote backend runtime factory is required.");
  }
  if (typeof composition.createEnterpriseUpdateService !== "function") {
    throw new Error("Enterprise desktop update service factory is required.");
  }
  if (typeof composition.handleRequiredClientUpdate !== "function") {
    throw new Error("Enterprise required client update handler is required.");
  }
  if (
    composition.createHostServices !== undefined &&
    typeof composition.createHostServices !== "function"
  ) {
    throw new Error("Enterprise desktop host service factory is invalid.");
  }
  if (
    composition.remoteContentProtection !== undefined &&
    typeof composition.remoteContentProtection !== "boolean"
  ) {
    throw new Error("Enterprise Remote content protection policy is invalid.");
  }
}
