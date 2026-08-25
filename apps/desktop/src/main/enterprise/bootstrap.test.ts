import assert from "node:assert/strict";
import test from "node:test";
import { createEnterpriseDesktopAuthentication } from "./bootstrap.ts";
import type { EnterpriseOIDCSession } from "./oidc.ts";

function createSession(overrides: Partial<EnterpriseOIDCSession> = {}): {
  calls: string[];
  session: EnterpriseOIDCSession;
} {
  const calls: string[] = [];
  return {
    calls,
    session: {
      callbackProtocolScheme: "tutti-enterprise",
      async beginAuthentication() {
        calls.push("begin");
        return "https://id.example.test/auth";
      },
      async completeCallback() {
        calls.push("callback");
        return "subject-1";
      },
      getAccessToken() {
        return null;
      },
      async getValidAccessToken() {
        return null;
      },
      getSubject() {
        return null;
      },
      async logout() {},
      matchesCallbackUrl(url) {
        return url.startsWith("tutti-enterprise://oidc/callback");
      },
      async restore() {
        calls.push("restore");
        return false;
      },
      subscribeAuthorizationInvalidation() {
        return () => undefined;
      },
      async waitForAuthorizationCleanup() {},
      ...overrides
    }
  };
}

test("enterprise desktop authentication waits for the PKCE callback", async () => {
  const { calls, session } = createSession();
  const authentication = createEnterpriseDesktopAuthentication(session);
  let prepared = false;
  const prepare = authentication.prepare().then(() => {
    prepared = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["restore", "begin"]);
  assert.equal(prepared, false);
  assert.equal(
    authentication.handleCallbackUrl("https://unrelated.test"),
    false
  );
  assert.equal(
    authentication.handleCallbackUrl(
      "tutti-enterprise://oidc/callback?code=code&state=state"
    ),
    true
  );
  await prepare;
  assert.equal(prepared, true);
  assert.deepEqual(calls, ["restore", "begin", "callback"]);
});

test("enterprise desktop authentication reuses restored credentials", async () => {
  const { calls, session } = createSession({
    async restore() {
      calls.push("restore");
      return true;
    }
  });
  await createEnterpriseDesktopAuthentication(session).prepare();
  assert.deepEqual(calls, ["restore"]);
});

test("enterprise desktop authentication retries interactively after refresh revocation", async () => {
  const { calls, session } = createSession({
    async restore() {
      calls.push("restore");
      throw new Error("refresh revoked");
    }
  });
  const authentication = createEnterpriseDesktopAuthentication(session);
  const prepared = authentication.prepare();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ["restore", "begin"]);
  authentication.handleCallbackUrl(
    "tutti-enterprise://oidc/callback?code=code&state=state"
  );
  await prepared;
});

test("enterprise desktop authentication consumes duplicate callback delivery once", async () => {
  let callbacks = 0;
  let releaseCallback!: () => void;
  const callbackWait = new Promise<void>((resolve) => {
    releaseCallback = resolve;
  });
  const { session } = createSession({
    async completeCallback() {
      callbacks += 1;
      await callbackWait;
      return "subject-1";
    }
  });
  const authentication = createEnterpriseDesktopAuthentication(session);
  const prepared = authentication.prepare();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const callback = "tutti-enterprise://oidc/callback?code=code&state=state";
  assert.equal(authentication.handleCallbackUrl(callback), true);
  assert.equal(authentication.handleCallbackUrl(callback), true);
  assert.equal(callbacks, 1);
  releaseCallback();
  await prepared;
});

test("enterprise desktop authentication forwards logout invalidation synchronously", async () => {
  let notify: ((reason: "logout") => void) | undefined;
  const { calls, session } = createSession({
    async logout() {
      calls.push("logout");
    },
    subscribeAuthorizationInvalidation(listener) {
      notify = listener as (reason: "logout") => void;
      return () => {
        calls.push("unsubscribe");
      };
    }
  });
  const authentication = createEnterpriseDesktopAuthentication(session);
  const invalidations: string[] = [];
  const unsubscribe = authentication.subscribeAuthorizationInvalidation(
    (reason) => {
      invalidations.push(reason);
    }
  );

  notify?.("logout");
  assert.deepEqual(invalidations, ["logout"]);
  await authentication.logout();
  unsubscribe();
  assert.deepEqual(calls, ["logout", "unsubscribe"]);
});
