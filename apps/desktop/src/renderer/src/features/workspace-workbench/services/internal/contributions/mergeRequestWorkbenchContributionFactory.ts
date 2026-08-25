import { createElement } from "react";
import type { DesktopWorkbenchContributionFactory } from "../workspaceWorkbenchContributionFactory";
import { createDesktopRemoteMergeRequestService } from "../../desktopRemoteMergeRequestStatus.ts";
import { createWorkspaceMergeRequestController } from "../../workspaceMergeRequestController.ts";
import { createWorkspaceMergeRequestContribution } from "../workspaceMergeRequestContribution.ts";
import { WorkspaceWorkbenchTrafficLights } from "../../../ui/WorkspaceWorkbenchTrafficLights.ts";

export const mergeRequestWorkbenchContributionFactory: DesktopWorkbenchContributionFactory =
  {
    id: "workspace-merge-request",
    order: 35,
    requiredRemoteCapability: "merge-request",
    create(context) {
      if (context.runtimeMode !== "remote") {
        return null;
      }
      return createWorkspaceMergeRequestContribution({
        controller: createWorkspaceMergeRequestController({
          service: createDesktopRemoteMergeRequestService({
            assignmentId: context.workspaceId,
            remoteCapabilities: context.remoteCapabilities,
            runtimeApi: context.runtimeApi,
            runtimeMode: context.runtimeMode
          })
        }),
        icon: createElement(
          "span",
          {
            "aria-hidden": true,
            className:
              "flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent-primary)] text-[11px] font-semibold text-white"
          },
          "MR"
        ),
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
