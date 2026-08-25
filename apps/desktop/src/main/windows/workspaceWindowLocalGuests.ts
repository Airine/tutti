import { session, shell, type BrowserWindow } from "electron";
import {
  installBrowserWebviewSecurity,
  isBrowserNodeWebviewAttach
} from "@tutti-os/browser-node/electron-main";
import { registerBrowserGuestWebContents } from "../browser/browserGuestRegistry.ts";
import { registerTuttiAssetProtocolForSession } from "../host/tuttiAssetProtocol.ts";
import { registerWorkspaceAppGuestWebContents } from "../ipc/workspaceAppContext.ts";
import type { DesktopLogger } from "../logging.ts";

export const workspaceAppBrowserPartitionPrefix = "persist:tutti-app:";

export interface InstallLocalWorkspaceWindowGuestSecurityInput {
  browserNodeGuestPreloadPath?: string;
  logger: DesktopLogger;
  workspaceAppPreloadPath?: string;
  workspaceWindow: BrowserWindow;
}

export type InstallLocalWorkspaceWindowGuestSecurity = (
  input: InstallLocalWorkspaceWindowGuestSecurityInput
) => void;

export function installLocalWorkspaceWindowGuestSecurity(
  input: InstallLocalWorkspaceWindowGuestSecurityInput
): void {
  const pendingWorkspaceAppGuestPartitions: (string | null | undefined)[] = [];
  installBrowserWebviewSecurity({
    allowedSessionPartitions: {
      additionalAllowedPrefixes: [workspaceAppBrowserPartitionPrefix]
    },
    contents: input.workspaceWindow.webContents,
    logger: input.logger,
    onGuestAttached: (guestContents) => {
      registerBrowserGuestWebContents(
        input.workspaceWindow,
        guestContents,
        input.logger
      );
      const workspaceAppPartition = pendingWorkspaceAppGuestPartitions.shift();
      if (workspaceAppPartition !== undefined) {
        registerWorkspaceAppGuestWebContents(
          input.workspaceWindow,
          guestContents,
          input.logger,
          workspaceAppPartition
        );
      }
    },
    openExternal: (url) => shell.openExternal(url),
    resolvePreload({ params }) {
      const workspaceAppPartition = params.partition;
      if (
        input.workspaceAppPreloadPath &&
        isWorkspaceAppSessionPartition(workspaceAppPartition)
      ) {
        registerTuttiAssetProtocolForSession(
          session.fromPartition(workspaceAppPartition)
        );
        pendingWorkspaceAppGuestPartitions.push(workspaceAppPartition);
        input.logger.info("applying workspace app guest preload", {
          partition: workspaceAppPartition,
          preloadPath: input.workspaceAppPreloadPath,
          src: params.src ?? null
        });
        return input.workspaceAppPreloadPath;
      }
      if (
        input.browserNodeGuestPreloadPath &&
        isBrowserNodeWebviewAttach(params, {
          additionalAllowedPrefixes: [workspaceAppBrowserPartitionPrefix]
        }) &&
        !isWorkspaceAppSessionPartition(params.partition)
      ) {
        input.logger.info("applying browser node guest preload", {
          partition: params.partition ?? null,
          preloadPath: input.browserNodeGuestPreloadPath,
          src: params.src ?? null
        });
        return input.browserNodeGuestPreloadPath;
      }
      return null;
    }
  });
}

function isWorkspaceAppSessionPartition(
  partition: string | null | undefined
): partition is string {
  return (partition ?? "").startsWith(workspaceAppBrowserPartitionPrefix);
}
