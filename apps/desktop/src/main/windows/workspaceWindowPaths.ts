import { resolvePackagedDesktopRendererIndexPath } from "../desktopRendererOutput.ts";

export function resolvePackagedWorkspaceRendererIndexPath(
  appPath: string,
  enterpriseRemoteBuild?: boolean
): string {
  return resolvePackagedDesktopRendererIndexPath(
    appPath,
    enterpriseRemoteBuild
  );
}
