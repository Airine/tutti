import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type { DesktopRuntimeApi } from "@preload/types";
import type { DesktopBackendConfig } from "@shared/contracts/ipc";
import {
  createTuttidClientForDesktopBackend,
  desktopBackendConfigsShareClient
} from "./desktopTuttidBackendClient.ts";
import { createDesktopTuttidWorkspaceAppMethods } from "./desktopTuttidWorkspaceAppMethods.ts";

export function createDesktopTuttidClient(
  runtimeApi: Pick<DesktopRuntimeApi, "getBackendConfig">
): TuttidClient {
  let cachedConfig: DesktopBackendConfig | null = null;
  let cachedClient: TuttidClient | null = null;

  // The managed tuttid daemon can restart (crash recovery, forced update
  // relaunch, etc.) and rebinds to a new ephemeral port each time it comes
  // back up. getBackendConfig() is a cheap main-process IPC read (no network
  // I/O), so we re-check it on every call and only rebuild the underlying
  // client when the resolved endpoint actually changed. Caching the client
  // (and therefore its baseUrl) for the lifetime of the renderer would leave
  // every request silently pointed at a dead port after a daemon restart.
  const resolveClient = async (): Promise<TuttidClient> => {
    const config = await runtimeApi.getBackendConfig();
    if (
      !cachedClient ||
      !cachedConfig ||
      !desktopBackendConfigsShareClient(cachedConfig, config)
    ) {
      const configSnapshot = copyDesktopBackendConfig(config);
      cachedConfig = configSnapshot;
      cachedClient = createTuttidClientForDesktopBackend(configSnapshot, {
        async beforeRemoteRetry() {
          const current = await runtimeApi.getBackendConfig();
          if (!desktopBackendConfigsShareClient(configSnapshot, current)) {
            throw new Error(
              "Remote backend configuration changed during REST retry."
            );
          }
        }
      });
    }

    return cachedClient;
  };

  return {
    ...createDesktopTuttidWorkspaceAppMethods(resolveClient),
    async listAgentTargets() {
      return (await resolveClient()).listAgentTargets();
    },
    async startAccountLogin() {
      return (await resolveClient()).startAccountLogin();
    },
    async getAccountLoginStatus(attemptID) {
      return (await resolveClient()).getAccountLoginStatus(attemptID);
    },
    async getAccountUserInfo() {
      return (await resolveClient()).getAccountUserInfo();
    },
    async getAccountProductSummary() {
      return (await resolveClient()).getAccountProductSummary();
    },
    async dismissAccountRegistrationCreditsReward(rewardID) {
      return (await resolveClient()).dismissAccountRegistrationCreditsReward(
        rewardID
      );
    },
    async logoutAccount() {
      return (await resolveClient()).logoutAccount();
    },
    async applyWorkspaceGitPatch(workspaceID, request) {
      return (await resolveClient()).applyWorkspaceGitPatch(
        workspaceID,
        request
      );
    },
    async readWorkspaceGitDiff(workspaceID) {
      return (await resolveClient()).readWorkspaceGitDiff(workspaceID);
    },
    async resolveWorkspaceGitPatchSupport(workspaceID, cwd) {
      return (await resolveClient()).resolveWorkspaceGitPatchSupport(
        workspaceID,
        cwd
      );
    },
    async listCliCapabilities(workspaceID, options) {
      return (await resolveClient()).listCliCapabilities(workspaceID, options);
    },
    async addWorkspaceIssueContextRefs(workspaceID, issueID, request) {
      return (await resolveClient()).addWorkspaceIssueContextRefs(
        workspaceID,
        issueID,
        request
      );
    },
    async addWorkspaceIssueTaskContextRefs(
      workspaceID,
      issueID,
      taskID,
      request
    ) {
      return (await resolveClient()).addWorkspaceIssueTaskContextRefs(
        workspaceID,
        issueID,
        taskID,
        request
      );
    },
    async completeWorkspaceIssueTaskRun(
      workspaceID,
      issueID,
      taskID,
      runID,
      request
    ) {
      return (await resolveClient()).completeWorkspaceIssueTaskRun(
        workspaceID,
        issueID,
        taskID,
        runID,
        request
      );
    },
    async completeWorkspaceIssueRun(workspaceID, issueID, runID, request) {
      return (await resolveClient()).completeWorkspaceIssueRun(
        workspaceID,
        issueID,
        runID,
        request
      );
    },
    async createWorkspaceIssue(workspaceID, request) {
      return (await resolveClient()).createWorkspaceIssue(workspaceID, request);
    },
    async createWorkspaceIssueTopic(workspaceID, request) {
      return (await resolveClient()).createWorkspaceIssueTopic(
        workspaceID,
        request
      );
    },
    async createWorkspaceIssueTask(workspaceID, issueID, request) {
      return (await resolveClient()).createWorkspaceIssueTask(
        workspaceID,
        issueID,
        request
      );
    },
    async createWorkspaceIssueTasks(workspaceID, issueID, request) {
      return (await resolveClient()).createWorkspaceIssueTasks(
        workspaceID,
        issueID,
        request
      );
    },
    async createWorkspaceIssueRun(workspaceID, issueID, request) {
      return (await resolveClient()).createWorkspaceIssueRun(
        workspaceID,
        issueID,
        request
      );
    },
    async createWorkspaceIssueTaskRun(workspaceID, issueID, taskID, request) {
      return (await resolveClient()).createWorkspaceIssueTaskRun(
        workspaceID,
        issueID,
        taskID,
        request
      );
    },
    async createWorkspace(request) {
      return (await resolveClient()).createWorkspace(request);
    },
    async createWorkspaceAgentSession(workspaceID, request, requestOptions) {
      return (await resolveClient()).createWorkspaceAgentSession(
        workspaceID,
        request,
        requestOptions
      );
    },
    async updateWorkspaceAgentSessionVisibility(
      workspaceID,
      agentSessionID,
      request
    ) {
      return (await resolveClient()).updateWorkspaceAgentSessionVisibility(
        workspaceID,
        agentSessionID,
        request
      );
    },
    async createWorkspaceTerminal(workspaceID, request) {
      return (await resolveClient()).createWorkspaceTerminal(
        workspaceID,
        request
      );
    },
    async createWorkspaceFile(workspaceID, path) {
      return (await resolveClient()).createWorkspaceFile(workspaceID, path);
    },
    async readWorkspaceFilePreview(workspaceID, path) {
      return (await resolveClient()).readWorkspaceFilePreview(
        workspaceID,
        path
      );
    },
    async writeWorkspaceFileText(workspaceID, request) {
      return (await resolveClient()).writeWorkspaceFileText(
        workspaceID,
        request
      );
    },
    async createWorkspaceFileDirectory(workspaceID, path) {
      return (await resolveClient()).createWorkspaceFileDirectory(
        workspaceID,
        path
      );
    },
    async deleteWorkspace(workspaceID) {
      return (await resolveClient()).deleteWorkspace(workspaceID);
    },
    async deleteWorkspaceIssue(workspaceID, issueID) {
      return (await resolveClient()).deleteWorkspaceIssue(workspaceID, issueID);
    },
    async deleteWorkspaceIssueTopic(workspaceID, topicID) {
      return (await resolveClient()).deleteWorkspaceIssueTopic(
        workspaceID,
        topicID
      );
    },
    async deleteWorkspaceIssueTask(workspaceID, issueID, taskID) {
      return (await resolveClient()).deleteWorkspaceIssueTask(
        workspaceID,
        issueID,
        taskID
      );
    },
    async deleteWorkspaceFileEntry(workspaceID, request) {
      return (await resolveClient()).deleteWorkspaceFileEntry(
        workspaceID,
        request
      );
    },
    async deleteWorkspaceAgentSession(workspaceID, agentSessionID) {
      return (await resolveClient()).deleteWorkspaceAgentSession(
        workspaceID,
        agentSessionID
      );
    },
    async deleteWorkspaceAgentSessionSection(
      workspaceID,
      request,
      requestOptions
    ) {
      return (await resolveClient()).deleteWorkspaceAgentSessionSection(
        workspaceID,
        request,
        requestOptions
      );
    },
    async updateWorkspaceAgentSessionTitle(
      workspaceID,
      agentSessionID,
      request
    ) {
      return (await resolveClient()).updateWorkspaceAgentSessionTitle(
        workspaceID,
        agentSessionID,
        request
      );
    },
    async clearWorkspaceAgentSessions(workspaceID) {
      return (await resolveClient()).clearWorkspaceAgentSessions(workspaceID);
    },
    async moveWorkspaceFileEntry(workspaceID, request) {
      return (await resolveClient()).moveWorkspaceFileEntry(
        workspaceID,
        request
      );
    },
    async renameWorkspaceFileEntry(workspaceID, request) {
      return (await resolveClient()).renameWorkspaceFileEntry(
        workspaceID,
        request
      );
    },
    async copyWorkspaceFileEntry(workspaceID, request) {
      return (await resolveClient()).copyWorkspaceFileEntry(
        workspaceID,
        request
      );
    },
    async getDesktopPreferences() {
      return (await resolveClient()).getDesktopPreferences();
    },
    async getHealth() {
      return (await resolveClient()).getHealth();
    },
    async getStartupWorkspace() {
      return (await resolveClient()).getStartupWorkspace();
    },
    async getWorkspace(workspaceID) {
      return (await resolveClient()).getWorkspace(workspaceID);
    },
    async getWorkspaceAgentSession(workspaceID, agentSessionID) {
      return (await resolveClient()).getWorkspaceAgentSession(
        workspaceID,
        agentSessionID
      );
    },
    async getAgentProviderComposerOptions(provider, request, requestOptions) {
      return (await resolveClient()).getAgentProviderComposerOptions(
        provider,
        request,
        requestOptions
      );
    },
    async getAgentProviderStatuses(request) {
      return (await resolveClient()).getAgentProviderStatuses(request);
    },
    async probeAgentProvider(provider) {
      return (await resolveClient()).probeAgentProvider(provider);
    },
    async runAgentProviderAction(provider, actionID) {
      return (await resolveClient()).runAgentProviderAction(provider, actionID);
    },
    async getWorkspaceIssueDetail(workspaceID, issueID) {
      return (await resolveClient()).getWorkspaceIssueDetail(
        workspaceID,
        issueID
      );
    },
    async searchWorkspaceIssueReferences(workspaceID, request) {
      return (await resolveClient()).searchWorkspaceIssueReferences(
        workspaceID,
        request
      );
    },
    async getWorkspaceIssueTaskDetail(workspaceID, issueID, taskID) {
      return (await resolveClient()).getWorkspaceIssueTaskDetail(
        workspaceID,
        issueID,
        taskID
      );
    },
    async getWorkspaceIssueTaskRun(workspaceID, issueID, taskID, runID) {
      return (await resolveClient()).getWorkspaceIssueTaskRun(
        workspaceID,
        issueID,
        taskID,
        runID
      );
    },
    async getWorkspaceIssueRun(workspaceID, issueID, runID) {
      return (await resolveClient()).getWorkspaceIssueRun(
        workspaceID,
        issueID,
        runID
      );
    },
    async getWorkspaceTerminal(workspaceID, terminalID) {
      return (await resolveClient()).getWorkspaceTerminal(
        workspaceID,
        terminalID
      );
    },
    async getWorkspaceTerminalSnapshot(workspaceID, terminalID) {
      return (await resolveClient()).getWorkspaceTerminalSnapshot(
        workspaceID,
        terminalID
      );
    },
    async getWorkspaceWorkbench(workspaceID) {
      return (await resolveClient()).getWorkspaceWorkbench(workspaceID);
    },
    async listManagedModelProviders(workspaceID) {
      return (await resolveClient()).listManagedModelProviders(workspaceID);
    },
    async listManagedModelProviderModels(workspaceID, providerID, request) {
      return (await resolveClient()).listManagedModelProviderModels(
        workspaceID,
        providerID,
        request
      );
    },
    async putManagedModelProvider(workspaceID, providerID, request) {
      return (await resolveClient()).putManagedModelProvider(
        workspaceID,
        providerID,
        request
      );
    },
    async deleteManagedModelProvider(workspaceID, providerID) {
      return (await resolveClient()).deleteManagedModelProvider(
        workspaceID,
        providerID
      );
    },
    async testManagedModelProvider(workspaceID, providerID) {
      return (await resolveClient()).testManagedModelProvider(
        workspaceID,
        providerID
      );
    },
    async listWorkspaceAgentSessionMessages(
      workspaceID,
      agentSessionID,
      request
    ) {
      return (await resolveClient()).listWorkspaceAgentSessionMessages(
        workspaceID,
        agentSessionID,
        request
      );
    },
    async listWorkspaceAgentGeneratedFiles(workspaceID, request) {
      return (await resolveClient()).listWorkspaceAgentGeneratedFiles(
        workspaceID,
        request
      );
    },
    async listUserProjects() {
      return (await resolveClient()).listUserProjects();
    },
    async deleteUserProject(request) {
      return (await resolveClient()).deleteUserProject(request);
    },
    async checkUserProjectPath(request) {
      return (await resolveClient()).checkUserProjectPath(request);
    },
    async listWorkspaceIssues(workspaceID, request) {
      return (await resolveClient()).listWorkspaceIssues(workspaceID, request);
    },
    async listWorkspaceIssueTopics(workspaceID) {
      return (await resolveClient()).listWorkspaceIssueTopics(workspaceID);
    },
    async listWorkspaceIssueTaskRuns(workspaceID, issueID, taskID) {
      return (await resolveClient()).listWorkspaceIssueTaskRuns(
        workspaceID,
        issueID,
        taskID
      );
    },
    async listWorkspaceIssueRuns(workspaceID, issueID) {
      return (await resolveClient()).listWorkspaceIssueRuns(
        workspaceID,
        issueID
      );
    },
    async listWorkspaceIssueTasks(workspaceID, issueID, request) {
      return (await resolveClient()).listWorkspaceIssueTasks(
        workspaceID,
        issueID,
        request
      );
    },
    async listWorkspaceFileDirectory(workspaceID, request) {
      return (await resolveClient()).listWorkspaceFileDirectory(
        workspaceID,
        request
      );
    },
    async listWorkspaceRecentFiles(workspaceID, request, requestOptions) {
      return (await resolveClient()).listWorkspaceRecentFiles(
        workspaceID,
        request,
        requestOptions
      );
    },
    async getWorkspaceFileTreeSnapshot(workspaceID, request) {
      return (await resolveClient()).getWorkspaceFileTreeSnapshot(
        workspaceID,
        request
      );
    },
    async listWorkspaces() {
      return (await resolveClient()).listWorkspaces();
    },
    async listWorkspaceTerminals(workspaceID) {
      return (await resolveClient()).listWorkspaceTerminals(workspaceID);
    },
    async listWorkspaceAgentSessions(workspaceID, request, requestOptions) {
      return (await resolveClient()).listWorkspaceAgentSessions(
        workspaceID,
        request,
        requestOptions
      );
    },
    async listWorkspaceAgentSessionSections(
      workspaceID,
      request,
      requestOptions
    ) {
      return (await resolveClient()).listWorkspaceAgentSessionSections(
        workspaceID,
        request,
        requestOptions
      );
    },
    async listWorkspaceAgentSessionSectionPage(
      workspaceID,
      request,
      requestOptions
    ) {
      return (await resolveClient()).listWorkspaceAgentSessionSectionPage(
        workspaceID,
        request,
        requestOptions
      );
    },
    async countWorkspaceAgentSessionSection(
      workspaceID,
      request,
      requestOptions
    ) {
      return (await resolveClient()).countWorkspaceAgentSessionSection(
        workspaceID,
        request,
        requestOptions
      );
    },
    async listWorkspaceAgentPinnedSessionPage(
      workspaceID,
      request,
      requestOptions
    ) {
      return (await resolveClient()).listWorkspaceAgentPinnedSessionPage(
        workspaceID,
        request,
        requestOptions
      );
    },
    async scanWorkspaceExternalAgentSessionImports(workspaceID, request) {
      return (await resolveClient()).scanWorkspaceExternalAgentSessionImports(
        workspaceID,
        request
      );
    },
    async importWorkspaceExternalAgentSessions(workspaceID, request) {
      return (await resolveClient()).importWorkspaceExternalAgentSessions(
        workspaceID,
        request
      );
    },
    async openWorkspace(workspaceID) {
      return (await resolveClient()).openWorkspace(workspaceID);
    },
    async removeWorkspaceIssueContextRef(workspaceID, issueID, contextRefID) {
      return (await resolveClient()).removeWorkspaceIssueContextRef(
        workspaceID,
        issueID,
        contextRefID
      );
    },
    async removeWorkspaceIssueTaskContextRef(
      workspaceID,
      issueID,
      taskID,
      contextRefID
    ) {
      return (await resolveClient()).removeWorkspaceIssueTaskContextRef(
        workspaceID,
        issueID,
        taskID,
        contextRefID
      );
    },
    async preflightUploadWorkspaceFiles(workspaceID, request) {
      return (await resolveClient()).preflightUploadWorkspaceFiles(
        workspaceID,
        request
      );
    },
    async putWorkspaceWorkbench(workspaceID, snapshot) {
      return (await resolveClient()).putWorkspaceWorkbench(
        workspaceID,
        snapshot
      );
    },
    async checkWorkspaceTerminalCloseGuard(workspaceID, terminalID) {
      return (await resolveClient()).checkWorkspaceTerminalCloseGuard(
        workspaceID,
        terminalID
      );
    },
    async resizeWorkspaceTerminal(workspaceID, terminalID, request) {
      return (await resolveClient()).resizeWorkspaceTerminal(
        workspaceID,
        terminalID,
        request
      );
    },
    async cancelWorkspaceAgentSession(workspaceID, agentSessionID) {
      return (await resolveClient()).cancelWorkspaceAgentSession(
        workspaceID,
        agentSessionID
      );
    },
    async cancelWorkspaceAgentSessionWithResult(workspaceID, agentSessionID) {
      return (await resolveClient()).cancelWorkspaceAgentSessionWithResult(
        workspaceID,
        agentSessionID
      );
    },
    async goalControlWorkspaceAgentSession(
      workspaceID,
      agentSessionID,
      request
    ) {
      return (await resolveClient()).goalControlWorkspaceAgentSession(
        workspaceID,
        agentSessionID,
        request
      );
    },
    async sendWorkspaceAgentSessionInput(workspaceID, agentSessionID, request) {
      return (await resolveClient()).sendWorkspaceAgentSessionInput(
        workspaceID,
        agentSessionID,
        request
      );
    },
    async readWorkspaceAgentSessionAttachment(
      workspaceID,
      agentSessionID,
      attachmentID
    ) {
      return (await resolveClient()).readWorkspaceAgentSessionAttachment(
        workspaceID,
        agentSessionID,
        attachmentID
      );
    },
    async listWorkspaceAgentSessionGitBranches(workspaceID, agentSessionID) {
      return (await resolveClient()).listWorkspaceAgentSessionGitBranches(
        workspaceID,
        agentSessionID
      );
    },
    async listWorkspaceGitBranches(workspaceID, workingDirectory) {
      return (await resolveClient()).listWorkspaceGitBranches(
        workspaceID,
        workingDirectory
      );
    },
    async updateWorkspaceAgentSessionSettings(
      workspaceID,
      agentSessionID,
      request
    ) {
      return (await resolveClient()).updateWorkspaceAgentSessionSettings(
        workspaceID,
        agentSessionID,
        request
      );
    },
    async updateWorkspaceAgentSessionPin(workspaceID, agentSessionID, request) {
      return (await resolveClient()).updateWorkspaceAgentSessionPin(
        workspaceID,
        agentSessionID,
        request
      );
    },
    async submitWorkspaceAgentInteractive(
      workspaceID,
      agentSessionID,
      requestID,
      request
    ) {
      return (await resolveClient()).submitWorkspaceAgentInteractive(
        workspaceID,
        agentSessionID,
        requestID,
        request
      );
    },
    async searchWorkspaceFiles(workspaceID, request, requestOptions) {
      return (await resolveClient()).searchWorkspaceFiles(
        workspaceID,
        request,
        requestOptions
      );
    },
    async putDesktopPreferences(request) {
      return (await resolveClient()).putDesktopPreferences(request);
    },
    async updateWorkspaceIssue(workspaceID, issueID, request) {
      return (await resolveClient()).updateWorkspaceIssue(
        workspaceID,
        issueID,
        request
      );
    },
    async updateWorkspaceIssueTopic(workspaceID, topicID, request) {
      return (await resolveClient()).updateWorkspaceIssueTopic(
        workspaceID,
        topicID,
        request
      );
    },
    async updateWorkspaceIssueTask(workspaceID, issueID, taskID, request) {
      return (await resolveClient()).updateWorkspaceIssueTask(
        workspaceID,
        issueID,
        taskID,
        request
      );
    },
    async updateWorkspace(workspaceID, request) {
      return (await resolveClient()).updateWorkspace(workspaceID, request);
    },
    async uploadWorkspaceFiles(workspaceID, request) {
      return (await resolveClient()).uploadWorkspaceFiles(workspaceID, request);
    },
    async terminateWorkspaceTerminal(workspaceID, terminalID) {
      return (await resolveClient()).terminateWorkspaceTerminal(
        workspaceID,
        terminalID
      );
    },
    async trackEvents(events) {
      return (await resolveClient()).trackEvents(events);
    },
    async useUserProject(request) {
      return (await resolveClient()).useUserProject(request);
    }
  };
}

function copyDesktopBackendConfig(
  config: DesktopBackendConfig
): DesktopBackendConfig {
  if (config.mode === "local") {
    return { ...config };
  }
  return {
    ...config,
    capabilities: [...config.capabilities]
  };
}
