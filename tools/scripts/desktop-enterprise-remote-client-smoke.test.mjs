import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createEnterpriseRemoteClientSmokeCompletionGate,
  scheduleEnterpriseRemoteClientSmokeSuccessExit
} from "./enterprise-remote-client-smoke-exit.mjs";
import {
  enterpriseRemoteClientSmokeCheckNames,
  enterpriseRemoteClientSmokeEvidenceSchemaVersion,
  enterpriseRemoteClientSmokeLimitationIds,
  persistEnterpriseRemoteClientSmokeRunnerFailureForTest,
  resolveDesktopElectronPath,
  resolveEnterpriseRemoteClientSmokeOutputPath,
  runEnterpriseRemoteClientSmoke,
  runEnterpriseRemoteClientSmokeCommandForTest,
  sanitizeEnterpriseRemoteClientSmokeLog,
  validateEnterpriseRemoteClientSmokeSummary
} from "./run-desktop-enterprise-remote-client-smoke.mjs";

const electronViteConfigPath = new URL(
  "../../apps/desktop/electron.vite.config.ts",
  import.meta.url
);
const desktopPackagePath = new URL(
  "../../apps/desktop/package.json",
  import.meta.url
);
const runnerPath = new URL(
  "./run-desktop-enterprise-remote-client-smoke.mjs",
  import.meta.url
);

const validSummary = {
  checks: Object.fromEntries(
    enterpriseRemoteClientSmokeCheckNames.map((name) => [name, true])
  ),
  limitationIds: [...enterpriseRemoteClientSmokeLimitationIds],
  limitations: enterpriseRemoteClientSmokeLimitationIds.map(
    (id) => `Limitation: ${id}`
  ),
  schemaVersion: enterpriseRemoteClientSmokeEvidenceSchemaVersion,
  scope: "public-client-composition-fixture",
  status: "ok"
};

test("enterprise Remote smoke completion wins over a queued main timeout", () => {
  const completion = createEnterpriseRemoteClientSmokeCompletionGate();
  assert.equal(completion.complete(), true);
  assert.equal(completion.startTimeout(), false);
  assert.equal(completion.hasTimedOut(), false);
  assert.equal(completion.complete(), false);

  const timeout = createEnterpriseRemoteClientSmokeCompletionGate();
  assert.equal(timeout.startTimeout(), true);
  assert.equal(timeout.complete(), false);
  assert.equal(timeout.hasTimedOut(), true);
});

test("enterprise Remote smoke success exit loses to a queued timeout", () => {
  let timedOut = false;
  let scheduled;
  const exitCodes = [];
  assert.equal(
    scheduleEnterpriseRemoteClientSmokeSuccessExit({
      exit: (code) => exitCodes.push(code),
      hasTimedOut: () => timedOut,
      schedule: (callback) => {
        scheduled = callback;
      }
    }),
    true
  );
  timedOut = true;
  scheduled();
  assert.deepEqual(exitCodes, []);

  assert.equal(
    scheduleEnterpriseRemoteClientSmokeSuccessExit({
      exit: (code) => exitCodes.push(code),
      hasTimedOut: () => true,
      schedule: () => assert.fail("timed-out smoke must not schedule success")
    }),
    false
  );
});

test("enterprise Remote client smoke validates scoped evidence", () => {
  assert.equal(
    validateEnterpriseRemoteClientSmokeSummary(validSummary),
    validSummary
  );
  for (const invalid of [
    null,
    { ...validSummary, status: "failed" },
    { ...validSummary, scope: "production-e2e" },
    {
      ...validSummary,
      checks: { ...validSummary.checks, sandboxedRemoteWindow: false }
    },
    {
      ...validSummary,
      checks: Object.fromEntries(Object.entries(validSummary.checks).slice(1))
    },
    {
      ...validSummary,
      limitationIds: validSummary.limitationIds.slice(1)
    },
    { ...validSummary, schemaVersion: 5 },
    { ...validSummary, limitations: ["too short"] },
    { ...validSummary, unexpected: true },
    {
      ...validSummary,
      error: "enterprise-smoke-access-01234567-89ab-cdef-0123-456789abcdef"
    }
  ]) {
    assert.throws(() => validateEnterpriseRemoteClientSmokeSummary(invalid));
  }
});

test("enterprise Remote client smoke redacts token canaries", () => {
  const raw = [
    "enterprise-smoke-access-01234567-89ab-cdef-0123-456789abcdef",
    "enterprise-smoke-refresh-01234567-89ab-cdef-0123-456789abcdef",
    "enterprise-smoke-cookie-01234567-89ab-cdef-0123-456789abcdef"
  ].join(" ");
  const sanitized = sanitizeEnterpriseRemoteClientSmokeLog(raw);
  assert.equal(sanitized.includes("enterprise-smoke-"), false);
  assert.equal(sanitized, "[redacted] [redacted] [redacted]");
});

