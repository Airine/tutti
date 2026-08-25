import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { PerfMonitorVitePlugin } from "@tutti-os/rrt-plugin-vite";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import type { PluginOption } from "vite";

const aliases = {
  "@app/renderer": resolve("../../packages/agent/gui/app/renderer"),
  "@contexts": resolve("../../packages/agent/gui/contexts"),
  "@main": resolve("src/main"),
  "@tutti-os/workspace-file-manager/services": resolve(
    "../../packages/workspace/file-manager/src/services/index.ts"
  ),
  "@tutti-os/workspace-file-manager/i18n": resolve(
    "../../packages/workspace/file-manager/src/i18n/index.ts"
  ),
  "@tutti-os/workspace-file-manager": resolve(
    "../../packages/workspace/file-manager/src/index.ts"
  ),
  "@tutti-os/workspace-external-core/contracts": resolve(
    "../../packages/workspace/external-core/src/contracts/index.ts"
  ),
  "@tutti-os/workspace-external-core/core": resolve(
    "../../packages/workspace/external-core/src/core/index.ts"
  ),
  "@tutti-os/workspace-external-core": resolve(
    "../../packages/workspace/external-core/src/index.ts"
  ),
  "@preload": resolve("src/preload"),
  "@renderer": resolve("src/renderer/src"),
  "@shared/contracts/dto": resolve(
    "../../packages/agent/gui/shared/contracts/dto"
  ),
  "@shared/errors/appError": resolve(
    "../../packages/agent/gui/shared/errors/appError.ts"
  ),
  "@shared/featureFlags": resolve(
    "../../packages/agent/gui/shared/featureFlags"
  ),
  "@shared/types": resolve("../../packages/agent/gui/shared/types"),
  "@shared/utils": resolve("../../packages/agent/gui/shared/utils"),
  "@shared": resolve("src/shared")
};

const externalizeRuntimeDeps = externalizeDepsPlugin({
  exclude: [
    "@tutti-os/client-tuttid-ts",
    "@tutti-os/browser-node",
    "@tutti-os/event-protocol",
    "@tutti-os/event-stream-core",
    "@tutti-os/sandbox-assignment-contracts",
    "@tutti-os/agent-gui",
    "@tutti-os/ui-i18n-runtime",
    "@tutti-os/ui-system",
    "@tutti-os/workspace-file-manager",
    "@tutti-os/workspace-external-core",
    "@tutti-os/workspace-file-preview",
    "ws"
  ]
});

const bundledWsDefines = {
  "process.env.WS_NO_BUFFER_UTIL": '"true"',
  "process.env.WS_NO_UTF_8_VALIDATE": '"true"'
};

const devServer = {
  host: "127.0.0.1",
  hmr: {
    host: "127.0.0.1"
  }
};

function envFlagEnabled(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/iu.test(value?.trim() ?? "");
}

const perfMonitorEnabled = envFlagEnabled(
  process.env.TUTTI_ENABLE_PERF_MONITOR
);
const enterpriseRemoteClientSmokeBuild = envFlagEnabled(
  process.env.TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT_SMOKE
);
const enterpriseRemoteClientProductBuild = envFlagEnabled(
  process.env.TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT
);
if (enterpriseRemoteClientSmokeBuild && enterpriseRemoteClientProductBuild) {
  throw new Error(
    "Enterprise Remote product and client-smoke builds are mutually exclusive."
  );
}
const enterpriseProductModulePath = resolveEnterpriseProductModulePath(
  enterpriseRemoteClientProductBuild,
  process.env.TUTTI_ENTERPRISE_PRODUCT_MODULE,
  process.env.TUTTI_ENTERPRISE_PRODUCT_MODULE_SHA256
);
const enterpriseRemoteClientSmokeOutputRoot = resolve(
  "../../.tmp/enterprise-remote-client-smoke/app/out-enterprise"
);
const enterpriseRemoteClientProductOutputRoot = resolve("out-enterprise");

function resolveEnterpriseProductModulePath(
  productBuild: boolean,
  value: string | undefined,
  expectedSha256: string | undefined
): string | null {
  if (!productBuild) {
    if (value !== undefined || expectedSha256 !== undefined) {
      throw new Error(
        "Enterprise product-module inputs are valid only for an Enterprise Remote product build."
      );
    }
    return null;
  }
  const normalized = value?.trim() ?? "";
  if (
    !value ||
    normalized !== value ||
    !isAbsolute(normalized) ||
    !/\.(?:[cm]?[jt]s)$/u.test(normalized)
  ) {
    throw new Error(
      "Enterprise Remote product builds require an absolute TypeScript or JavaScript product module path."
    );
  }
  let realPath: string;
  try {
    const details = lstatSync(normalized);
    if (!details.isFile() || details.isSymbolicLink() || details.size === 0) {
      throw new Error("invalid product module");
    }
    realPath = realpathSync(normalized);
  } catch {
    throw new Error(
      "Enterprise Remote product builds require a regular non-empty product module."
    );
  }
  verifyEnterpriseProductModuleDigest(realPath, expectedSha256);
  return realPath;
}

