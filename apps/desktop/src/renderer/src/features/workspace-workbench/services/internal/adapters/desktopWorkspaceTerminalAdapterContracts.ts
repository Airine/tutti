import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type {
  TerminalCloseGuardService,
  TerminalDropInputResolver,
  TerminalLaunchService,
  TerminalLinkHandler,
  TerminalNodeExternalState,
  TerminalTransport
} from "@tutti-os/workspace-terminal/contracts";
import type {
  DesktopHostFilesApi,
  DesktopPlatformApi,
  DesktopRuntimeApi
} from "@preload/types";

export interface DesktopWorkspaceTerminalAdapter {
  closeGuard: TerminalCloseGuardService;
  dispose(): void;
  dropInput: TerminalDropInputResolver;
  externalStateSource: {
    get(sessionId: string | null): TerminalNodeExternalState | null;
    subscribe(listener: () => void): () => void;
  };
  launchService: TerminalLaunchService;
  linkHandler: TerminalLinkHandler;
  transport: TerminalTransport;
}

export interface CreateDesktopWorkspaceTerminalAdapterInput {
  hostFilesApi: DesktopHostFilesApi;
  tuttidClient: TuttidClient;
  openBrowserUrl?: (request: {
    reuseIfOpen?: boolean;
    source?: "terminal";
    url: string;
    workspaceId: string;
  }) => Promise<boolean> | boolean;
  platformApi: Pick<DesktopPlatformApi, "resolveDroppedPaths">;
  runtimeApi: DesktopRuntimeApi;
  terminalTitle: string;
  workspaceId: string;
}
