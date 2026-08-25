import type { TuttidClient } from "@tutti-os/client-tuttid-ts";

type DesktopTuttidClientResolver = () => Promise<TuttidClient>;

type DesktopTuttidWorkspaceAppMethods = Pick<
  TuttidClient,
  | "cancelWorkspaceAppFactoryJob"
  | "cancelWorkspaceAppUpload"
  | "completeWorkspaceAppUpload"
  | "createWorkspaceAppFactoryJob"
  | "deleteWorkspaceApp"
  | "deleteWorkspaceAppFactoryJob"
  | "exportWorkspaceApp"
  | "fixWorkspaceAppFactoryJob"
  | "getWorkspaceAppFactoryAgentTargetComposerOptions"
  | "getWorkspaceAppFactoryJob"
  | "importWorkspaceApp"
  | "installWorkspaceApp"
  | "launchWorkspaceApp"
  | "listWorkspaceAppFactoryJobs"
  | "listWorkspaceAppMentionCandidates"
  | "listWorkspaceAppReferences"
  | "listWorkspaceApps"
  | "loadLocalWorkspaceApp"
  | "prepareWorkspaceAppFactoryJobModification"
  | "prepareWorkspaceAppUpload"
  | "publishWorkspaceAppFactoryJob"
  | "refreshWorkspaceAppCatalog"
  | "reloadLocalWorkspaceApp"
  | "replaceWorkspaceAppIcon"
  | "retryWorkspaceApp"
  | "retryWorkspaceAppFactoryJobValidation"
  | "rollbackWorkspaceApp"
  | "searchWorkspaceAppReferences"
  | "startEnabledWorkspaceApps"
  | "stopAllWorkspaceApps"
  | "uninstallWorkspaceApp"
>;

export function createDesktopTuttidWorkspaceAppMethods(
  resolveClient: DesktopTuttidClientResolver
): DesktopTuttidWorkspaceAppMethods {
  return {
    async cancelWorkspaceAppFactoryJob(workspaceID, jobID) {
      return (await resolveClient()).cancelWorkspaceAppFactoryJob(
        workspaceID,
        jobID
      );
    },
    async cancelWorkspaceAppUpload(workspaceID, appID, uploadID) {
      return (await resolveClient()).cancelWorkspaceAppUpload(
        workspaceID,
        appID,
        uploadID
      );
    },
    async completeWorkspaceAppUpload(workspaceID, appID, uploadID) {
      return (await resolveClient()).completeWorkspaceAppUpload(
        workspaceID,
        appID,
        uploadID
      );
    },
    async createWorkspaceAppFactoryJob(workspaceID, request) {
      return (await resolveClient()).createWorkspaceAppFactoryJob(
        workspaceID,
        request
      );
    },
    async deleteWorkspaceApp(workspaceID, appID) {
      return (await resolveClient()).deleteWorkspaceApp(workspaceID, appID);
    },
    async deleteWorkspaceAppFactoryJob(workspaceID, jobID) {
      return (await resolveClient()).deleteWorkspaceAppFactoryJob(
        workspaceID,
        jobID
      );
    },
    async exportWorkspaceApp(workspaceID, appID, request) {
      return (await resolveClient()).exportWorkspaceApp(
        workspaceID,
        appID,
        request
      );
    },
    async fixWorkspaceAppFactoryJob(workspaceID, jobID, request) {
      return (await resolveClient()).fixWorkspaceAppFactoryJob(
        workspaceID,
        jobID,
        request
      );
    },
    async getWorkspaceAppFactoryAgentTargetComposerOptions(
      workspaceID,
      agentTargetID,
      request
    ) {
      return (
        await resolveClient()
      ).getWorkspaceAppFactoryAgentTargetComposerOptions(
        workspaceID,
        agentTargetID,
        request
      );
    },
    async getWorkspaceAppFactoryJob(workspaceID, jobID) {
      return (await resolveClient()).getWorkspaceAppFactoryJob(
        workspaceID,
        jobID
      );
    },
    async importWorkspaceApp(workspaceID, request) {
      return (await resolveClient()).importWorkspaceApp(workspaceID, request);
    },
    async installWorkspaceApp(workspaceID, appID, request) {
      return (await resolveClient()).installWorkspaceApp(
        workspaceID,
        appID,
        request
      );
    },
    async launchWorkspaceApp(workspaceID, appID) {
      return (await resolveClient()).launchWorkspaceApp(workspaceID, appID);
    },
    async listWorkspaceAppFactoryJobs(workspaceID) {
      return (await resolveClient()).listWorkspaceAppFactoryJobs(workspaceID);
    },
    async listWorkspaceAppMentionCandidates(workspaceID) {
      return (await resolveClient()).listWorkspaceAppMentionCandidates(
        workspaceID
      );
    },
    async listWorkspaceAppReferences(workspaceID, appID, request) {
      return (await resolveClient()).listWorkspaceAppReferences(
        workspaceID,
        appID,
        request
      );
    },
    async listWorkspaceApps(workspaceID) {
      return (await resolveClient()).listWorkspaceApps(workspaceID);
    },
    async loadLocalWorkspaceApp(workspaceID, request) {
      return (await resolveClient()).loadLocalWorkspaceApp(
        workspaceID,
        request
      );
    },
    async prepareWorkspaceAppFactoryJobModification(workspaceID, jobID) {
      return (await resolveClient()).prepareWorkspaceAppFactoryJobModification(
        workspaceID,
        jobID
      );
    },
    async prepareWorkspaceAppUpload(workspaceID, appID, request) {
      return (await resolveClient()).prepareWorkspaceAppUpload(
        workspaceID,
        appID,
        request
      );
    },
    async publishWorkspaceAppFactoryJob(workspaceID, jobID) {
      return (await resolveClient()).publishWorkspaceAppFactoryJob(
        workspaceID,
        jobID
      );
    },
    async refreshWorkspaceAppCatalog(workspaceID) {
      return (await resolveClient()).refreshWorkspaceAppCatalog(workspaceID);
    },
    async reloadLocalWorkspaceApp(workspaceID, appID, request) {
      return (await resolveClient()).reloadLocalWorkspaceApp(
        workspaceID,
        appID,
        request
      );
    },
    async replaceWorkspaceAppIcon(workspaceID, appID, request) {
      return (await resolveClient()).replaceWorkspaceAppIcon(
        workspaceID,
        appID,
        request
      );
    },
    async retryWorkspaceApp(workspaceID, appID) {
      return (await resolveClient()).retryWorkspaceApp(workspaceID, appID);
    },
    async retryWorkspaceAppFactoryJobValidation(workspaceID, jobID) {
      return (await resolveClient()).retryWorkspaceAppFactoryJobValidation(
        workspaceID,
        jobID
      );
    },
    async rollbackWorkspaceApp(workspaceID, appID, request) {
      return (await resolveClient()).rollbackWorkspaceApp(
        workspaceID,
        appID,
        request
      );
    },
    async searchWorkspaceAppReferences(workspaceID, appID, request) {
      return (await resolveClient()).searchWorkspaceAppReferences(
        workspaceID,
        appID,
        request
      );
    },
    async startEnabledWorkspaceApps(workspaceID) {
      return (await resolveClient()).startEnabledWorkspaceApps(workspaceID);
    },
    async stopAllWorkspaceApps(workspaceID) {
      return (await resolveClient()).stopAllWorkspaceApps(workspaceID);
    },
    async uninstallWorkspaceApp(workspaceID, appID) {
      return (await resolveClient()).uninstallWorkspaceApp(workspaceID, appID);
    }
  };
}
