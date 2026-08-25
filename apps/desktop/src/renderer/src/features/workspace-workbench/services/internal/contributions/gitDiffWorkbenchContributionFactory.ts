import { createElement } from "react";
import { FileCodeIcon } from "@tutti-os/ui-system/icons";
import type { DesktopWorkbenchContributionFactory } from "../workspaceWorkbenchContributionFactory";
import { createDesktopRemoteGitDiffReader } from "../../desktopRemoteGitDiffReader.ts";
import { createWorkspaceGitDiffController } from "../../workspaceGitDiffController.ts";
import {
  createWorkspaceGitDiffContribution,
  isWorkspaceGitDiffContributionEnabled
} from "../workspaceGitDiffContribution.ts";
import { WorkspaceWorkbenchTrafficLights } from "../../../ui/WorkspaceWorkbenchTrafficLights.ts";

export const gitDiffWorkbenchContributionFactory: DesktopWorkbenchContributionFactory =
  {
    id: "workspace-git-diff",
    order: 34,
    requiredRemoteCapability: "git",
    create(context) {
      if (!isWorkspaceGitDiffContributionEnabled(context)) {
        return null;
      }
      return createWorkspaceGitDiffContribution({
        controller: createWorkspaceGitDiffController({
          reader: createDesktopRemoteGitDiffReader({
            remoteCapabilities: context.remoteCapabilities,
            runtimeMode: context.runtimeMode,
            tuttidClient: context.tuttidClient,
            workspaceId: context.workspaceId
          })
        }),
        icon: createElement(FileCodeIcon, {
          "aria-hidden": true,
          className: "h-6 w-6"
        }),
        i18n: context.i18n,
        renderTrafficLights: (headerContext) =>
          createElement(WorkspaceWorkbenchTrafficLights, {
            className: "nodrag",
            displayMode: headerContext.displayMode,
            i18n: context.i18n,
            windowActions: headerContext.windowActions
          })
      });
    }
  };