function verifyEnterpriseProductModuleDigest(
  path: string,
  expectedSha256: string | undefined
): void {
  if (expectedSha256 === undefined) {
    return;
  }
  const normalized = expectedSha256.trim().toLowerCase();
  if (normalized !== expectedSha256 || !/^[a-f0-9]{64}$/u.test(normalized)) {
    throw new Error(
      "Enterprise product module SHA-256 must be a lowercase 64-character digest."
    );
  }
  const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (actual !== normalized) {
    throw new Error("Enterprise product module SHA-256 does not match.");
  }
}

function createPerfMonitorPlugin(): PluginOption {
  return PerfMonitorVitePlugin({
    separate: true,
    diffMode: "lite",
    updateTrace: true,
    commitTrace: true
  });
}

const webkitBackdropFilterPattern =
  /^([ \t]*)-webkit-backdrop-filter:\s*([^;]+);(?!\n[ \t]*backdrop-filter:)/gm;

function preserveUnprefixedBackdropFilter(css: string): string {
  return css.replace(webkitBackdropFilterPattern, "$&\n$1backdrop-filter: $2;");
}

function preserveUnprefixedBackdropFilterPlugin(): PluginOption {
  return {
    name: "preserve-unprefixed-backdrop-filter",
    enforce: "post",
    generateBundle(_options, bundle): void {
      for (const asset of Object.values(bundle)) {
        if (asset.type !== "asset" || !asset.fileName.endsWith(".css")) {
          continue;
        }

        const source =
          typeof asset.source === "string"
            ? asset.source
            : Buffer.from(asset.source).toString("utf8");
        asset.source = preserveUnprefixedBackdropFilter(source);
      }
    }
  };
}

const selfContainedPreloadEntryFileNames = new Set([
  "browser-node-guest.cjs",
  "remote.cjs",
  "remote-preview.cjs",
  "workspace-app.cjs"
]);

const relativeChunkRequirePattern = /require\(["']\.\/[^"']+["']\)/;

function enforceSelfContainedPreloadsPlugin(): PluginOption {
  return {
    name: "enforce-self-contained-guest-preloads",
    generateBundle(_options, bundle): void {
      for (const item of Object.values(bundle)) {
        if (
          item.type !== "chunk" ||
          !item.isEntry ||
          !selfContainedPreloadEntryFileNames.has(item.fileName)
        ) {
          continue;
        }
        if (relativeChunkRequirePattern.test(item.code)) {
          this.error(
            `${item.fileName} must be self-contained; sandboxed and guest preload entries cannot require Rollup shared chunks.`
          );
        }
      }
    }
  };
}

function enforceEnterpriseRemoteMainBundlePlugin(): PluginOption {
  const forbiddenRuntimeImports = new Set([
    "child_process",
    "node:child_process"
  ]);
  const forbiddenModules = new Set([
    "agentProviderUsageProbe.ts",
    "appUpdateAnalytics.ts",
    "cli/cliInstaller.ts",
    "desktopDaemonRuntime.ts",
    "desktopHostServices.ts",
    "developerLogsDesktop.ts",
    "host/desktopFileDialogAccess.ts",
    "host/openWithApplications.ts",
    "host/workspaceAppFolderAccess.ts",
    "host/workspaceFileIconCacheStore.ts",
    "host/workspaceFileIconProtocol.ts",
    "ipc/browser.ts",
    "ipc/computerUse.ts",
    "ipc/developer.ts",
    "ipc/dockPreviewCache.ts",
    "ipc/host.ts",
    "ipc/hostFiles.ts",
    "ipc/hostNotifications.ts",
    "ipc/hostWindow.ts",
    "ipc/register.ts",
    "ipc/wallpaper.ts",
    "ipc/workspaceAppContext.ts",
    "update/appUpdateService.ts",
    "windows/perfMonitorDevToolsWindow.ts",
    "windows/workspaceWindowLocalGuests.ts"
  ]);
  return {
    name: "enforce-enterprise-remote-main-bundle",
    generateBundle(_options, bundle): void {
      for (const item of Object.values(bundle)) {
        if (item.type !== "chunk") {
          continue;
        }
        const forbiddenModule = Object.keys(item.modules).find((id) =>
          [...forbiddenModules].some((path) => id.endsWith(`/${path}`))
        );
        if (forbiddenModule) {
          const moduleInfo = this.getModuleInfo(forbiddenModule);
          this.error(
            `Enterprise Remote main must not bundle Local privileged module ${forbiddenModule}; importers=${moduleInfo?.importers.join(",") ?? ""}; dynamicImporters=${moduleInfo?.dynamicImporters.join(",") ?? ""}.`
          );
        }
        const childProcessImporters = Object.keys(item.modules).filter((id) => {
          const moduleInfo = this.getModuleInfo(id);
          return [
            ...(moduleInfo?.importedIds ?? []),
            ...(moduleInfo?.dynamicallyImportedIds ?? [])
          ].some((specifier) => forbiddenRuntimeImports.has(specifier));
        });
        const emittedChildProcessImports = [
          ...item.imports,
          ...item.dynamicImports
        ].filter((specifier) => forbiddenRuntimeImports.has(specifier));
        if (
          childProcessImporters.length > 0 ||
          emittedChildProcessImports.length > 0
        ) {
          this.error(
            `Enterprise Remote main must not import the local child-process runtime; imports=${emittedChildProcessImports.join(",")}; importers=${childProcessImporters.join(",")}.`
          );
        }
      }
    }
  };
}

