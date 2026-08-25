import assert from "node:assert/strict";
import {
  accessSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  enterpriseCrashDirectoryPrefix,
  installEnterpriseCrashDataPolicy,
  type EnterpriseCrashReporterStartSurface
} from "./crashDataPolicy.ts";

test("enterprise crash data policy disables capture and cleans its temporary directory", async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "tutti-crash-policy-test-"));
  t.after(() => rm(tempRoot, { force: true, recursive: true }));
  const stalePath = join(
    tempRoot,
    `${enterpriseCrashDirectoryPrefix}7001-AbC123`
  );
  const livePath = join(
    tempRoot,
    `${enterpriseCrashDirectoryPrefix}7002-XyZ789`
  );
  const unrelatedPath = join(tempRoot, "unrelated-crashes");
  const linkedPath = join(
    tempRoot,
    `${enterpriseCrashDirectoryPrefix}7004-LnK123`
  );
  mkdirSync(stalePath);
  mkdirSync(livePath);
  mkdirSync(unrelatedPath);
  if (process.platform !== "win32") {
    symlinkSync(unrelatedPath, linkedPath, "dir");
  }

  let crashDumpsPath = "";
  let willQuit: (() => void) | undefined;
  let processExit: (() => void) | undefined;
  const crashReporter = createCrashReporter();
  const processCrashReporter = createCrashReporter();
  const policy = installEnterpriseCrashDataPolicy({
    app: {
      getPath: () => tempRoot,
      once(_event, listener) {
        willQuit = listener;
      },
      setPath(_name, path) {
        crashDumpsPath = path;
      }
    },
    crashReporter,
    isProcessAlive: (processId) => processId === 7002,
    processId: 7003,
    processCrashReporter,
    registerProcessExitListener(listener) {
      processExit = listener;
    }
  });

  assert.equal(crashDumpsPath, policy.crashDumpsPath);
  if (process.platform !== "win32") {
    assert.equal(statSync(policy.crashDumpsPath).mode & 0o777, 0o700);
  }
  assert.throws(() => accessSync(stalePath));
  assert.doesNotThrow(() => accessSync(livePath));
  assert.doesNotThrow(() => accessSync(unrelatedPath));
  if (process.platform !== "win32") {
    assert.equal(lstatSync(linkedPath).isSymbolicLink(), true);
  }
  assertCrashReporterDisabled(crashReporter);
  assertCrashReporterDisabled(processCrashReporter);

  writeFileSync(join(policy.crashDumpsPath, "unexpected.dmp"), "fixture");
  willQuit?.();
  assert.throws(() => accessSync(policy.crashDumpsPath));
  processExit?.();
  policy.dispose();
});

test("enterprise crash data policy removes its directory when installation fails", async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "tutti-crash-policy-fail-"));
  t.after(() => rm(tempRoot, { force: true, recursive: true }));

  assert.throws(
    () =>
      installEnterpriseCrashDataPolicy({
        app: {
          getPath: () => tempRoot,
          once() {},
          setPath() {
            throw new Error("setPath failed");
          }
        },
        crashReporter: createCrashReporter(),
        registerProcessExitListener() {}
      }),
    /setPath failed/u
  );
  assert.deepEqual(
    readdirCrashDirectories(tempRoot),
    [],
    "failed initialization must not retain a crash directory"
  );
});

test("enterprise crash data policy handles one shared crash reporter surface", async (t) => {
  const tempRoot = mkdtempSync(join(tmpdir(), "tutti-crash-policy-shared-"));
  t.after(() => rm(tempRoot, { force: true, recursive: true }));
  const crashReporter = createCrashReporter();

  const policy = installEnterpriseCrashDataPolicy({
    app: {
      getPath: () => tempRoot,
      once() {},
      setPath() {}
    },
    crashReporter,
    processCrashReporter: crashReporter,
    registerProcessExitListener() {}
  });

  assertCrashReporterDisabled(crashReporter);
  policy.dispose();
});

function createCrashReporter(): EnterpriseCrashReporterStartSurface {
  return { start() {} };
}

function assertCrashReporterDisabled(
  crashReporter: EnterpriseCrashReporterStartSurface
): void {
  assert.equal(typeof crashReporter.start, "function");
  assert.throws(
    () =>
      (crashReporter.start as (...args: never[]) => void).call(crashReporter),
    /Enterprise crash reporting is disabled\./u
  );
  const descriptor = Object.getOwnPropertyDescriptor(crashReporter, "start");
  assert.equal(descriptor?.configurable, false);
  assert.equal(descriptor?.writable, false);
}

function readdirCrashDirectories(tempRoot: string): string[] {
  return readdirSync(tempRoot).filter((name) =>
    name.startsWith(enterpriseCrashDirectoryPrefix)
  );
}
