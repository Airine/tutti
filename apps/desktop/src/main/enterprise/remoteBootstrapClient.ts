import type { RemoteBackendConfig } from "../../shared/contracts/runtime.ts";
import { normalizeRemoteBackendConfig } from "../desktopRemoteBackendConfig.ts";

const maximumBootstrapResponseBytes = 64 * 1024;

export interface EnterpriseRemoteBootstrapClient {
  resolve(input: {
    accessToken: string;
    signal?: AbortSignal;
  }): Promise<RemoteBackendConfig>;
}

export interface CreateEnterpriseRemoteBootstrapClientInput {
  fetch?: typeof globalThis.fetch;
  gatewayBaseUrl: string;
}

/**
 * Resolves the assignment selected by the trusted Gateway for the current
 * OIDC subject. The server controls assignment policy, while the packaged
 * product still pins the only network origin/path prefix it will trust.
 */
export function createEnterpriseRemoteBootstrapClient({
  fetch = globalThis.fetch,
  gatewayBaseUrl,
}: CreateEnterpriseRemoteBootstrapClientInput): EnterpriseRemoteBootstrapClient {
  const gateway = normalizeTrustedGatewayBaseUrl(gatewayBaseUrl);
  const bootstrapUrl = `${gateway}/api/v1/desktop/bootstrap`;

  return Object.freeze({
    async resolve(input: { accessToken: string; signal?: AbortSignal }) {
      const accessToken = validateAccessToken(input.accessToken);
      let response: Response;
      try {
        response = await fetch(bootstrapUrl, {
          cache: "no-store",
          credentials: "omit",
          headers: { Authorization: `Bearer ${accessToken}` },
          method: "GET",
          redirect: "error",
          signal: input.signal,
        });
      } catch {
        throw new Error("Enterprise remote bootstrap request failed.");
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error("Enterprise remote bootstrap request failed.");
      }
      const value = await readBoundedJson(response);
      const config = normalizeRemoteBackendConfig(value);
      assertTrustedAssignmentEndpoints(config, gateway);
      return config;
    },
  });
}

function normalizeTrustedGatewayBaseUrl(value: string): string {
  if (typeof value !== "string" || value.trim() !== value) {
    throw new Error("Enterprise Gateway base URL is invalid.");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Enterprise Gateway base URL is invalid.");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.hostname ||
    url.pathname === "/" ||
    url.pathname.endsWith("/")
  ) {
    throw new Error("Enterprise Gateway base URL is invalid.");
  }
  return url.toString().replace(/\/$/u, "");
}

function validateAccessToken(value: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 16 * 1024 ||
    !/^[A-Za-z0-9._~-]+$/u.test(value)
  ) {
    throw new Error("Enterprise access token is invalid.");
  }
  return value;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (
    !/^application\/json(?:\s*;|$)/iu.test(contentType) ||
    (Number.isFinite(declaredLength) &&
      declaredLength > maximumBootstrapResponseBytes)
  ) {
    await response.body?.cancel();
    throw new Error("Enterprise remote bootstrap response is invalid.");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maximumBootstrapResponseBytes) {
    throw new Error("Enterprise remote bootstrap response is invalid.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Enterprise remote bootstrap response is invalid.");
  }
}

function assertTrustedAssignmentEndpoints(
  config: Readonly<RemoteBackendConfig>,
  gateway: string,
): void {
  const encodedAssignmentId = encodeURIComponent(config.assignmentId);
  const expectedApiBaseUrl = `${gateway}/api/v1/assignments/${encodedAssignmentId}`;
  if (
    config.apiBaseUrl !== expectedApiBaseUrl ||
    config.wsTicketUrl !== `${expectedApiBaseUrl}/ws-ticket-v1` ||
    config.previewBaseUrl !== `${gateway}/preview/${encodedAssignmentId}/`
  ) {
    throw new Error("Enterprise remote bootstrap escaped the trusted Gateway.");
  }
}
