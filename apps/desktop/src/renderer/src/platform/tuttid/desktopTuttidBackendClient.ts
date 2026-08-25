import {
  createTuttidClient,
  type TuttidClient
} from "@tutti-os/client-tuttid-ts";
import type { DesktopBackendConfig } from "@shared/contracts/ipc";
import { createDesktopRemoteRestFetch } from "./desktopRemoteRestFetch.ts";

export interface DesktopTuttidBackendClientOptions {
  beforeRemoteRetry(): Promise<void>;
}

export function desktopBackendConfigsShareClient(
  left: DesktopBackendConfig,
  right: DesktopBackendConfig
): boolean {
  if (left.mode !== right.mode) {
    return false;
  }
  if (left.mode === "local" && right.mode === "local") {
    return (
      left.baseUrl === right.baseUrl && left.accessToken === right.accessToken
    );
  }
  if (left.mode === "remote" && right.mode === "remote") {
    return (
      left.apiBaseUrl === right.apiBaseUrl &&
      left.assignmentId === right.assignmentId &&
      left.minimumClientVersion === right.minimumClientVersion &&
      left.previewBaseUrl === right.previewBaseUrl &&
      left.schemaVersion === right.schemaVersion &&
      left.watermarkText === right.watermarkText &&
      left.wsTicketUrl === right.wsTicketUrl &&
      remoteCapabilitiesEqual(left.capabilities, right.capabilities)
    );
  }
  return false;
}

export function createTuttidClientForDesktopBackend(
  config: DesktopBackendConfig,
  options: DesktopTuttidBackendClientOptions
): TuttidClient {
  if (config.mode === "local") {
    return createTuttidClient({
      auth: config.accessToken,
      baseUrl: config.baseUrl,
      fetch: globalThis.fetch.bind(globalThis)
    });
  }

  return createTuttidClient({
    baseUrl: config.apiBaseUrl,
    fetch: createDesktopRemoteRestFetch({
      apiBaseUrl: config.apiBaseUrl,
      beforeRetry: options.beforeRemoteRetry
    })
  });
}

function remoteCapabilitiesEqual(
  left: readonly string[],
  right: readonly string[]
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const leftSorted = [...left].sort();
  const rightSorted = [...right].sort();
  return leftSorted.every(
    (capability, index) => capability === rightSorted[index]
  );
}
