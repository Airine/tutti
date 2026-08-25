import assert from "node:assert/strict";
import test from "node:test";
import { createEnterpriseSignOutCommand } from "./signOut.ts";

test("enterprise sign out waits for authorization cleanup before quitting", async () => {
  const events: string[] = [];
  const signOut = createEnterpriseSignOutCommand({
    authentication: {
      async logout() {
        events.push("logout");
      },
      async waitForAuthorizationCleanup() {
        events.push("cleanup");
      }
    },
    logger: { warn() {} },
    quit() {
      events.push("quit");
    }
  });

  await signOut();

  assert.deepEqual(events, ["logout", "cleanup", "quit"]);
});

test("enterprise sign out is single-flight", async () => {
  let logouts = 0;
  let releaseLogout!: () => void;
  const logoutWait = new Promise<void>((resolve) => {
    releaseLogout = resolve;
  });
  const signOut = createEnterpriseSignOutCommand({
    authentication: {
      async logout() {
        logouts += 1;
        await logoutWait;
      },
      async waitForAuthorizationCleanup() {}
    },
    logger: { warn() {} },
    quit() {}
  });

  const first = signOut();
  const second = signOut();
  assert.equal(first, second);
  assert.equal(logouts, 1);

  releaseLogout();
  await first;
});

test("enterprise sign out exits after logout and cleanup failures", async () => {
  const warnings: string[] = [];
  const events: string[] = [];
  const signOut = createEnterpriseSignOutCommand({
    authentication: {
      async logout() {
        events.push("logout");
        throw new Error("revocation unavailable");
      },
      async waitForAuthorizationCleanup() {
        events.push("cleanup");
        throw new Error("cleanup unavailable");
      }
    },
    logger: {
      warn(message) {
        warnings.push(message);
      }
    },
    quit() {
      events.push("quit");
    }
  });

  await signOut();

  assert.deepEqual(events, ["logout", "cleanup", "quit"]);
  assert.deepEqual(warnings, [
    "enterprise sign out cleanup failed",
    "enterprise authorization cleanup did not finish before exit"
  ]);
});

test("enterprise sign out has a hard deadline for injected cleanup hangs", async () => {
  const warnings: Array<{
    fields?: Record<string, unknown>;
    message: string;
  }> = [];
  const events: string[] = [];
  const signOut = createEnterpriseSignOutCommand({
    authentication: {
      async logout() {
        events.push("logout");
        return new Promise<never>(() => undefined);
      },
      async waitForAuthorizationCleanup() {
        events.push("cleanup");
      }
    },
    logger: {
      warn(message, fields) {
        warnings.push({ fields, message });
      }
    },
    quit() {
      events.push("quit");
    },
    timeoutMs: 10
  });

  await signOut();

  assert.deepEqual(events, ["logout", "quit"]);
  assert.deepEqual(warnings, [
    {
      fields: { error: "OIDC sign out cleanup timed out." },
      message: "enterprise authorization cleanup did not finish before exit"
    }
  ]);
});

test("enterprise sign out rejects invalid hard deadlines", () => {
  const input = {
    authentication: {
      async logout() {},
      async waitForAuthorizationCleanup() {}
    },
    logger: { warn() {} },
    quit() {}
  };
  for (const timeoutMs of [0, -1, 60_001, 1.5, Number.NaN]) {
    assert.throws(
      () => createEnterpriseSignOutCommand({ ...input, timeoutMs }),
      /between 1 and 60000 milliseconds/u
    );
  }
});
