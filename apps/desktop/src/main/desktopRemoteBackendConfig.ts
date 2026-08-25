import type {
  DesktopBackendConfig,
  RemoteBackendConfig,
  RemoteDesktopCapability,
  RemoteDesktopNetworkPolicy
} from "../shared/contracts/runtime.ts";
import {
  remoteBackendConfigSchemaVersion,
  remoteDesktopCapabilities
} from "../shared/contracts/runtime.ts";

export function normalizeRemoteBackendConfig(
  input: unknown
): RemoteBackendConfig {
  if (!isRemoteBackendConfigRecord(input)) {
    throw new Error("Remote backend config must be an object.");
  }
  const config = input;
  assertExactRemoteBackendConfigKeys(config);
  if (config.schemaVersion !== remoteBackendConfigSchemaVersion) {
    throw new Error("Remote backend config schemaVersion is unsupported.");
  }
  if (!Array.isArray(config.capabilities)) {
    throw new Error("Remote backend capabilities must be an array.");
  }
  const assignmentId = validateRemoteAssignmentId(config.assignmentId);

  return {
    assignmentId,
    apiBaseUrl: validateRemoteBackendUrl(config.apiBaseUrl, "apiBaseUrl"),
    wsTicketUrl: validateRemoteBackendUrl(config.wsTicketUrl, "wsTicketUrl"),
    previewBaseUrl: validateRemoteBackendUrl(
      config.previewBaseUrl,
      "previewBaseUrl"
    ),
    capabilities: normalizeRemoteDesktopCapabilities(config.capabilities),
    minimumClientVersion: validateDesktopVersion(
      config.minimumClientVersion,
      "minimumClientVersion"
    ),
    schemaVersion: remoteBackendConfigSchemaVersion,
    watermarkText: validateRemoteWatermarkText(config.watermarkText)
  };
}

function isRemoteBackendConfigRecord(value: unknown): value is Record<
  string,
  unknown
> & {
  apiBaseUrl: string;
  assignmentId: string;
  capabilities: unknown[];
  minimumClientVersion: string;
  previewBaseUrl: string;
  schemaVersion: unknown;
  watermarkText: string;
  wsTicketUrl: string;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return [
    "apiBaseUrl",
    "assignmentId",
    "minimumClientVersion",
    "previewBaseUrl",
    "watermarkText",
    "wsTicketUrl"
  ].every((key) => typeof record[key] === "string");
}

const remoteBackendConfigKeys = new Set([
  "apiBaseUrl",
  "assignmentId",
  "capabilities",
  "minimumClientVersion",
  "previewBaseUrl",
  "schemaVersion",
  "watermarkText",
  "wsTicketUrl"
]);

function assertExactRemoteBackendConfigKeys(
  config: Record<string, unknown>
): void {
  const keys = Object.keys(config);
  if (
    keys.length !== remoteBackendConfigKeys.size ||
    keys.some((key) => !remoteBackendConfigKeys.has(key))
  ) {
    throw new Error(
      "Remote backend config fields do not match schemaVersion 1."
    );
  }
}

const remoteDesktopCapabilitySet = new Set<string>(remoteDesktopCapabilities);

function normalizeRemoteDesktopCapabilities(
  values: readonly unknown[]
): RemoteDesktopCapability[] {
  const normalized: RemoteDesktopCapability[] = [];
  const seen = new Set<RemoteDesktopCapability>();
  for (const value of values) {
    if (typeof value !== "string") {
      throw new Error("Remote backend capability must be a string.");
    }
    const capability = value.trim();
    if (!remoteDesktopCapabilitySet.has(capability)) {
      throw new Error(
        `Remote backend capability is unsupported: ${capability}`
      );
    }
    const typedCapability = capability as RemoteDesktopCapability;
    if (!seen.has(typedCapability)) {
      seen.add(typedCapability);
      normalized.push(typedCapability);
    }
  }
  return normalized;
}

