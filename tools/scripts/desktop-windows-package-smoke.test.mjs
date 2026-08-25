import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { stringify as stringifyYaml } from "yaml";
import {
  appendWindowsSmokeOutputTail,
  findSingleWindowsInstaller,
  findWindowsProcessDescendants,
  parseWindowsProcessSnapshot,
  resolveWindowsSmokeOutputDirectory,
  validateWindowsAppUpdateConfig,
  validateWindowsBlockmap,
  validateWindowsPackageLayout,
  validateWindowsUpdateMetadata
} from "./smoke-windows-desktop-package.mjs";
import {
  createClaudeSidecarSourceProbe,
  runWindowsPackagedRuntimeProbe
} from "./windows-desktop-package-smoke-runtime.mjs";
import { assertWindowsSmokeOutputDirectorySafe } from "./windows-desktop-package-smoke-paths.mjs";

const workflowPath = new URL(
  "../../.github/workflows/desktop-windows-package-smoke.yml",
  import.meta.url
);
const rootPackagePath = new URL("../../package.json", import.meta.url);
const smokeScriptPath = new URL(
  "./smoke-windows-desktop-package.mjs",
  import.meta.url
);
const runtimeScriptPath = new URL(
  "./windows-desktop-package-smoke-runtime.mjs",
  import.meta.url
);
const releaseConventionPath = new URL(
  "../../docs/conventions/desktop-release.md",
  import.meta.url
);
const enterpriseArchitecturePath = new URL(
  "../../docs/architecture/enterprise-sandbox.md",
  import.meta.url
);

