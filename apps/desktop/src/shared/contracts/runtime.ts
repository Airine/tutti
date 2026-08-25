import {
  assignmentClientCapabilities,
  type AssignmentClientCapability
} from "@tutti-os/sandbox-assignment-contracts";

export type DesktopRuntimeMode = "local" | "remote";

export interface LocalBackendConfig {
  accessToken: string;
  baseUrl: string;
}

export const remoteDesktopCapabilities = assignmentClientCapabilities;

export type RemoteDesktopCapability = AssignmentClientCapability;

export interface RemoteDesktopNetworkPolicy {
  apiBaseUrl: string;
  assignmentId: string;
  capabilities: readonly RemoteDesktopCapability[];
  allowedWebSocketOrigins: readonly string[];
  previewBaseUrl?: string;
}

export const remoteBackendConfigSchemaVersion = 1 as const;

export type RemoteBackendConfigSchemaVersion =
  typeof remoteBackendConfigSchemaVersion;

export const remoteDesktopRuntimeArgument = "--tutti-runtime-mode=remote";
export const remoteDesktopCapabilitiesArgumentPrefix =
  "--tutti-remote-capabilities=";
export const remoteDesktopWatermarkArgumentPrefix = "--tutti-remote-watermark=";

export interface RemoteBackendConfig {
  assignmentId: string;
  apiBaseUrl: string;
  wsTicketUrl: string;
  previewBaseUrl: string;
  capabilities: readonly RemoteDesktopCapability[];
  minimumClientVersion: string;
  schemaVersion: RemoteBackendConfigSchemaVersion;
  watermarkText: string;
}

export function encodeRemoteDesktopCapabilitiesArgument(
  capabilities: readonly RemoteDesktopCapability[]
): string {
  return `${remoteDesktopCapabilitiesArgumentPrefix}${capabilities.join(",")}`;
}

export function parseRemoteDesktopCapabilitiesArgument(
  argv: readonly string[]
): RemoteDesktopCapability[] {
  const encoded = findSingleRemoteDesktopArgument(
    argv,
    remoteDesktopCapabilitiesArgumentPrefix
  );
  if (!encoded) {
    return [];
  }
  const allowed = new Set<string>(remoteDesktopCapabilities);
  const result: RemoteDesktopCapability[] = [];
  const seen = new Set<RemoteDesktopCapability>();
  for (const value of encoded
    .slice(remoteDesktopCapabilitiesArgumentPrefix.length)
    .split(",")) {
    if (!allowed.has(value)) {
      return [];
    }
    const capability = value as RemoteDesktopCapability;
    if (!seen.has(capability)) {
      seen.add(capability);
      result.push(capability);
    }
  }
  return result;
}

export function encodeRemoteDesktopWatermarkArgument(text: string): string {
  return `${remoteDesktopWatermarkArgumentPrefix}${encodeURIComponent(text)}`;
}

export function parseRemoteDesktopWatermarkArgument(
  argv: readonly string[]
): string {
  const encoded = findSingleRemoteDesktopArgument(
    argv,
    remoteDesktopWatermarkArgumentPrefix
  );
  if (!encoded) {
    return "";
  }
  try {
    return decodeURIComponent(
      encoded.slice(remoteDesktopWatermarkArgumentPrefix.length)
    );
  } catch {
    return "";
  }
}

function findSingleRemoteDesktopArgument(
  argv: readonly string[],
  prefix: string
): string | undefined {
  const matches = argv.filter((value) => value.startsWith(prefix));
  return matches.length === 1 ? matches[0] : undefined;
}

export type DesktopBackendConfig =
  | ({ mode: "local" } & LocalBackendConfig)
  | ({ mode: "remote" } & RemoteBackendConfig);
