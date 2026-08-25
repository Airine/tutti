import assert from "node:assert/strict";
import test from "node:test";
import {
  assertDesktopElectronCommandLineIsSafe,
  findDesktopElectronCommandLineViolation,
  type DesktopElectronCommandLinePolicyInput
} from "./desktopElectronCommandLinePolicy.ts";

const closedPolicy: DesktopElectronCommandLinePolicyInput = {
  argv: ["Tutti"],
  environment: {},
  hasInjectedBackendRuntime: false,
  isPackaged: true,
  runtimeMode: "local"
};

test("packaged desktop rejects command-line switches that expose or weaken Electron", () => {
  for (const argument of [
    "--remote-debugging-port=9222",
    "--REMOTE-DEBUGGING-PIPE",
    "--inspect-brk=0",
    "--js-flags=--expose-gc",
    "--no-sandbox",
    "--disable-web-security",
    "--ignore-certificate-errors",
    "--no-proxy-server",
    "--proxy-bypass-list=<-loopback>",
    "--load-extension=/tmp/hostile",
    "--tutti-remote-watermark=forged",
    "--tutti-remote-capabilities=agent,files",
    "--user-data-dir=/tmp/hostile",
    "--log-net-log=/tmp/net-log.json",
    "--ssl-key-log-file=/tmp/keys"
  ]) {
    assert.equal(
      findDesktopElectronCommandLineViolation({
        ...closedPolicy,
        argv: ["Tutti", argument]
      })?.kind,
      "switch",
      argument
    );
  }
});

test("closed policy also checks switches appended before desktop bootstrap", () => {
  assert.deepEqual(
    findDesktopElectronCommandLineViolation({
      ...closedPolicy,
      hasCommandLineSwitch: (name) => name === "remote-debugging-port"
    }),
    { kind: "switch", name: "remote-debugging-port" }
  );
});

test("closed policy does not confuse Chromium-owned feature switches with user argv", () => {
  assert.equal(
    findDesktopElectronCommandLineViolation({
      ...closedPolicy,
      hasCommandLineSwitch: (name) =>
        name === "enable-features" || name === "disable-features"
    }),
    undefined
  );
  assert.deepEqual(
    findDesktopElectronCommandLineViolation({
      ...closedPolicy,
      argv: ["Tutti", "--disable-features=SiteIsolation"]
    }),
    { kind: "switch", name: "disable-features" }
  );
});

test("closed policy rejects diagnostic and key-log environment injection", () => {
  for (const name of [
    "NODE_OPTIONS",
    "NODE_DEBUG",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "SSLKEYLOGFILE",
    "ELECTRON_ENABLE_LOGGING",
    "ELECTRON_RUN_AS_NODE",
    "TUTTI_ELECTRON_REMOTE_DEBUGGING_PORT",
    "TUTTI_APP_UPDATE_MOCK"
  ]) {
    assert.deepEqual(
      findDesktopElectronCommandLineViolation({
        ...closedPolicy,
        environment: { [name]: " hostile-value " }
      }),
      { kind: "environment", name }
    );
  }
});

test("closed policy accepts only the production Tutti environment", () => {
  assert.equal(
    findDesktopElectronCommandLineViolation({
      ...closedPolicy,
      environment: { TUTTI_ENV: " production " }
    }),
    undefined
  );
  assert.deepEqual(
    findDesktopElectronCommandLineViolation({
      ...closedPolicy,
      environment: { TUTTI_ENV: "development" }
    }),
    { kind: "environment", name: "TUTTI_ENV" }
  );
});

test("closed policy preserves ordinary launch and login callback arguments", () => {
  assert.equal(
    findDesktopElectronCommandLineViolation({
      ...closedPolicy,
      argv: [
        "/Applications/Tutti.app/Contents/MacOS/Tutti",
        "--disable-gpu",
        "tutti-enterprise://oidc/callback?code=code&state=state"
      ]
    }),
    undefined
  );
});

test("Remote and injected runtime compositions enforce the policy when unpackaged", () => {
  for (const input of [
    {
      hasInjectedBackendRuntime: true,
      runtimeMode: "local" as const
    },
    {
      hasInjectedBackendRuntime: true,
      runtimeMode: "remote" as const
    }
  ]) {
    assert.throws(
      () =>
        assertDesktopElectronCommandLineIsSafe({
          ...closedPolicy,
          ...input,
          argv: ["electron", "--remote-debugging-port=0"],
          isPackaged: false
        }),
      /unsafe Electron switch remote-debugging-port/u
    );
  }
});

test("unpackaged default Local composition keeps explicit developer diagnostics", () => {
  assert.equal(
    findDesktopElectronCommandLineViolation({
      ...closedPolicy,
      argv: ["electron", "--remote-debugging-port=9222"],
      environment: { NODE_OPTIONS: "--inspect=0" },
      isPackaged: false
    }),
    undefined
  );
});

test("rejection never copies a hostile switch value into the startup error", () => {
  const canary = "secret-value-must-not-cross";
  assert.throws(
    () =>
      assertDesktopElectronCommandLineIsSafe({
        ...closedPolicy,
        argv: ["Tutti", `--remote-debugging-port=${canary}`]
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /remote-debugging-port/u);
      assert.doesNotMatch(error.message, new RegExp(canary, "u"));
      return true;
    }
  );
});
