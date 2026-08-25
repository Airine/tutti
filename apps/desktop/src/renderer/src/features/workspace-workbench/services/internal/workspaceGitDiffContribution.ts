import { createElement, lazy, Suspense, type ReactNode } from "react";
import type {
  WorkbenchFrame,
  WorkbenchHostNodeHeaderContext
} from "@tutti-os/workbench-surface";
import {
  workspaceWorkbenchDesktopI18nKeys,
  type WorkspaceWorkbenchDesktopI18nRuntime
} from "../../../../../../shared/i18n/index.ts";
import type {
  DesktopRuntimeMode,
  RemoteDesktopCapability
} from "../../../../../../shared/contracts/runtime.ts";
import type { WorkspaceGitDiffController } from "../workspaceGitDiffController.ts";
import type { DesktopWorkbenchContribution } from "./workspaceWorkbenchContributionFactory.ts";

export const workspaceGitDiffNodeID = "workspace-git-diff";

const workspaceGitDiffNodeFrame: WorkbenchFrame = {
  height: 620,
  width: 900,
  x: 180,
  y: 100
};

const WorkspaceGitDiffNodeBody = lazy(async () => {
  const module = await import("../../ui/WorkspaceGitDiffNodeBody.tsx");
  return { default: module.WorkspaceGitDiffNodeBody };
});

export function isWorkspaceGitDiffContributionEnabled(input: {
  remoteCapabilities: readonly RemoteDesktopCapability[];
  runtimeMode: DesktopRuntimeMode;
}): boolean {
  return (
    input.runtimeMode === "remote" && input.remoteCapabilities.includes("git")
  );
}

export function createWorkspaceGitDiffContribution(input: {
  controller: WorkspaceGitDiffController;
  icon: ReactNode;
  i18n: WorkspaceWorkbenchDesktopI18nRuntime;
  renderTrafficLights: (
    context: Pick<
      WorkbenchHostNodeHeaderContext,
      "displayMode" | "windowActions"
    >
  ) => ReactNode;
}): DesktopWorkbenchContribution {
  const title = input.i18n.t(workspaceWorkbenchDesktopI18nKeys.nodes.gitDiff);
  return {
    dispose: () => input.controller.dispose(),
    dockEntries: [
      {
        icon: input.icon,
        id: workspaceGitDiffNodeID,
        label: title,
        launchBehavior: "enabled",
        matchNode: (node) => node.data.typeId === workspaceGitDiffNodeID,
        order: 34,
        sectionId: "apps",
        typeId: workspaceGitDiffNodeID,
        visibility: "always"
      }
    ],
    id: workspaceGitDiffNodeID,
    nodes: [
      {
        frame: workspaceGitDiffNodeFrame,
        instance: { mode: "single" },
        renderBody: () =>
          createElement(
            Suspense,
            {
              fallback: createElement(
                "div",
                {
                  className:
                    "flex h-full items-center justify-center p-8 text-sm text-[var(--text-secondary)]"
                },
                input.i18n.t(workspaceWorkbenchDesktopI18nKeys.gitDiff.loading)
              )
            },
            createElement(WorkspaceGitDiffNodeBody, {
              controller: input.controller,
              i18n: input.i18n
            })
          ),
        renderHeader: (context) =>
          createElement(
            "div",
            {
              className:
                "flex h-full min-h-0 items-center gap-3 bg-[var(--background-panel)] px-3 pl-4"
            },
            input.renderTrafficLights(context),
            createElement(
              "div",
              {
                className:
                  "min-w-0 flex-1 truncate text-sm font-medium text-[var(--text-primary)]"
              },
              title
            )
          ),
        title,
        typeId: workspaceGitDiffNodeID,
        window: {
          closable: true,
          defaultOpen: false,
          minimizedDock: { kind: "snapshot" },
          minimizable: true,
          surfaceLayer: "dialog-popover"
        }
      }
    ],
    onLaunchRequest: (request) => {
      if (request.typeId !== workspaceGitDiffNodeID) {
        return null;
      }
      return {
        defaultFrame: workspaceGitDiffNodeFrame,
        dockEntryId: workspaceGitDiffNodeID,
        framePolicy: "cascade",
        instanceId: workspaceGitDiffNodeID,
        title,
        typeId: workspaceGitDiffNodeID
      };
    }
  };
}
