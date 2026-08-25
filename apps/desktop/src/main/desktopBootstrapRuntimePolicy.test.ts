import assert from "node:assert/strict";
import test from "node:test";
import { resolveDesktopBootstrapRuntimeMode } from "./desktopBootstrapRuntimePolicy.ts";

test("desktop bootstrap keeps the default composition Local", () => {
  assert.equal(
    resolveDesktopBootstrapRuntimeMode({
      hasCreateBackendRuntime: false,
      hasEnterpriseAuthentication: false
    }),
    "local"
  );
});

test("desktop bootstrap requires an explicit mode for injected runtimes", () => {
  assert.throws(
    () =>
      resolveDesktopBootstrapRuntimeMode({
        hasCreateBackendRuntime: true,
        hasEnterpriseAuthentication: false
      }),
    /requires an explicit runtime mode/u
  );
});

test("desktop bootstrap requires the complete Remote authentication shape", () => {
  assert.throws(
    () =>
      resolveDesktopBootstrapRuntimeMode({
        declaredRuntimeMode: "remote",
        hasCreateBackendRuntime: false,
        hasEnterpriseAuthentication: true
      }),
    /requires an injected backend runtime/u
  );
  assert.throws(
    () =>
      resolveDesktopBootstrapRuntimeMode({
        declaredRuntimeMode: "remote",
        hasCreateBackendRuntime: true,
        hasEnterpriseAuthentication: false
      }),
    /requires enterprise authentication/u
  );
});

test("desktop bootstrap rejects enterprise authentication in Local mode", () => {
  assert.throws(
    () =>
      resolveDesktopBootstrapRuntimeMode({
        declaredRuntimeMode: "local",
        hasCreateBackendRuntime: false,
        hasEnterpriseAuthentication: true
      }),
    /only valid for Remote/u
  );
});

test("desktop bootstrap accepts an explicit complete Remote composition", () => {
  assert.equal(
    resolveDesktopBootstrapRuntimeMode({
      declaredRuntimeMode: "remote",
      hasCreateBackendRuntime: true,
      hasEnterpriseAuthentication: true
    }),
    "remote"
  );
});
