import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopRemoteAuthorizationLease } from "../desktopRemoteAuthorization.ts";
import { createRemoteAuthorizationCleanupController } from "./remoteAuthorizationCleanup.ts";

test("remote authorization cleanup closes resources and windows synchronously", async () => {
  const authorization = createDesktopRemoteAuthorizationLease();
  const events: string[] = [];
  let releaseSessionCleanup!: () => void;
  const sessionCleanupWait = new Promise<void>((resolve) => {
    releaseSessionCleanup = resolve;
  });
  const controller = createRemoteAuthorizationCleanupController({
    authorization,
    async clearSessionData() {
      events.push("session:start");
      await sessionCleanupWait;
      events.push("session:done");
    },
    destroyWindows() {
      events.push("windows:destroy");
    },
    logger: { warn() {} }
  });
  controller.register({
    dispose() {
      events.push("stream:dispose");
    }
  });

  authorization.invalidate("logout");

  assert.equal(controller.isInvalidated(), true);
  assert.deepEqual(events, [
    "stream:dispose",
    "windows:destroy",
    "session:start"
  ]);
  controller.register({
    dispose() {
      events.push("late:dispose");
    }
  });
  assert.equal(events.at(-1), "late:dispose");

  releaseSessionCleanup();
  await sessionCleanupWait;
  await Promise.resolve();
  assert.equal(events.includes("session:done"), true);
});

test("remote authorization cleanup is idempotent and isolates cleanup failures", async () => {
  const authorization = createDesktopRemoteAuthorizationLease();
  const warnings: string[] = [];
  const events: string[] = [];
  const controller = createRemoteAuthorizationCleanupController({
    authorization,
    async clearSessionData() {
      events.push("session");
      throw new Error("clear failed");
    },
    destroyWindows() {
      events.push("windows");
      throw new Error("destroy failed");
    },
    logger: {
      warn(message) {
        warnings.push(message);
      }
    }
  });
  controller.register({
    dispose() {
      events.push("resource");
      throw new Error("dispose failed");
    }
  });

  assert.doesNotThrow(() => authorization.invalidate("runtime_stop"));
  controller.dispose();
  controller.dispose();
  await Promise.resolve();

  assert.deepEqual(events, ["resource", "windows", "session"]);
  assert.deepEqual(warnings, [
    "remote authorization resource cleanup failed",
    "remote authorization window cleanup failed",
    "remote authorization session cleanup failed"
  ]);
});

test("remote authorization cleanup continues when diagnostics also fail", async () => {
  const authorization = createDesktopRemoteAuthorizationLease();
  const events: string[] = [];
  const controller = createRemoteAuthorizationCleanupController({
    authorization,
    async clearSessionData() {
      events.push("session");
    },
    destroyWindows() {
      events.push("windows");
    },
    logger: {
      warn() {
        throw new Error("logger failed");
      }
    }
  });
  controller.register({
    dispose() {
      events.push("resource:failed");
      throw new Error("resource failed");
    }
  });
  controller.register({
    dispose() {
      events.push("resource:continued");
    }
  });

  assert.doesNotThrow(() =>
    authorization.invalidate("update_readiness_failed")
  );
  await Promise.resolve();

  assert.deepEqual(events, [
    "resource:failed",
    "resource:continued",
    "windows",
    "session"
  ]);
  assert.doesNotThrow(() => controller.dispose());
  assert.doesNotThrow(() => controller.dispose());
});
