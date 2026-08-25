import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  findSingleAppImage,
  parseListenerInfo,
  resolveSmokeOutputDirectory,
  sanitizeSmokeLog,
  validateExtractedLinuxPackage
} from "./smoke-linux-desktop-package.mjs";

const workflowPath = new URL(
  "../../.github/workflows/desktop-linux-package-smoke.yml",
  import.meta.url
);
const rootPackagePath = new URL("../../package.json", import.meta.url);
const releaseConventionPath = new URL(
  "../../docs/conventions/desktop-release.md",
  import.meta.url
);
const enterpriseArchitecturePath = new URL(
  "../../docs/architecture/enterprise-sandbox.md",
  import.meta.url
);

test("Linux package smoke workflow builds and starts the AppImage on relevant pull requests", async () => {
  const workflow = await readFile(workflowPath, "utf8");

  assert.match(workflow, /^name: Linux Desktop Package Smoke$/mu);
  assert.match(workflow, /workflow_dispatch:/u);
  assert.match(workflow, /pull_request:\s*\n\s+paths:/u);
  assert.match(workflow, /- "packages\/\*\*"/u);
  assert.doesNotMatch(workflow, /pull_request_target:/u);
  assert.match(workflow, /^permissions:\s*\n\s{2}contents: read$/mu);
  assert.match(workflow, /runs-on: ubuntu-latest/u);
  assert.match(workflow, /timeout-minutes: 45/u);
  assert.match(workflow, /pnpm --filter @tutti-os\/desktop build:linux/u);
  assert.match(
    workflow,
    /xvfb-run[\s\S]*?node \.\/tools\/scripts\/smoke-linux-desktop-package\.mjs/u
  );
  assert.match(
    workflow,
    /name: Upload package smoke evidence\s*\n\s+if: \$\{\{ always\(\) \}\}/u
  );
  assert.match(workflow, /apps\/desktop\/dist\/\*\.AppImage\.sha256/u);
});

test("Linux package smoke workflow pins actions and does not persist checkout credentials", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const actionReferences = [
    ...workflow.matchAll(/^\s*uses:\s*([^\s#]+)/gmu)
  ].map((match) => match[1]);

  assert.ok(actionReferences.length > 0);
  for (const reference of actionReferences) {
    assert.match(
      reference,
      /@[0-9a-f]{40}$/u,
      `${reference} must use an immutable action commit`
    );
  }
  assert.match(workflow, /name: Checkout[\s\S]*?persist-credentials: false/u);
});

test("root commands and durable docs keep Linux package smoke distinct from VDI evidence", async () => {
  const rootPackage = JSON.parse(await readFile(rootPackagePath, "utf8"));
  const releaseConvention = await readFile(releaseConventionPath, "utf8");
  const enterpriseArchitecture = await readFile(
    enterpriseArchitecturePath,
    "utf8"
  );

  assert.equal(
    rootPackage.scripts["smoke:desktop-linux-package"],
    "node ./tools/scripts/smoke-linux-desktop-package.mjs"
  );
  assert.match(
    rootPackage.scripts["test:tools"],
    /desktop-linux-package-smoke\.test\.mjs/u
  );
  assert.match(releaseConvention, /Linux Package Smoke/u);
  assert.match(releaseConvention, /does not[\s\S]{0,200}(?:VDI|KasmVNC|VM)/iu);
  assert.match(
    enterpriseArchitecture,
    /package[- ]smoke[\s\S]*?does not validate KasmVNC, noVNC, VM\s+isolation/iu
  );
  assert.match(
    await readFile(
      new URL("./smoke-linux-desktop-package.mjs", import.meta.url),
      "utf8"
    ),
    /--remote-debugging-port=0[\s\S]*--tutti-remote-watermark=forged[\s\S]*unsafe Electron switch/u
  );
});

test("findSingleAppImage accepts one regular artifact and rejects ambiguous output", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tutti-appimage-discovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));

  await assert.rejects(
    findSingleAppImage(directory),
    /exactly one Linux AppImage.*found 0/u
  );

  const first = join(directory, "Tutti-1.0.0-linux-x86_64.AppImage");
  await writeFile(first, "first");
  assert.equal(await findSingleAppImage(directory), first);

  await writeFile(
    join(directory, "Tutti-1.0.1-linux-x86_64.AppImage"),
    "second"
  );
  await assert.rejects(
    findSingleAppImage(directory),
    /exactly one Linux AppImage.*found 2/u
  );
});

