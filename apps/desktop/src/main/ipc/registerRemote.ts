import { resolveDesktopHostPolicy } from "../desktopHostPolicy.ts";
import { createDesktopWindowAccess } from "../host/desktopWindowAccess.ts";
import type { IpcRegistrationDependencies } from "./registrationTypes.ts";
import { registerDesktopIpcHandler } from "./handle.ts";
import { resolveOwnerWindowFromEvent } from "./ownerWindow.ts";
import { registerRemoteHostIpc } from "./registerRemoteHost.ts";
import { registerRuntimeIpc } from "./runtime.ts";
import { registerUpdateIpc } from "./update.ts";

export interface RemoteIpcRegistrationAdapters {
  createWindowAccess?: typeof createDesktopWindowAccess;
  registerHandler?: typeof registerDesktopIpcHandler;
  resolveOwnerWindow?: typeof resolveOwnerWindowFromEvent;
}

export function registerRemoteIpcHandlers(
  deps: IpcRegistrationDependencies,
  adapters: RemoteIpcRegistrationAdapters = {}
): void {
  if (
    deps.backendRuntime.mode !== "remote" ||
    deps.backendConfig.mode !== "remote"
  ) {
    throw new Error("Remote IPC registration requires Remote backend state.");
  }
  const hostPolicy = resolveDesktopHostPolicy(
    "remote",
    deps.backendConfig.capabilities
  );

  registerRuntimeIpc(deps.backendRuntime, deps.logger, {
    openRemotePreviewWindow: ({ assignmentId, previewUrl }) =>
      deps.workspaceLaunch.showRemotePreview({
        previewUrl,
        workspaceID: assignmentId
      })
  });
  registerUpdateIpc(deps.updateService, {
    allowRendererConfiguration: false
  });
  registerRemoteHostIpc(
    {
      allowAgentWindows: hostPolicy.allowAgent,
      workspaceLaunch: deps.workspaceLaunch
    },
    {
      registerHandler: adapters.registerHandler ?? registerDesktopIpcHandler,
      resolveOwnerWindow:
        adapters.resolveOwnerWindow ?? resolveOwnerWindowFromEvent,
      windowAccess: (adapters.createWindowAccess ?? createDesktopWindowAccess)()
    }
  );
}
