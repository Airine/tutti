import type {
  DesktopComputerUseApi,
  DesktopDeveloperApi,
  DesktopRuntimeApi
} from "@preload/types";
import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type {
  ClearDeveloperLogsResult,
  DesktopComputerUseActionResult,
  DesktopComputerUsePermissionGrantStatus,
  DesktopComputerUsePermissionPane,
  DesktopComputerUseRestartDriverInput,
  DesktopComputerUseRestartDriverResult,
  DesktopComputerUseStatus,
  DesktopDeveloperLogKind,
  DesktopDeveloperLogsState,
  ExportDeveloperLogsResult
} from "@shared/contracts/ipc";
import type {
  WorkspaceManagedModelProviderConfig,
  WorkspaceManagedModelProviderID
} from "../../workspaceSettingsTypes.ts";

interface ClearWorkspaceAgentSessionsResponse {
  removedMessages: number;
  removedSessions: number;
}

export interface PutManagedModelProviderInput {
  apiKey?: string;
  baseUrl?: string;
  enabled: boolean;
  models: Array<{
    id: string;
    name: string;
    provider: WorkspaceManagedModelProviderID;
  }>;
}

export interface ListManagedModelProviderModelsInput {
  apiKey?: string;
  baseUrl?: string;
}

export interface DesktopWorkspaceSettingsClient {
  checkComputerUseStatus(): Promise<DesktopComputerUseStatus>;
  installComputerUse(): Promise<DesktopComputerUseActionResult>;
  uninstallComputerUse(): Promise<DesktopComputerUseActionResult>;
  grantComputerUsePermissions(): Promise<DesktopComputerUseActionResult>;
  startComputerUsePermissionGrant(): Promise<DesktopComputerUsePermissionGrantStatus>;
  getComputerUsePermissionGrantStatus(): Promise<DesktopComputerUsePermissionGrantStatus | null>;
  logComputerUsePermissionDiagnostic(input: {
    details?: Record<string, unknown>;
    event: string;
    level?: "debug" | "error" | "info" | "warn";
    workspaceId?: string | null;
  }): Promise<void>;
  openComputerUsePermissionSettings(
    pane: DesktopComputerUsePermissionPane
  ): Promise<void>;
  restartComputerUseDriver(
    input?: DesktopComputerUseRestartDriverInput
  ): Promise<DesktopComputerUseRestartDriverResult>;
  clearLogs(): Promise<ClearDeveloperLogsResult>;
  clearWorkspaceAgentSessions(
    workspaceID: string
  ): Promise<ClearWorkspaceAgentSessionsResponse>;
  deleteManagedModelProvider(
    workspaceID: string,
    providerID: WorkspaceManagedModelProviderID
  ): Promise<void>;
  exportLogs(): Promise<ExportDeveloperLogsResult>;
  getLogsState(): Promise<DesktopDeveloperLogsState>;
  listManagedModelProviders(
    workspaceID: string
  ): Promise<WorkspaceManagedModelProviderConfig[]>;
  listManagedModelProviderModels(
    workspaceID: string,
    providerID: WorkspaceManagedModelProviderID,
    input?: ListManagedModelProviderModelsInput
  ): Promise<WorkspaceManagedModelProviderConfig["models"]>;
  openLogDirectory(): Promise<void>;
  openLogFile(kind: DesktopDeveloperLogKind): Promise<void>;
  putManagedModelProvider(
    workspaceID: string,
    providerID: WorkspaceManagedModelProviderID,
    input: PutManagedModelProviderInput
  ): Promise<WorkspaceManagedModelProviderConfig>;
  testManagedModelProvider(
    workspaceID: string,
    providerID: WorkspaceManagedModelProviderID
  ): Promise<void>;
}

export function createDesktopWorkspaceSettingsClient(input: {
  computerUseApi: DesktopComputerUseApi;
  developerApi: DesktopDeveloperApi;
  runtimeApi: DesktopRuntimeApi;
  tuttidClient: TuttidClient;
}): DesktopWorkspaceSettingsClient {
  return {
    checkComputerUseStatus() {
      return input.computerUseApi.checkStatus();
    },
    installComputerUse() {
      return input.computerUseApi.install();
    },
    uninstallComputerUse() {
      return input.computerUseApi.uninstall();
    },
    grantComputerUsePermissions() {
      return input.computerUseApi.grantPermissions();
    },
    startComputerUsePermissionGrant() {
      return input.computerUseApi.startPermissionGrant();
    },
    getComputerUsePermissionGrantStatus() {
      return input.computerUseApi.getPermissionGrantStatus();
    },
    logComputerUsePermissionDiagnostic(payload) {
      return input.runtimeApi.logRendererDiagnostic({
        details: payload.details ?? {},
        event: payload.event,
        level: payload.level ?? "info",
        source: "workspace-workbench",
        workspaceId: payload.workspaceId ?? null
      });
    },
    openComputerUsePermissionSettings(pane) {
      return input.computerUseApi.openPermissionSettings(pane);
    },
    restartComputerUseDriver(restartInput) {
      return input.computerUseApi.restartDriver(restartInput);
    },
    clearLogs() {
      return input.developerApi.clearLogs();
    },
    exportLogs() {
      return input.developerApi.exportLogs();
    },
    getLogsState() {
      return input.developerApi.getLogsState();
    },
    openLogDirectory() {
      return input.developerApi.openLogDirectory();
    },
    openLogFile(kind) {
      return input.developerApi.openLogFile(kind);
    },
    async listManagedModelProviders(workspaceID) {
      const response =
        await input.tuttidClient.listManagedModelProviders(workspaceID);
      return response.providers;
    },
    async listManagedModelProviderModels(workspaceID, providerID, body) {
      const response = await input.tuttidClient.listManagedModelProviderModels(
        workspaceID,
        providerID,
        body
      );
      return response.models;
    },
    async clearWorkspaceAgentSessions(workspaceID) {
      return await input.tuttidClient.clearWorkspaceAgentSessions(workspaceID);
    },
    async putManagedModelProvider(workspaceID, providerID, body) {
      const response = await input.tuttidClient.putManagedModelProvider(
        workspaceID,
        providerID,
        body
      );
      return response.provider;
    },
    async deleteManagedModelProvider(workspaceID, providerID) {
      await input.tuttidClient.deleteManagedModelProvider(
        workspaceID,
        providerID
      );
    },
    async testManagedModelProvider(workspaceID, providerID) {
      await input.tuttidClient.testManagedModelProvider(
        workspaceID,
        providerID
      );
    }
  };
}
