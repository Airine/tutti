#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptDirectory, "..", "..", "..");
const desktopDirectory = resolve(workspaceRoot, "apps", "desktop");
const productModulePath = resolve(
  scriptDirectory,
  "enterpriseProductModule.ts"
);
const outputDirectory = resolve(desktopDirectory, "out-enterprise");
const runtimeRoot = resolve(
  workspaceRoot,
  ".tmp",
  "enterprise-remote-live-client"
);
const appDirectory = resolve(runtimeRoot, "app");

async function main() {
  const arguments_ = new Set(process.argv.slice(2));
  const allowedArguments = new Set(["--skip-build", "--skip-backend-smoke"]);
  for (const argument of arguments_) {
    if (!allowedArguments.has(argument)) {
      throw new Error(`Unknown local-client argument: ${argument}`);
    }
  }

  if (!arguments_.has("--skip-backend-smoke")) {
    await run(process.execPath, [
      resolve(
        workspaceRoot,
        "tools",
        "docker-simulations",
        "scripts",
        "remote-client-live-smoke.mjs"
      )
    ]);
  }
  if (!arguments_.has("--skip-build")) {
    const productModuleDigest = createHash("sha256")
      .update(await readFile(productModulePath))
      .digest("hex");
    await run("pnpm", ["--filter", "@tutti-os/desktop", "build"], {
      ...selectEnvironment(),
      TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT: "1",
      TUTTI_ENTERPRISE_PRODUCT_MODULE: productModulePath,
      TUTTI_ENTERPRISE_PRODUCT_MODULE_SHA256: productModuleDigest
    });
  }

  await requireFile(resolve(outputDirectory, "main", "index.js"));
  await requireFile(resolve(outputDirectory, "preload", "remote.cjs"));
  await requireFile(resolve(outputDirectory, "renderer", "index.html"));
  await prepareRuntimeApp();

  const requireFromDesktop = createRequire(
    resolve(desktopDirectory, "package.json")
  );
  const electronPath = requireFromDesktop("electron");
  if (typeof electronPath !== "string") {
    throw new Error("Desktop Electron executable could not be resolved.");
  }
  process.stdout.write(
    `Starting the local Tutti Enterprise frontend against the remote sandbox.\n` +
      `Close the Tutti window to stop this command.\n`
  );
  await run(electronPath, [appDirectory], {
    ...selectEnvironment(),
    TUTTI_ENV: "production",
    TUTTI_LOG_DIR: resolve(runtimeRoot, "state", "logs"),
    TUTTI_STATE_DIR: resolve(runtimeRoot, "state")
  });
}

async function prepareRuntimeApp() {
  await rm(appDirectory, { force: true, recursive: true });
  await mkdir(appDirectory, { recursive: true });
  await symlink(outputDirectory, resolve(appDirectory, "out-enterprise"));
  await symlink(
    resolve(desktopDirectory, "node_modules"),
    resolve(appDirectory, "node_modules")
  );
  await writeFile(
    resolve(appDirectory, "package.json"),
    `${JSON.stringify(
      {
        main: "out-enterprise/main/index.js",
        name: "tutti-enterprise-remote-live-client",
        private: true,
        productName: "Tutti Enterprise Sandbox",
        type: "module",
        version: "0.0.0"
      },
      null,
      2
    )}\n`,
    "utf8"
  );
  await mkdir(resolve(runtimeRoot, "state", "logs"), { recursive: true });
}

async function requireFile(path) {
  const details = await stat(path).catch(() => null);
  if (!details?.isFile() || details.size === 0) {
    throw new Error(`Enterprise build output is missing: ${path}`);
  }
}

function run(command, arguments_, environment = selectEnvironment()) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, arguments_, {
      cwd: workspaceRoot,
      env: environment,
      stdio: "inherit"
    });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolveRun();
        return;
      }
      rejectRun(
        new Error(
          `${command} failed${signal ? ` with ${signal}` : ` with code ${code ?? "unknown"}`}.`
        )
      );
    });
  });
}

function selectEnvironment() {
  const result = {};
  for (const name of ["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR", "TZ"]) {
    const value = process.env[name];
    if (value !== undefined) result[name] = value;
  }
  return result;
}

main().catch((error) => {
  process.stderr.write(
    `Local Tutti Enterprise client failed: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
});