test("Windows Local package smoke workflow builds natively without publishing", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  assert.match(workflow, /^name: Windows Local Desktop Package Smoke$/mu);
  assert.match(workflow, /runs-on: windows-latest/u);
  assert.match(workflow, /^permissions:\s*\n\s{2}contents: read$/mu);
  assert.doesNotMatch(workflow, /pull_request_target:/u);
  assert.match(workflow, /pnpm --filter @tutti-os\/desktop build:win/u);
  assert.match(workflow, /pnpm smoke:desktop-windows-package/u);
  assert.match(workflow, /desktop-release-config\.test\.mjs/u);
  assert.match(workflow, /smoke-linux-desktop-package\.mjs/u);
  assert.match(workflow, /windows-desktop-package-smoke-paths\.mjs/u);
  assert.match(workflow, /windows-desktop-package-smoke-runtime\.mjs/u);
  assert.match(workflow, /unsigned Local package smoke evidence/u);
  assert.doesNotMatch(workflow, /action-gh-release|configure-aws-credentials/u);
  assert.match(workflow, /\.tmp\/windows-desktop-package-smoke\/smoke\.log/u);
  assert.match(
    workflow,
    /\.tmp\/windows-desktop-package-smoke\/summary\.json/u
  );
  assert.doesNotMatch(
    workflow,
    /\.tmp\/windows-desktop-package-smoke\/(?:\*\*|runtime|unsafe)/u
  );

  const actionReferences = [
    ...workflow.matchAll(/^\s*uses:\s*([^\s#]+)/gmu)
  ].map((match) => match[1]);
  assert.ok(actionReferences.length > 0);
  for (const reference of actionReferences) {
    assert.match(reference, /@[0-9a-f]{40}$/u);
  }
  assert.match(workflow, /persist-credentials: false/u);
});

test("Windows package smoke commands and docs stay Local-only", async () => {
  const rootPackage = JSON.parse(await readFile(rootPackagePath, "utf8"));
  const releaseConvention = await readFile(releaseConventionPath, "utf8");
  const runtimeScript = await readFile(runtimeScriptPath, "utf8");
  const smokeScript = await readFile(smokeScriptPath, "utf8");
  const enterpriseArchitecture = await readFile(
    enterpriseArchitecturePath,
    "utf8"
  );
  assert.equal(
    rootPackage.scripts["smoke:desktop-windows-package"],
    "node ./tools/scripts/smoke-windows-desktop-package.mjs"
  );
  assert.match(
    rootPackage.scripts["test:tools"],
    /desktop-windows-package-smoke\.test\.mjs/u
  );
  assert.match(releaseConvention, /Windows Local Package Smoke/u);
  assert.match(
    releaseConvention,
    /Windows Local Package Smoke[\s\S]*?not (?:an )?Enterprise client/iu
  );
  assert.match(
    enterpriseArchitecture,
    /Windows Local package smoke[\s\S]{0,1000}Windows Local packaging evidence, not Enterprise/iu
  );
  assert.match(
    smokeScript,
    /mkdtemp\(join\(tmpdir\(\), "tutti-windows-package-smoke-"\)\)/u
  );
  assert.match(
    smokeScript,
    /await rm\(runtimeRoot, \{ force: true, recursive: true \}\)/u
  );
  assert.doesNotMatch(
    smokeScript,
    /prepareWindowsRuntime\(\s*join\(outputDirectory/u
  );
  assert.match(smokeScript, /probeWindowsPackagedRuntimes/u);
  assert.match(smokeScript, /packagedRuntimeProbes: false/u);
  assert.match(runtimeScript, /TUTTI_ANALYTICS_DISABLED: "true"/u);
  assert.match(runtimeScript, /TUTTID_ADDR: "127\.0\.0\.1:0"/u);
  assert.match(
    runtimeScript,
    /body\?\.service !== "tuttid" \|\| body\?\.status !== "ok"/u
  );
  assert.match(runtimeScript, /await sleep\(1_000\)/u);
  assert.match(runtimeScript, /child\.smokeSpawnError/u);
  assert.match(
    runtimeScript,
    /result\.code !== 1 \|\| result\.signal !== null/u
  );
  assert.match(
    runtimeScript,
    /args: \["--help"\][\s\S]{0,100}paths\.tuttiCli/u
  );
  assert.match(
    runtimeScript,
    /args: \["--version"\][\s\S]{0,100}paths\.claudeExecutable/u
  );
  assert.match(runtimeScript, /paths\.browserMcpEntry[\s\S]*?--help/u);
});

test("Windows installer discovery and evidence paths fail closed", async (t) => {
  const directory = await mkdtemp(
    join(tmpdir(), "tutti-windows-package-find-")
  );
  t.after(() => rm(directory, { force: true, recursive: true }));
  await assert.rejects(
    findSingleWindowsInstaller(directory),
    /exactly one Windows x64 installer.*found 0/u
  );
  const installer = join(directory, "Tutti-1.0.0-win-x64.exe");
  await writeFile(installer, "installer");
  assert.equal(await findSingleWindowsInstaller(directory), installer);
  await writeFile(join(directory, "Tutti-1.0.1-win-x64.exe"), "installer");
  await assert.rejects(
    findSingleWindowsInstaller(directory),
    /exactly one Windows x64 installer.*found 2/u
  );
  assert.match(
    resolveWindowsSmokeOutputDirectory(
      ".tmp/windows-desktop-package-smoke-test"
    ),
    /\.tmp[/\\]windows-desktop-package-smoke-test$/u
  );
  assert.throws(() => resolveWindowsSmokeOutputDirectory(tmpdir()));
  assert.throws(() =>
    resolveWindowsSmokeOutputDirectory(
      ".tmp/windows-desktop-package-smoke/nested"
    )
  );
});

test("Windows package layout validates PE resources and updater metadata", async (t) => {
  const fixture = await createFakeWindowsPackage(t);
  const result = await validateWindowsPackageLayout({
    distDirectory: fixture.distDirectory
  });
  assert.equal(result.paths.installer, fixture.installerPath);
  assert.deepEqual(result.platformPackages, ["claude-agent-sdk-win32-x64"]);
  assert.equal(
    result.updateMetadata.installer,
    basenameForTest(fixture.installerPath)
  );
  assert.equal(result.installerPE.format, "PE32");

  await mkdir(
    join(fixture.claudePlatformDirectory, "claude-agent-sdk-darwin-arm64")
  );
  await assert.rejects(
    validateWindowsPackageLayout({ distDirectory: fixture.distDirectory }),
    /Claude platform resources are invalid/u
  );
});

test("Windows package layout rejects an installer outside its dist root", async (t) => {
  const fixture = await createFakeWindowsPackage(t);
  await assert.rejects(
    validateWindowsPackageLayout({
      distDirectory: fixture.distDirectory,
      installerPath: join(
        dirname(fixture.distDirectory),
        "external-win-x64.exe"
      )
    }),
    /direct child of the validated dist directory/u
  );
  await assert.rejects(
    validateWindowsPackageLayout({
      distDirectory: fixture.distDirectory,
      installerPath: join(fixture.distDirectory, "external.exe")
    }),
    /direct child of the validated dist directory/u
  );
});

test("Windows package layout and evidence paths reject symbolic indirection", async (t) => {
  const fixture = await createFakeWindowsPackage(t);
  const root = await mkdtemp(join(tmpdir(), "tutti-windows-path-safety-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const distAlias = join(root, "dist-alias");
  await symlink(
    fixture.distDirectory,
    distAlias,
    process.platform === "win32" ? "junction" : "dir"
  );
  await assert.rejects(
    validateWindowsPackageLayout({ distDirectory: distAlias }),
    /regular paths without symbolic links/u
  );

  const evidenceTarget = join(root, "evidence-target");
  const evidenceAlias = join(root, "evidence-alias");
  await mkdir(evidenceTarget);
  await symlink(
    evidenceTarget,
    evidenceAlias,
    process.platform === "win32" ? "junction" : "dir"
  );
  await assert.rejects(
    assertWindowsSmokeOutputDirectorySafe(evidenceAlias),
    /not a regular directory/u
  );

  const evidenceRootTarget = join(root, "evidence-root-target");
  const evidenceRootAlias = join(root, "evidence-root-alias");
  await mkdir(evidenceRootTarget);
  await symlink(
    evidenceRootTarget,
    evidenceRootAlias,
    process.platform === "win32" ? "junction" : "dir"
  );
  await assert.rejects(
    assertWindowsSmokeOutputDirectorySafe(join(evidenceRootAlias, "evidence")),
    /\.tmp root is not safe/u
  );
});

test("Windows update metadata rejects installer digest drift", async (t) => {
  const fixture = await createFakeWindowsPackage(t);
  await writeFile(
    fixture.installerPath,
    Buffer.concat([createPE("i386", "PE32"), Buffer.from("drift")])
  );
  await assert.rejects(
    validateWindowsUpdateMetadata(
      join(fixture.distDirectory, "latest.yml"),
      fixture.installerPath
    ),
    /does not match the installer/u
  );
});

test("Windows blockmap must be valid gzip JSON covering the installer", async (t) => {
  const fixture = await createFakeWindowsPackage(t);
  const blockmapPath = `${fixture.installerPath}.blockmap`;
  await writeFile(blockmapPath, "not a blockmap");
  await assert.rejects(
    validateWindowsBlockmap(blockmapPath, fixture.installerPath),
    /not valid gzip JSON/u
  );
});

test("Windows runtime manifests must match the packaged tool versions", async (t) => {
  const fixture = await createFakeWindowsPackage(t);
  await writeFile(
    fixture.paths.browserPackageManifest,
    JSON.stringify({ name: "chrome-devtools-mcp", version: "9.9.9" })
  );
  await assert.rejects(
    validateWindowsPackageLayout({ distDirectory: fixture.distDirectory }),
    /Browser MCP runtime manifests are invalid/u
  );
});

test("Windows update metadata rejects provider and version drift", async (t) => {
  const fixture = await createFakeWindowsPackage(t);
  const applicationUpdatePath = join(
    fixture.distDirectory,
    "win-unpacked",
    "resources",
    "app-update.yml"
  );
  await writeFile(
    applicationUpdatePath,
    "provider: generic\nurl: https://updates.invalid/\n",
    "utf8"
  );
  await assert.rejects(
    validateWindowsAppUpdateConfig(applicationUpdatePath),
    /does not match the locked Tutti Local updater configuration/u
  );
  for (const override of [
    { host: "attacker.invalid" },
    { protocol: "http" },
    { token: "credential" },
    { private: true },
    { requestHeaders: { authorization: "Bearer credential" } }
  ]) {
    await writeFile(
      applicationUpdatePath,
      stringifyYaml({
        owner: "tutti-os",
        provider: "github",
        repo: "tutti",
        updaterCacheDirName: "@tutti-osdesktop-updater",
        ...override
      }),
      "utf8"
    );
    await assert.rejects(
      validateWindowsAppUpdateConfig(applicationUpdatePath),
      /does not match the locked Tutti Local updater configuration/u
    );
  }

  await writeFile(
    join(fixture.distDirectory, "latest.yml"),
    stringifyYaml({
      files: [
        {
          sha512: createHash("sha512")
            .update(await readFile(fixture.installerPath))
            .digest("base64"),
          size: (await readFile(fixture.installerPath)).byteLength,
          url: basenameForTest(fixture.installerPath)
        }
      ],
      path: basenameForTest(fixture.installerPath),
      sha512: createHash("sha512")
        .update(await readFile(fixture.installerPath))
        .digest("base64"),
      version: "9.9.9"
    }),
    "utf8"
  );
  await assert.rejects(
    validateWindowsUpdateMetadata(
      join(fixture.distDirectory, "latest.yml"),
      fixture.installerPath
    ),
    /does not match the installer/u
  );
});

test("Windows process snapshots project transitive renderer descendants", () => {
  const processes = parseWindowsProcessSnapshot(
    JSON.stringify([
      { CommandLine: "Tutti.exe", ParentProcessId: 1, ProcessId: 100 },
      { CommandLine: "utility", ParentProcessId: 100, ProcessId: 101 },
      {
        CommandLine: 'Tutti.exe --type=renderer --lang="en-US"',
        ParentProcessId: 101,
        ProcessId: 102
      },
      { CommandLine: "unrelated", ParentProcessId: 1, ProcessId: 200 }
    ])
  );
  assert.deepEqual(
    findWindowsProcessDescendants(processes, 100).map(
      ({ processId }) => processId
    ),
    [101, 102]
  );
  assert.deepEqual(parseWindowsProcessSnapshot(""), []);
  assert.throws(() => parseWindowsProcessSnapshot("{"));
});

test("Windows hostile-start output capture retains only a bounded tail", () => {
  const first = appendWindowsSmokeOutputTail("", Buffer.alloc(64 * 1024, "x"));
  const tail = appendWindowsSmokeOutputTail(first, Buffer.from("policy-error"));
  assert.ok(Buffer.byteLength(first) <= 32 * 1024);
  assert.ok(Buffer.byteLength(tail) <= 32 * 1024);
  assert.match(tail, /policy-error$/u);
});

test("Windows packaged runtime probes always clean up their spawned process tree", async () => {
  const log = { append() {} };
  let successfulCleanupCalls = 0;
  const success = await runWindowsPackagedRuntimeProbe(
    {
      args: ["-e", 'process.stdout.write("probe-evidence")'],
      command: process.execPath,
      env: process.env,
      label: "successful fixture",
      log,
      timeoutMs: 5_000
    },
    {
      stopProcessTree: async () => {
        successfulCleanupCalls += 1;
      }
    }
  );
  assert.equal(successfulCleanupCalls, 1);
  assert.equal(success.code, 0);
  assert.match(success.stdout, /probe-evidence/u);

  let failedCleanupCalls = 0;
  await assert.rejects(
    runWindowsPackagedRuntimeProbe(
      {
        args: ["-e", "process.exit(7)"],
        command: process.execPath,
        env: process.env,
        label: "failed fixture",
        log,
        timeoutMs: 5_000
      },
      {
        stopProcessTree: async () => {
          failedCleanupCalls += 1;
        }
      }
    ),
    /failed fixture packaged runtime probe failed \(code=7, signal=null\)/u
  );
  assert.equal(failedCleanupCalls, 1);

  let timeoutCleanupCalls = 0;
  await assert.rejects(
    runWindowsPackagedRuntimeProbe(
      {
        args: ["-e", "setInterval(() => {}, 1_000)"],
        command: process.execPath,
        env: process.env,
        label: "timeout fixture",
        log,
        timeoutMs: 250
      },
      {
        stopProcessTree: async (child) => {
          timeoutCleanupCalls += 1;
          if (child.exitCode === null && child.signalCode === null) {
            const closed = once(child, "close");
            child.kill("SIGKILL");
            await closed;
          }
        }
      }
    ),
    /Windows desktop process exit timed out/u
  );
  assert.equal(timeoutCleanupCalls, 1);
});

test("Windows Claude sidecar source probe fails on a missing packaged import", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tutti-windows-sidecar-probe-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const entryPath = join(root, "main.ts");
  await writeFile(entryPath, 'import "./missing.ts";\n');
  const probe = createClaudeSidecarSourceProbe(entryPath);
  await assert.rejects(
    runWindowsPackagedRuntimeProbe(
      {
        ...probe,
        env: process.env,
        log: { append() {} },
        timeoutMs: 5_000
      },
      { stopProcessTree: async () => {} }
    ),
    /Claude SDK sidecar source packaged runtime probe failed/u
  );
});

async function createFakeWindowsPackage(t) {
  const distDirectory = await mkdtemp(
    join(tmpdir(), "tutti-windows-package-layout-")
  );
  t.after(() => rm(distDirectory, { force: true, recursive: true }));
  const installerPath = join(distDirectory, "Tutti-1.2.3-win-x64.exe");
  const packageRoot = join(distDirectory, "win-unpacked");
  const resources = join(packageRoot, "resources");
  const claudePlatformDirectory = join(
    resources,
    "bin",
    "claude-sdk-sidecar",
    "node_modules",
    "@anthropic-ai"
  );
  const paths = {
    browser: join(
      resources,
      "bin",
      "browser-mcp",
      "node_modules",
      "chrome-devtools-mcp",
      "build",
      "src",
      "bin",
      "chrome-devtools-mcp.js"
    ),
    browserLock: join(resources, "bin", "browser-mcp", "package-lock.json"),
    browserManifest: join(resources, "bin", "browser-mcp", "package.json"),
    browserPackageManifest: join(
      resources,
      "bin",
      "browser-mcp",
      "node_modules",
      "chrome-devtools-mcp",
      "package.json"
    ),
    claude: join(
      claudePlatformDirectory,
      "claude-agent-sdk-win32-x64",
      "claude.exe"
    ),
    sidecar: join(resources, "bin", "claude-sdk-sidecar", "src", "main.ts"),
    sidecarLock: join(
      resources,
      "bin",
      "claude-sdk-sidecar",
      "package-lock.json"
    ),
    sidecarManifest: join(
      resources,
      "bin",
      "claude-sdk-sidecar",
      "package.json"
    ),
    sdkManifest: join(
      resources,
      "bin",
      "claude-sdk-sidecar",
      "node_modules",
      "@anthropic-ai",
      "claude-agent-sdk",
      "package.json"
    ),
    tutti: join(packageRoot, "Tutti.exe"),
    tuttiCli: join(resources, "bin", "tutti.exe"),
    tuttid: join(resources, "bin", "tuttid.exe")
  };
  await Promise.all(
    [
      dirname(paths.browser),
      dirname(paths.claude),
      dirname(paths.sdkManifest),
      dirname(paths.sidecar),
      dirname(paths.tuttiCli)
    ].map((directory) => mkdir(directory, { recursive: true }))
  );
  const amd64PE = createPE("amd64", "PE32+");
  const installerPE = createPE("i386", "PE32");
  const browserDependencies = { "chrome-devtools-mcp": "1.2.0" };
  const claudeDependencies = {
    "@anthropic-ai/claude-agent-sdk": "0.3.201",
    zod: "^4.0.0"
  };
  await Promise.all([
    writeFile(installerPath, installerPE),
    writeFile(
      `${installerPath}.blockmap`,
      gzipSync(
        JSON.stringify({
          files: [
            {
              checksums: ["ZmFrZS1jaGVja3N1bQ=="],
              name: "file",
              offset: 0,
              sizes: [installerPE.byteLength]
            }
          ],
          version: "2"
        })
      )
    ),
    writeFile(paths.tutti, amd64PE),
    writeFile(paths.tuttid, amd64PE),
    writeFile(paths.tuttiCli, amd64PE),
    writeFile(paths.claude, amd64PE),
    writeFile(paths.browser, "browser"),
    writeFile(paths.sidecar, "sidecar"),
    writeFile(
      paths.browserManifest,
      JSON.stringify({
        dependencies: browserDependencies,
        name: "tutti-vendored-browser-mcp",
        version: "0.0.0"
      })
    ),
    writeFile(
      paths.browserLock,
      JSON.stringify({
        lockfileVersion: 3,
        packages: { "": { dependencies: browserDependencies } }
      })
    ),
    writeFile(
      paths.browserPackageManifest,
      JSON.stringify({ name: "chrome-devtools-mcp", version: "1.2.0" })
    ),
    writeFile(
      paths.sidecarManifest,
      JSON.stringify({
        dependencies: claudeDependencies,
        name: "tutti-vendored-claude-sdk-sidecar"
      })
    ),
    writeFile(
      paths.sidecarLock,
      JSON.stringify({
        lockfileVersion: 3,
        packages: { "": { dependencies: claudeDependencies } }
      })
    ),
    writeFile(
      paths.sdkManifest,
      JSON.stringify({
        name: "@anthropic-ai/claude-agent-sdk",
        version: "0.3.201"
      })
    ),
    writeFile(
      join(dirname(paths.claude), "package.json"),
      JSON.stringify({
        name: "@anthropic-ai/claude-agent-sdk-win32-x64",
        version: "0.3.201"
      })
    ),
    writeFile(join(resources, "app.asar"), "asar"),
    writeFile(
      join(resources, "app-update.yml"),
      "owner: tutti-os\nprovider: github\nrepo: tutti\nupdaterCacheDirName: '@tutti-osdesktop-updater'\n"
    )
  ]);
  const installer = await readFile(installerPath);
  const sha512 = createHash("sha512").update(installer).digest("base64");
  await writeFile(
    join(distDirectory, "latest.yml"),
    stringifyYaml({
      files: [
        {
          sha512,
          size: installer.byteLength,
          url: basenameForTest(installerPath)
        }
      ],
      path: basenameForTest(installerPath),
      sha512,
      version: "1.2.3"
    }),
    "utf8"
  );
  return {
    claudePlatformDirectory,
    distDirectory,
    installerPath,
    paths
  };
}

function createPE(architecture, format) {
  const buffer = Buffer.alloc(512);
  buffer.write("MZ", 0, "ascii");
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write("PE\0\0", 0x80, "binary");
  buffer.writeUInt16LE(architecture === "amd64" ? 0x8664 : 0x014c, 0x84);
  buffer.writeUInt16LE(0xf0, 0x94);
  buffer.writeUInt16LE(format === "PE32+" ? 0x20b : 0x10b, 0x98);
  return buffer;
}

function basenameForTest(path) {
  return path.split(/[/\\]/u).at(-1);
}
