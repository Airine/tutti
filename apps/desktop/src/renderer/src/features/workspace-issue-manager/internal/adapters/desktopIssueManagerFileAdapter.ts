import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type {
  IssueManagerFileAdapter,
  IssueManagerFileReference
} from "@tutti-os/workspace-issue-manager/contracts";
import type { DesktopHostFilesApi, DesktopRuntimeApi } from "@preload/types";
import type { DesktopRuntimeMode } from "@shared/contracts/ipc";
import {
  createDesktopWorkspaceFileReferenceAdapter,
  mapDesktopWorkspaceFileReferenceEntry
} from "../../../workspace-file-manager/services/createDesktopWorkspaceFileReferenceAdapter.ts";

export function createDesktopIssueManagerFileAdapter(input: {
  hostFilesApi: DesktopHostFilesApi;
  tuttidClient: TuttidClient;
  openWorkspaceFileManager?: (
    reference: IssueManagerFileReference
  ) => Promise<boolean> | boolean;
  runtimeApi: Pick<DesktopRuntimeApi, "getBackendConfig">;
  runtimeMode: DesktopRuntimeMode;
  workspaceId: string;
}): IssueManagerFileAdapter {
  const { hostFilesApi, tuttidClient } = input;
  const fileReferenceAdapter =
    createDesktopWorkspaceFileReferenceAdapter(input);

  const localOpenAction: Partial<
    Pick<IssueManagerFileAdapter, "openReference">
  > =
    input.runtimeMode === "local"
      ? {
          async openReference(reference: IssueManagerFileReference) {
            const trimmedPath = reference.path.trim();
            if (
              trimmedPath &&
              !isTerminalReferencePath(trimmedPath) &&
              input.openWorkspaceFileManager
            ) {
              const opened = await input.openWorkspaceFileManager({
                ...reference,
                path: trimmedPath
              });
              if (opened) {
                return;
              }
            }

            if (isLocalAbsolutePath(trimmedPath)) {
              await hostFilesApi.openTerminalLink({
                path: trimmedPath,
                workspaceID: input.workspaceId
              });
              return;
            }

            await fileReferenceAdapter.openReference?.(reference);
          }
        }
      : {};

  return {
    ...fileReferenceAdapter,
    ...localOpenAction,
    async requestUpload({ mode, targetDirectoryPath, workspaceId }) {
      if ((await input.runtimeApi.getBackendConfig()).mode === "remote") {
        return [];
      }
      const sourcePaths =
        mode === "folder"
          ? await pickDirectoryPaths(hostFilesApi)
          : await hostFilesApi.selectUploadFiles();
      if (sourcePaths.length === 0) {
        return [];
      }

      const preflight = await tuttidClient.preflightUploadWorkspaceFiles(
        workspaceId,
        {
          sourcePaths,
          targetDirectoryPath
        }
      );
      if (
        preflight.conflicts.some(
          (conflict) => conflict.kind === "type_mismatch"
        )
      ) {
        throw new Error("issue_manager.upload_type_conflict");
      }

      const response = await tuttidClient.uploadWorkspaceFiles(workspaceId, {
        overwrite: preflight.conflicts.length > 0 ? true : undefined,
        sourcePaths,
        targetDirectoryPath
      });
      return response.entries.map((entry) =>
        mapDesktopWorkspaceFileReferenceEntry(entry)
      );
    }
  };
}

async function pickDirectoryPaths(
  hostFilesApi: DesktopHostFilesApi
): Promise<string[]> {
  const selection = await hostFilesApi.selectDirectory();
  return selection ? [selection] : [];
}

function isTerminalReferencePath(path: string): boolean {
  return path === "~" || path.startsWith("~/");
}

function isLocalAbsolutePath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  const isWorkspaceLogicalPath =
    normalized === "/workspace" || normalized.startsWith("/workspace/");
  return (
    !isWorkspaceLogicalPath &&
    (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized))
  );
}
