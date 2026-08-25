import { join } from "node:path";

declare const __TUTTI_ENTERPRISE_REMOTE_BUILD__: boolean | undefined;

export function resolvePackagedDesktopRendererRootPath(
  appPath: string,
  enterpriseRemoteBuild = isEnterpriseRemoteDesktopBuild()
): string {
  return join(
    appPath,
    enterpriseRemoteBuild ? "out-enterprise" : "out",
    "renderer"
  );
}

export function resolvePackagedDesktopRendererIndexPath(
  appPath: string,
  enterpriseRemoteBuild = isEnterpriseRemoteDesktopBuild()
): string {
  return join(
    resolvePackagedDesktopRendererRootPath(appPath, enterpriseRemoteBuild),
    "index.html"
  );
}

function isEnterpriseRemoteDesktopBuild(): boolean {
  return (
    typeof __TUTTI_ENTERPRISE_REMOTE_BUILD__ !== "undefined" &&
    __TUTTI_ENTERPRISE_REMOTE_BUILD__
  );
}
