import assert from "node:assert/strict";
import test from "node:test";
import { normalizeDesktopAgentEnvironmentIssueReport } from "./desktopRemoteDiagnostics.ts";

const validReport = {
  accountPresent: true,
  adapterInstalled: true,
  adapterRequiredVersion: "1.0.0",
  adapterTarget: "codex",
  adapterVersion: "1.0.0",
  apiEndpoint: "https://api.example.test",
  authenticated: true,
  availabilityStatus: "ready",
  cliInstalled: true,
  cliPath: "/workspace/bin/codex",
  cliVersion: "1.0.0",
  clientTimestamp: 1749124800000,
  consentGiven: true,
  networkApiStatus: "reachable",
  networkProxyConfigured: null,
  networkProxyReachable: null,
  networkRegistryReachable: true,
  provider: "codex",
  proxyUrl: "",
  reasonCode: "",
  registryEndpoint: "https://registry.example.test"
};

test("Remote diagnostics normalizer strips no fields and preserves the explicit contract", () => {
  assert.deepEqual(
    normalizeDesktopAgentEnvironmentIssueReport(validReport),
    validReport
  );
});

test("Remote diagnostics normalizer rejects consent omissions and extra fields", () => {
  assert.throws(() =>
    normalizeDesktopAgentEnvironmentIssueReport({
      ...validReport,
      consentGiven: false
    })
  );
  assert.throws(() =>
    normalizeDesktopAgentEnvironmentIssueReport({
      ...validReport,
      accountEmail: "person@example.test"
    })
  );
});

test("Remote diagnostics normalizer rejects control characters and invalid booleans", () => {
  assert.throws(() =>
    normalizeDesktopAgentEnvironmentIssueReport({
      ...validReport,
      cliPath: "/workspace/\u0000codex"
    })
  );
  assert.throws(() =>
    normalizeDesktopAgentEnvironmentIssueReport({
      ...validReport,
      authenticated: "true"
    })
  );
});
