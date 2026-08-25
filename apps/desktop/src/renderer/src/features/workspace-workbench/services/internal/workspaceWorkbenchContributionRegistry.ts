import type { WorkbenchContribution } from "@tutti-os/workbench-surface";
import type {
  DesktopWorkbenchContribution,
  DesktopWorkbenchContributionContext,
  DesktopWorkbenchContributionFactory
} from "./workspaceWorkbenchContributionFactory";
import { isWorkspaceWorkbenchContributionEnabled } from "../workspaceWorkbenchRuntimeAccess.ts";

export interface WorkspaceWorkbenchContributionRegistryResult {
  contributions: WorkbenchContribution[];
  dispose(): void;
}

export function createWorkspaceWorkbenchContributionRegistryResult(input: {
  context: DesktopWorkbenchContributionContext;
  factories: readonly DesktopWorkbenchContributionFactory[];
}): WorkspaceWorkbenchContributionRegistryResult {
  const results = [...input.factories]
    .sort(compareDesktopWorkbenchContributionFactories)
    .filter((factory) =>
      isWorkspaceWorkbenchContributionEnabled(
        input.context,
        factory.requiredRemoteCapability
      )
    )
    .map((factory) => factory.create(input.context))
    .filter((result): result is DesktopWorkbenchContribution =>
      Boolean(result)
    );
  let disposed = false;

  return {
    contributions: results,
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      for (const contribution of [...results].reverse()) {
        try {
          contribution.dispose?.();
        } catch {
          // One faulty contribution must not keep later resources alive.
        }
      }
    }
  };
}

function compareDesktopWorkbenchContributionFactories(
  left: DesktopWorkbenchContributionFactory,
  right: DesktopWorkbenchContributionFactory
): number {
  return left.order - right.order || left.id.localeCompare(right.id);
}