const mainAliases = enterpriseProductModulePath
  ? {
      ...aliases,
      "@tutti-os/enterprise-desktop-product": enterpriseProductModulePath
    }
  : aliases;

const mainDefines = {
  ...bundledWsDefines,
  __TUTTI_ENTERPRISE_REMOTE_BUILD__: JSON.stringify(
    enterpriseRemoteClientProductBuild || enterpriseRemoteClientSmokeBuild
  )
};

export default defineConfig({
  main: {
    ...(enterpriseRemoteClientProductBuild
      ? {
          build: {
            emptyOutDir: true,
            outDir: resolve(enterpriseRemoteClientProductOutputRoot, "main"),
            rollupOptions: {
              input: {
                index: resolve("src/main/enterprise/productMain.ts")
              }
            }
          }
        }
      : enterpriseRemoteClientSmokeBuild
        ? {
            build: {
              emptyOutDir: true,
              outDir: resolve(enterpriseRemoteClientSmokeOutputRoot, "main"),
              rollupOptions: {
                input: {
                  index: resolve("test/enterpriseRemoteClientSmoke.main.ts")
                }
              }
            }
          }
        : {}),
    define: mainDefines,
    plugins: [
      externalizeRuntimeDeps,
      ...(enterpriseRemoteClientProductBuild || enterpriseRemoteClientSmokeBuild
        ? [enforceEnterpriseRemoteMainBundlePlugin()]
        : [])
    ],
    resolve: {
      alias: mainAliases
    }
  },
  preload: {
    build: {
      ...(enterpriseRemoteClientProductBuild
        ? {
            emptyOutDir: true,
            outDir: resolve(enterpriseRemoteClientProductOutputRoot, "preload")
          }
        : enterpriseRemoteClientSmokeBuild
          ? {
              emptyOutDir: true,
              outDir: resolve(enterpriseRemoteClientSmokeOutputRoot, "preload")
            }
          : {}),
      rollupOptions: {
        input: enterpriseRemoteClientProductBuild
          ? {
              remote: resolve("src/preload/remote.ts"),
              "remote-preview": resolve("src/preload/remotePreview.ts")
            }
          : {
              "browser-node-guest": resolve(
                "src/preload/entries/browserNodeGuest.ts"
              ),
              index: resolve("src/preload/index.ts"),
              remote: resolve("src/preload/remote.ts"),
              "remote-preview": resolve("src/preload/remotePreview.ts"),
              "workspace-app": resolve("src/preload/entries/workspaceApp.ts")
            },
        output: {
          chunkFileNames: "[name]-[hash].cjs",
          entryFileNames: "[name].cjs",
          format: "cjs"
        }
      }
    },
    define: bundledWsDefines,
    plugins: [externalizeRuntimeDeps, enforceSelfContainedPreloadsPlugin()],
    resolve: {
      alias: aliases
    }
  },
  renderer: {
    ...(enterpriseRemoteClientProductBuild
      ? {
          build: {
            emptyOutDir: true,
            outDir: resolve(enterpriseRemoteClientProductOutputRoot, "renderer")
          }
        }
      : enterpriseRemoteClientSmokeBuild
        ? {
            build: {
              emptyOutDir: true,
              outDir: resolve(enterpriseRemoteClientSmokeOutputRoot, "renderer")
            }
          }
        : {}),
    server: devServer,
    plugins: [
      react({
        babel: {
          plugins: [
            [
              "babel-plugin-react-compiler",
              {
                compilationMode: "infer",
                panicThreshold: "none"
              }
            ]
          ]
        }
      }),
      tailwindcss(),
      preserveUnprefixedBackdropFilterPlugin(),
      ...(perfMonitorEnabled ? [createPerfMonitorPlugin()] : [])
    ],
    resolve: {
      alias: aliases
    }
  }
});
