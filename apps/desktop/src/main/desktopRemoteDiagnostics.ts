import type { DesktopAgentEnvironmentIssueReport } from "../shared/contracts/ipc.ts";

const reportKeys = [
  "accountPresent",
  "adapterInstalled",
  "adapterRequiredVersion",
  "adapterTarget",
  "adapterVersion",
  "apiEndpoint",
  "authenticated",
  "availabilityStatus",
  "cliInstalled",
  "cliPath",
  "cliVersion",
  "clientTimestamp",
  "consentGiven",
  "networkApiStatus",
  "networkProxyConfigured",
  "networkProxyReachable",
  "networkRegistryReachable",
  "provider",
  "proxyUrl",
  "reasonCode",
  "registryEndpoint"
] as const satisfies readonly (keyof DesktopAgentEnvironmentIssueReport)[];

const reportKeySet = new Set<string>(reportKeys);

export function normalizeDesktopAgentEnvironmentIssueReport(
  value: unknown
): DesktopAgentEnvironmentIssueReport {
  if (!isRecord(value)) {
    throw new Error("Remote agent environment diagnostics must be an object.");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== reportKeys.length ||
    keys.some((key) => !reportKeySet.has(key))
  ) {
    throw new Error("Remote agent environment diagnostics fields are invalid.");
  }
  for (const key of [
    "accountPresent",
    "adapterInstalled",
    "authenticated",
    "cliInstalled"
  ] as const) {
    requireBoolean(value[key], key);
  }
  if (value.consentGiven !== true) {
    throw new Error("Remote agent environment diagnostics require consent.");
  }
  for (const key of [
    "networkProxyConfigured",
    "networkProxyReachable",
    "networkRegistryReachable"
  ] as const) {
    requireNullableBoolean(value[key], key);
  }
  if (
    !Number.isSafeInteger(value.clientTimestamp) ||
    (value.clientTimestamp as number) < 0
  ) {
    throw new Error(
      "Remote agent environment diagnostics clientTimestamp is invalid."
    );
  }
  for (const key of [
    "adapterRequiredVersion",
    "adapterVersion",
    "apiEndpoint",
    "availabilityStatus",
    "cliVersion",
    "networkApiStatus",
    "provider",
    "proxyUrl",
    "reasonCode",
    "registryEndpoint"
  ] as const) {
    requireBoundedText(value[key], key, 1_024);
  }
  requireBoundedText(value.adapterTarget, "adapterTarget", 2_048);
  requireBoundedText(value.cliPath, "cliPath", 2_048);

  return {
    accountPresent: value.accountPresent as boolean,
    adapterInstalled: value.adapterInstalled as boolean,
    adapterRequiredVersion: value.adapterRequiredVersion as string,
    adapterTarget: value.adapterTarget as string,
    adapterVersion: value.adapterVersion as string,
    apiEndpoint: value.apiEndpoint as string,
    authenticated: value.authenticated as boolean,
    availabilityStatus: value.availabilityStatus as string,
    cliInstalled: value.cliInstalled as boolean,
    cliPath: value.cliPath as string,
    cliVersion: value.cliVersion as string,
    clientTimestamp: value.clientTimestamp as number,
    consentGiven: true,
    networkApiStatus: value.networkApiStatus as string,
    networkProxyConfigured: value.networkProxyConfigured as boolean | null,
    networkProxyReachable: value.networkProxyReachable as boolean | null,
    networkRegistryReachable: value.networkRegistryReachable as boolean | null,
    provider: value.provider as string,
    proxyUrl: value.proxyUrl as string,
    reasonCode: value.reasonCode as string,
    registryEndpoint: value.registryEndpoint as string
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function requireBoolean(value: unknown, field: string): void {
  if (typeof value !== "boolean") {
    throw new Error(
      `Remote agent environment diagnostics ${field} is invalid.`
    );
  }
}

function requireNullableBoolean(value: unknown, field: string): void {
  if (value !== null && typeof value !== "boolean") {
    throw new Error(
      `Remote agent environment diagnostics ${field} is invalid.`
    );
  }
}

function requireBoundedText(
  value: unknown,
  field: string,
  maximumLength: number
): void {
  if (
    typeof value !== "string" ||
    value.length > maximumLength ||
    containsASCIIControlCharacter(value)
  ) {
    throw new Error(
      `Remote agent environment diagnostics ${field} is invalid.`
    );
  }
}

function containsASCIIControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return true;
    }
  }
  return false;
}