test("enterprise Remote client smoke failure removes an untrusted child summary", async () => {
  const root = await mkdtemp(
    join(tmpdir(), "tutti-enterprise-smoke-evidence-")
  );
  const paths = {
    evidencePath: join(root, "summary.json"),
    logPath: join(root, "run.log"),
    runnerFailurePath: join(root, "runner-failure.json")
  };
  const canary = "enterprise-smoke-access-01234567-89ab-cdef-0123-456789abcdef";
  try {
    await writeFile(paths.evidencePath, `{invalid ${canary}`, "utf8");
    await persistEnterpriseRemoteClientSmokeRunnerFailureForTest({
      error: new Error(`invalid evidence ${canary}`),
      paths,
      stage: "evidence"
    });
    await assert.rejects(access(paths.evidencePath));
    const failureEvidence = await readFile(paths.runnerFailurePath, "utf8");
    const failureLog = await readFile(paths.logPath, "utf8");
    assert.equal(failureEvidence.includes(canary), false);
    assert.equal(failureLog.includes(canary), false);
    assert.match(failureEvidence, /\[redacted\]/u);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("enterprise Remote client smoke output stays under workspace temp state", () => {
  assert.match(
    resolveEnterpriseRemoteClientSmokeOutputPath(),
    /\.tmp\/enterprise-remote-client-smoke$/u
  );
  assert.throws(() =>
    resolveEnterpriseRemoteClientSmokeOutputPath(
      new URL("../../", import.meta.url).pathname
    )
  );
});

test("enterprise Remote client smoke resolves Electron from the desktop package", () => {
  const calls = [];
  const electronPath = resolveDesktopElectronPath({
    createRequireImpl: (manifestPath) => {
      calls.push(manifestPath);
      return (specifier) => {
        calls.push(specifier);
        return "/fixtures/electron";
      };
    },
    desktopRoot: "/fixtures/apps/desktop"
  });

  assert.equal(electronPath, "/fixtures/electron");
  assert.deepEqual(calls, ["/fixtures/apps/desktop/package.json", "electron"]);
});

test("enterprise Remote client smoke rejects a timeout without cleanup headroom", async () => {
  await assert.rejects(
    runEnterpriseRemoteClientSmoke({ timeoutMs: 14_999 }),
    /at least 15000ms/u
  );
});

test("enterprise Remote client smoke command captures output through close", async () => {
  const execution = await runEnterpriseRemoteClientSmokeCommandForTest(
    process.execPath,
    ["-e", 'process.stdout.write("tail-output")'],
    { cwd: process.cwd(), env: process.env, timeoutMs: 5_000 }
  );
  assert.equal(execution.stdout, "tail-output");
  assert.equal(execution.stderr, "");
});

test(
  "enterprise Remote client smoke timeout kills the POSIX process group",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "tutti-enterprise-smoke-tree-"));
    const grandchildPidPath = join(root, "grandchild.pid");
    const script = 'sleep 3600 & echo "$!" > "$1"; wait';

    try {
      await assert.rejects(
        runEnterpriseRemoteClientSmokeCommandForTest(
          "/bin/sh",
          ["-c", script, "enterprise-smoke-timeout-fixture", grandchildPidPath],
          { cwd: root, env: process.env, timeoutMs: 1_500 }
        ),
        /timed out/u
      );
      const grandchildPid = Number(await readFile(grandchildPidPath, "utf8"));
      assert.equal(Number.isSafeInteger(grandchildPid), true);
      await waitForProcessExit(grandchildPid);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }
);

test("enterprise Remote client smoke entry is test-only and isolated from normal output", async () => {
  const config = await readFile(electronViteConfigPath, "utf8");
  const desktopPackage = JSON.parse(await readFile(desktopPackagePath, "utf8"));
  const runner = await readFile(runnerPath, "utf8");

  assert.match(config, /TUTTI_BUILD_ENTERPRISE_REMOTE_CLIENT_SMOKE/u);
  assert.match(
    config,
    /\.tmp\/enterprise-remote-client-smoke\/app\/out-enterprise/u
  );
  assert.match(
    config,
    /enterpriseRemoteClientProductBuild\s*\|\|\s*enterpriseRemoteClientSmokeBuild[\s\S]*?enforceEnterpriseRemoteMainBundlePlugin/u
  );
  assert.match(runner, /main:\s*"out-enterprise\/main\/index\.js"/u);
  assert.match(config, /test\/enterpriseRemoteClientSmoke\.main\.ts/u);
  assert.equal(
    desktopPackage.scripts["test:enterprise-remote-client-smoke"],
    "node ../../tools/scripts/run-desktop-enterprise-remote-client-smoke.mjs"
  );
  assert.doesNotMatch(runner, /--no-sandbox/u);
  assert.doesNotMatch(runner, /--ignore-certificate-errors/u);
  assert.doesNotMatch(runner, /NODE_TLS_REJECT_UNAUTHORIZED/u);
});

async function waitForProcessExit(pid) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === "ESRCH") {
        return;
      }
      throw error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  assert.fail(`Grandchild process ${pid} survived smoke cleanup.`);
}
