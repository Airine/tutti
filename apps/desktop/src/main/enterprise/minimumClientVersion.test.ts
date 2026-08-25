import assert from "node:assert/strict";
import test from "node:test";
import {
  DesktopMinimumClientVersionError,
  desktopClientVersionSatisfiesMinimum,
  enforceDesktopMinimumClientVersion
} from "./minimumClientVersion.ts";

test("desktop minimum version compares stable and prerelease versions", () => {
  assert.equal(
    desktopClientVersionSatisfiesMinimum({
      currentVersion: "1.2.3",
      minimumVersion: "1.2.3"
    }),
    true
  );
  assert.equal(
    desktopClientVersionSatisfiesMinimum({
      currentVersion: "1.3.0",
      minimumVersion: "1.2.3"
    }),
    true
  );
  assert.equal(
    desktopClientVersionSatisfiesMinimum({
      currentVersion: "1.2.3-rc.1",
      minimumVersion: "1.2.3"
    }),
    false
  );
  assert.equal(
    desktopClientVersionSatisfiesMinimum({
      currentVersion: "1.0.0-A",
      minimumVersion: "1.0.0-a"
    }),
    false,
    "SemVer prerelease comparison is ASCII and case-sensitive"
  );
  assert.equal(
    desktopClientVersionSatisfiesMinimum({
      currentVersion: "development",
      minimumVersion: "1.2.3"
    }),
    false
  );
});

test("obsolete desktop invokes enterprise update handling then still fails closed", async () => {
  const calls: unknown[] = [];
  await assert.rejects(
    enforceDesktopMinimumClientVersion({
      currentVersion: "1.0.0",
      minimumVersion: "2.0.0",
      async handleRequiredUpdate(input) {
        calls.push(input);
      }
    }),
    (error: unknown) => {
      assert.equal(error instanceof DesktopMinimumClientVersionError, true);
      return true;
    }
  );
  assert.deepEqual(calls, [
    { currentVersion: "1.0.0", minimumVersion: "2.0.0" }
  ]);
});

test("current desktop does not invoke forced update handling", async () => {
  let called = false;
  await enforceDesktopMinimumClientVersion({
    currentVersion: "2.0.0",
    minimumVersion: "1.0.0",
    async handleRequiredUpdate() {
      called = true;
    }
  });
  assert.equal(called, false);
});