function validateDesktopVersion(value: string, field: string): string {
  const normalized = value.trim();
  const match = normalized.match(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/u
  );
  const core = match?.slice(1, 4).map((component) => Number(component)) ?? [];
  const prerelease = match?.[4]?.split(".") ?? [];
  if (
    !match ||
    core.some((component) => !Number.isSafeInteger(component)) ||
    prerelease.some(
      (component) =>
        component.length === 0 ||
        (/^\d+$/u.test(component) &&
          component.length > 1 &&
          component.startsWith("0"))
    )
  ) {
    throw new Error(`Remote backend ${field} must be a semantic version.`);
  }
  return normalized;
}

function validateRemoteAssignmentId(value: string): string {
  const normalized = value.trim();
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(normalized) ||
    normalized === "." ||
    normalized === ".."
  ) {
    throw new Error("Remote backend assignmentId is invalid.");
  }
  return normalized;
}

function validateRemoteWatermarkText(value: string): string {
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length > 256 ||
    containsASCIIControlCharacter(normalized)
  ) {
    throw new Error("Remote backend watermarkText is invalid.");
  }
  return normalized;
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

export function hasRemoteDesktopCapability(
  config: Pick<RemoteBackendConfig, "capabilities">,
  capability: RemoteDesktopCapability
): boolean {
  return config.capabilities.includes(capability);
}

export function requireRemoteDesktopCapability(
  config: Pick<RemoteBackendConfig, "capabilities">,
  capability: RemoteDesktopCapability
): void {
  if (!hasRemoteDesktopCapability(config, capability)) {
    throw new Error(
      `Remote desktop capability is not authorized: ${capability}`
    );
  }
}

function validateRemoteBackendUrl(value: string, field: string): string {
  const normalized = value.trim();
  if (!normalized || normalized !== value || value.length > 4_096) {
    throw new Error(`Remote backend ${field} must be an absolute HTTPS URL.`);
  }
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error(`Remote backend ${field} must be an absolute HTTPS URL.`);
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`Remote backend ${field} must be an absolute HTTPS URL.`);
  }
  return url.toString();
}

export function resolveDesktopRemoteNetworkPolicy(
  config:
    | RemoteBackendConfig
    | Extract<DesktopBackendConfig, { mode: "remote" }>
): RemoteDesktopNetworkPolicy {
  const normalized = normalizeRemoteBackendConfig(
    "mode" in config ? omitRemoteBackendMode(config) : config
  );
  const webSocketOrigin = new URL(
    validateRemoteBackendUrl(normalized.wsTicketUrl, "wsTicketUrl")
  );
  webSocketOrigin.protocol = "wss:";
  return {
    apiBaseUrl: normalized.apiBaseUrl,
    assignmentId: normalized.assignmentId,
    capabilities: [...normalized.capabilities],
    allowedWebSocketOrigins: [webSocketOrigin.origin],
    ...(hasRemoteDesktopCapability(normalized, "preview")
      ? { previewBaseUrl: normalized.previewBaseUrl }
      : {})
  };
}

function omitRemoteBackendMode(
  config: Extract<DesktopBackendConfig, { mode: "remote" }>
): RemoteBackendConfig {
  if (config.mode !== "remote") {
    throw new Error("Remote backend network policy requires Remote mode.");
  }
  const { mode: _mode, ...remoteConfig } = config;
  return remoteConfig;
}

export function copyRemoteBackendConfig(
  config: RemoteBackendConfig
): RemoteBackendConfig {
  return {
    assignmentId: config.assignmentId,
    apiBaseUrl: config.apiBaseUrl,
    wsTicketUrl: config.wsTicketUrl,
    previewBaseUrl: config.previewBaseUrl,
    capabilities: [...config.capabilities],
    minimumClientVersion: config.minimumClientVersion,
    schemaVersion: config.schemaVersion,
    watermarkText: config.watermarkText
  };
}
