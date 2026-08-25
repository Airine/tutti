import assert from "node:assert/strict";
import test from "node:test";
import type { EnterpriseDesktopComposition } from "./entrypoint.ts";
import {
  enterpriseDesktopProductProtocolScheme,
  enterpriseDesktopProductStartupFailureMessage,
  startEnterpriseDesktopProduct,
  startEnterpriseDesktopProductFromModule
} from "./productEntrypoint.ts";

test("enterprise product redacts product-module load failures", async () => {
  const events: string[] = [];
  await startEnterpriseDesktopProductFromModule({
    app: { exit: (code) => events.push(`exit:${code}`) },
    async bootstrap() {
      assert.fail("bootstrap must not run after module load failure");
    },
    async loadProductModule() {
      throw new Error("private module initialization secret");
    },
    reportFailure: (message) => events.push(`failure:${message}`)
  });
  assert.deepEqual(events, [
    `failure:${enterpriseDesktopProductStartupFailureMessage}`,
    "exit:1"
  ]);
  assert.doesNotMatch(
    events.join("\n"),
    /private module initialization secret/u
  );
});

test("enterprise product bounds a product module stalled by top-level await", async () => {
  const events: string[] = [];
  await startEnterpriseDesktopProductFromModule({
    app: { exit: (code) => events.push(`exit:${code}`) },
    async bootstrap() {
      assert.fail("bootstrap must not run after module load timeout");
    },
    loadProductModule: () => new Promise(() => {}),
    moduleLoadTimeoutMs: 5,
    reportFailure: (message) => events.push(`failure:${message}`)
  });
  assert.deepEqual(events, [
    `failure:${enterpriseDesktopProductStartupFailureMessage}`,
    "exit:1"
  ]);
});

test("enterprise product rejects a module without the fixed composition export", async () => {
  const events: string[] = [];
  await startEnterpriseDesktopProductFromModule({
    app: { exit: (code) => events.push(`exit:${code}`) },
    async bootstrap() {
      assert.fail("bootstrap must not run without the composition export");
    },
    async loadProductModule() {
      return {} as never;
    },
    reportFailure: (message) => events.push(`failure:${message}`)
  });
  assert.deepEqual(events, [
    `failure:${enterpriseDesktopProductStartupFailureMessage}`,
    "exit:1"
  ]);
});

test("enterprise product starts the fixed remote bootstrap synchronously", async () => {
  const events: string[] = [];
  const composition = createComposition();
  await startEnterpriseDesktopProduct({
    app: { exit: (code) => events.push(`exit:${code}`) },
    async bootstrap(options) {
      events.push(`bootstrap:${options.runtimeMode}`);
    },
    createComposition() {
      events.push("composition");
      return composition;
    },
    reportFailure: (message) => events.push(`failure:${message}`)
  });
  assert.deepEqual(events, ["composition", "bootstrap:remote"]);
});

test("enterprise product fails closed without exposing composition errors", async () => {
  const events: string[] = [];
  await startEnterpriseDesktopProduct({
    app: { exit: (code) => events.push(`exit:${code}`) },
    async bootstrap() {
      assert.fail("bootstrap must not run after composition failure");
    },
    createComposition() {
      throw new Error("private bootstrap secret");
    },
    reportFailure: (message) => events.push(`failure:${message}`)
  });
  assert.deepEqual(events, [
    `failure:${enterpriseDesktopProductStartupFailureMessage}`,
    "exit:1"
  ]);
  assert.doesNotMatch(events.join("\n"), /private bootstrap secret/u);
});

test("enterprise product fails closed on bootstrap rejection", async () => {
  const events: string[] = [];
  await startEnterpriseDesktopProduct({
    app: { exit: (code) => events.push(`exit:${code}`) },
    async bootstrap() {
      throw new Error("private Gateway response");
    },
    createComposition,
    reportFailure: (message) => events.push(`failure:${message}`)
  });
  assert.deepEqual(events, [
    `failure:${enterpriseDesktopProductStartupFailureMessage}`,
    "exit:1"
  ]);
  assert.doesNotMatch(events.join("\n"), /private Gateway response/u);
});

test("enterprise product rejects a composition with an undeclared callback scheme", async () => {
  const events: string[] = [];
  const base = createComposition();
  const composition: EnterpriseDesktopComposition = {
    ...base,
    authentication: {
      ...base.authentication,
      callbackProtocolScheme: "foreign-scheme"
    }
  };
  await startEnterpriseDesktopProduct({
    app: { exit: (code) => events.push(`exit:${code}`) },
    async bootstrap() {
      assert.fail("bootstrap must not run with a foreign callback scheme");
    },
    createComposition: () => composition,
    reportFailure: (message) => events.push(`failure:${message}`)
  });
  assert.deepEqual(events, [
    `failure:${enterpriseDesktopProductStartupFailureMessage}`,
    "exit:1"
  ]);
});

function createComposition(): EnterpriseDesktopComposition {
  return {
    authentication: {
      callbackProtocolScheme: enterpriseDesktopProductProtocolScheme,
      getValidAccessToken: async () => null,
      handleCallbackUrl: () => false,
      logout: async () => {},
      prepare: async () => {},
      subscribeAuthorizationInvalidation: () => () => {},
      waitForAuthorizationCleanup: async () => {}
    },
    bootstrapVerifier: {
      verifyRemoteBackendConfig: async () => {}
    },
    createEnterpriseUpdateService() {
      throw new Error("unused test update service");
    },
    createRemoteBackendRuntime() {
      throw new Error("unused test runtime");
    },
    handleRequiredClientUpdate: async () => {}
  };
}