test("smoke evidence output is confined to the workspace temporary root", () => {
  assert.match(
    resolveSmokeOutputDirectory(".tmp/linux-desktop-package-smoke-test"),
    /\.tmp[/\\]linux-desktop-package-smoke-test$/u
  );
  assert.throws(
    () => resolveSmokeOutputDirectory(tmpdir()),
    /must stay under the workspace \.tmp directory/u
  );
  assert.throws(
    () => resolveSmokeOutputDirectory("."),
    /must stay under the workspace \.tmp directory/u
  );
});

test("validateExtractedLinuxPackage checks Linux binaries and packaged runtime entries", async (t) => {
  const packageRoot = await createFakeExtractedPackage(t);

  const paths = await validateExtractedLinuxPackage(packageRoot);

  assert.equal(paths.appRun, join(packageRoot, "AppRun"));
  assert.equal(paths.tuttid, join(packageRoot, "resources", "bin", "tuttid"));
  assert.equal(paths.tuttiCli, join(packageRoot, "resources", "bin", "tutti"));
});

test("validateExtractedLinuxPackage rejects a host-format bundled daemon", async (t) => {
  const packageRoot = await createFakeExtractedPackage(t);
  const daemonPath = join(packageRoot, "resources", "bin", "tuttid");
  await writeFile(daemonPath, Buffer.from("Mach-O"));
  await chmod(daemonPath, 0o755);

  await assert.rejects(
    validateExtractedLinuxPackage(packageRoot),
    /bundled tuttid is not a Linux ELF binary/u
  );
});

test("parseListenerInfo accepts authenticated loopback listeners only", () => {
  assert.deepEqual(
    parseListenerInfo(
      JSON.stringify({
        version: 1,
        addr: "127.0.0.1:41823",
        auth: { scheme: "bearer", token: "temporary-token" }
      })
    ),
    {
      accessToken: "temporary-token",
      baseUrl: "http://127.0.0.1:41823"
    }
  );

  assert.throws(
    () =>
      parseListenerInfo(
        JSON.stringify({
          version: 1,
          addr: "10.0.0.8:41823",
          auth: { scheme: "bearer", token: "temporary-token" }
        })
      ),
    /loopback TCP port/u
  );
  assert.throws(
    () =>
      parseListenerInfo(
        JSON.stringify({
          version: 1,
          addr: "127.0.0.1:41823/redirect",
          auth: { scheme: "bearer", token: "temporary-token" }
        })
      ),
    /loopback TCP port/u
  );
  assert.throws(
    () =>
      parseListenerInfo(
        JSON.stringify({
          version: 1,
          addr: "127.0.0.1:41823",
          auth: { scheme: "bearer", token: " token-with-space" }
        })
      ),
    /invalid bearer authentication/u
  );
});

test("sanitizeSmokeLog removes listener credentials from uploaded evidence", () => {
  const sanitized = sanitizeSmokeLog(
    'Authorization: Bearer secret-one\n{"token":"secret-two"}\nsecret-three',
    ["secret-three"]
  );

  assert.doesNotMatch(sanitized, /secret-(?:one|two|three)/u);
  assert.match(sanitized, /Authorization: Bearer \[redacted\]/u);
  assert.match(sanitized, /"token":"\[redacted\]"/u);
});

async function createFakeExtractedPackage(t) {
  const packageRoot = await mkdtemp(join(tmpdir(), "tutti-extracted-package-"));
  t.after(() => rm(packageRoot, { recursive: true, force: true }));

  const resourcesDirectory = join(packageRoot, "resources");
  const browserEntry = join(
    resourcesDirectory,
    "bin",
    "browser-mcp",
    "node_modules",
    "chrome-devtools-mcp",
    "build",
    "src",
    "bin",
    "chrome-devtools-mcp.js"
  );
  const claudeEntry = join(
    resourcesDirectory,
    "bin",
    "claude-sdk-sidecar",
    "src",
    "main.ts"
  );
  await Promise.all([
    mkdir(join(resourcesDirectory, "bin"), { recursive: true }),
    mkdir(dirname(browserEntry), { recursive: true }),
    mkdir(dirname(claudeEntry), { recursive: true })
  ]);

  await Promise.all([
    writeElfExecutable(join(packageRoot, "AppRun")),
    writeElfExecutable(join(resourcesDirectory, "bin", "tuttid")),
    writeElfExecutable(join(resourcesDirectory, "bin", "tutti")),
    writeFile(join(resourcesDirectory, "app.asar"), "asar"),
    writeFile(browserEntry, "browser mcp"),
    writeFile(claudeEntry, "claude sidecar")
  ]);
  return packageRoot;
}

async function writeElfExecutable(path) {
  await writeFile(path, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]));
  await chmod(path, 0o755);
}
