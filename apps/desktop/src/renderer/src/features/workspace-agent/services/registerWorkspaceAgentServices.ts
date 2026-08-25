import type { ServiceRegistry } from "@tutti-os/infra/di";
import type {
  TuttidClient,
  TuttidEventStreamClient
} from "@tutti-os/client-tuttid-ts";
import type { DesktopHostFilesApi, DesktopRuntimeApi } from "@preload/types";
import type { DesktopRuntimeMode } from "@shared/contracts/runtime";
import type { IReporterService } from "../../analytics/services/reporterService.interface.ts";
import type { IWorkspaceUserProjectService } from "../../workspace-user-project/index.ts";
import type { NotificationService } from "@tutti-os/ui-notifications";
import { IAgentProviderStatusService } from "./agentProviderStatusService.interface";
import type { AgentProviderTerminalCommandRunner } from "./agentProviderStatusService.interface";
import { bindDesktopManagedAgentProviderVisibilityRefresh } from "./internal/desktopAgentProviderVisibilityRefresh.ts";
import { DesktopAgentProviderStatusService } from "./internal/desktopAgentProviderStatusService";
import { startTuttiAgentInstallBootstrap } from "./internal/tuttiAgentInstallBootstrap.ts";
import { DesktopAgentsService } from "./internal/desktopAgentsService";
import { WorkspaceAgentActivityService } from "./internal/workspaceAgentActivityService";
import { WorkspaceAgentPromptSessionService } from "./internal/workspaceAgentPromptSessionService";
import { IAgentsService } from "./agentsService.interface";
import { IWorkspaceAgentActivityService } from "./workspaceAgentActivityService.interface";
import { IWorkspaceAgentPromptSessionService } from "./workspaceAgentPromptSessionService.interface";

export interface WorkspaceAgentServiceRegistrationInput {
  eventStreamClient?: TuttidEventStreamClient;
  hostFilesApi: Pick<
    DesktopHostFilesApi,
    "createUserDocumentsProjectDirectory"
  >;
  tuttidClient: TuttidClient;
  reporterService?: Pick<IReporterService, "trackEvents">;
  notifications?: NotificationService;
  runtimeApi: Pick<
    DesktopRuntimeApi,
    "logRendererDiagnostic" | "logTerminalDiagnostic"
  > &
    Partial<Pick<DesktopRuntimeApi, "reportAgentEnvironmentIssue">>;
  runtimeMode: DesktopRuntimeMode;
  resolveAgentIconUrl?: (provider: string) => string;
  isAgentTargetProviderGated?: (provider: string) => boolean;
  terminalCommandRunner: AgentProviderTerminalCommandRunner;
  workspaceUserProjectService?: IWorkspaceUserProjectService;
}

export interface WorkspaceAgentServiceRegistrationResult {
  agentsService: IAgentsService;
  agentProviderStatusService: IAgentProviderStatusService;
  workspaceAgentActivityService: IWorkspaceAgentActivityService;
}

export function registerWorkspaceAgentServices(
  registry: ServiceRegistry,
  input: WorkspaceAgentServiceRegistrationInput
): WorkspaceAgentServiceRegistrationResult {
  const agentProviderStatusService = new DesktopAgentProviderStatusService(
    {
      tuttidClient: input.tuttidClient,
      reporterService: input.reporterService,
      remoteDiagnosticsReporter:
        input.runtimeMode === "remote"
          ? input.runtimeApi.reportAgentEnvironmentIssue
          : undefined,
      runtimeApi: input.runtimeApi,
      terminalCommandRunner: input.terminalCommandRunner
    },
    input.notifications
  );
  registry.registerInstance(
    IAgentProviderStatusService,
    agentProviderStatusService
  );
  bindDesktopManagedAgentProviderVisibilityRefresh(agentProviderStatusService);
  if (input.runtimeMode === "local") {
    startTuttiAgentInstallBootstrap(agentProviderStatusService);
  }
  const agentsService = new DesktopAgentsService({
    resolveAgentIconUrl: input.resolveAgentIconUrl,
    isAgentTargetProviderGated: input.isAgentTargetProviderGated,
    tuttidClient: input.tuttidClient
  });
  registry.registerInstance(IAgentsService, agentsService);
  const workspaceAgentActivityService = new WorkspaceAgentActivityService({
    ...input,
    agentProviderStatusService
  });
  registry.registerInstance(
    IWorkspaceAgentActivityService,
    workspaceAgentActivityService
  );
  registry.registerInstance(
    IWorkspaceAgentPromptSessionService,
    new WorkspaceAgentPromptSessionService({
      reporterService: input.reporterService,
      workspaceAgentActivityService,
      workspaceUserProjectService:
        input.runtimeMode === "local"
          ? input.workspaceUserProjectService
          : undefined
    })
  );
  return {
    agentsService,
    agentProviderStatusService,
    workspaceAgentActivityService
  };
}
