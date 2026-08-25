import { createHash } from "node:crypto";
import type { WebPreferences } from "electron";
import { encodeRemoteDesktopWatermarkArgument } from "../../shared/contracts/runtime.ts";
import {
  remoteUrlHasUnsafePath,
  remoteUrlPathHasUnsafeEncoding
} from "../../shared/remoteUrlPath.ts";

export interface RemotePreviewWindowRequest {
  method: string;
  resourceType: string;
  url: string;
}

export interface RemotePreviewWindowResponse extends RemotePreviewWindowRequest {
  statusCode: number;
}

export interface RemotePreviewWindowPolicy {
  previewBaseUrl: string;
}

export type RemotePreviewWindowWebPreferences = Pick<
  WebPreferences,
  | "additionalArguments"
  | "contextIsolation"
  | "devTools"
  | "nodeIntegration"
  | "partition"
  | "preload"
  | "sandbox"
  | "spellcheck"
  | "webviewTag"
>;

const previewMutationMethods = new Set([
  "DELETE",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT"
]);
const previewReadMethods = new Set(["GET", "HEAD"]);
const previewMutationResourceTypes = new Set(["mainFrame", "xhr"]);
const previewReadResourceTypes = new Set([
  "font",
  "image",
  "mainFrame",
  "media",
  "other",
  "script",
  "stylesheet",
  "xhr"
]);
const previewInlineResourceTypes = new Set(["font", "image", "media"]);

export function resolveRemotePreviewWindowPartition(
  assignmentId: string
): string {
  const normalized = assignmentId.trim();
  if (!normalized) {
    throw new Error("Remote preview partition requires an assignmentId.");
  }
  const digest = createHash("sha256").update(normalized).digest("hex");
  // No `persist:` prefix: cookies, Cache Storage, IndexedDB, localStorage, and
  // HTTP cache are process-memory-only and separated from the workspace UI.
  return `tutti-remote-preview-${digest.slice(0, 32)}`;
}

export function resolveRemotePreviewWindowWebPreferences(input: {
  assignmentId: string;
  preloadPath: string;
  watermarkText?: string;
}): RemotePreviewWindowWebPreferences {
  const preloadPath = input.preloadPath.trim();
  if (!preloadPath) {
    throw new Error("Remote preview window requires its dedicated preload.");
  }
  const watermarkText = input.watermarkText?.trim() ?? "";
  return {
    additionalArguments: watermarkText
      ? [encodeRemoteDesktopWatermarkArgument(watermarkText)]
      : [],
    contextIsolation: true,
    devTools: false,
    nodeIntegration: false,
    partition: resolveRemotePreviewWindowPartition(input.assignmentId),
    preload: preloadPath,
    sandbox: true,
    spellcheck: false,
    webviewTag: false
  };
}

export function isRemotePreviewWindowRequestAllowed(
  request: RemotePreviewWindowRequest,
  policy: RemotePreviewWindowPolicy
): boolean {
  const method = normalizeHttpMethod(request.method);
  if (!method) {
    return false;
  }

  let requestUrl: URL;
  try {
    requestUrl = new URL(request.url);
  } catch {
    return false;
  }

  if (requestUrl.protocol === "blob:" || requestUrl.protocol === "data:") {
    return (
      previewReadMethods.has(method) &&
      previewInlineResourceTypes.has(request.resourceType)
    );
  }

  if (requestUrl.protocol === "wss:") {
    return (
      method === "GET" &&
      request.resourceType === "webSocket" &&
      isRemotePreviewUrlBelowBase(
        requestUrl,
        resolveRemotePreviewWebSocketBase(policy.previewBaseUrl)
      )
    );
  }

  if (
    requestUrl.protocol !== "https:" ||
    !isRemotePreviewUrlBelowBase(requestUrl, policy.previewBaseUrl)
  ) {
    return false;
  }
  if (previewReadMethods.has(method)) {
    return previewReadResourceTypes.has(request.resourceType);
  }
  return (
    previewMutationMethods.has(method) &&
    previewMutationResourceTypes.has(request.resourceType)
  );
}

export function isRemotePreviewMainFrameNavigationAllowed(
  value: string,
  policy: RemotePreviewWindowPolicy
): boolean {
  return isRemotePreviewWindowRequestAllowed(
    { method: "GET", resourceType: "mainFrame", url: value },
    policy
  );
}

export function createRemotePreviewWindowResponseHeaders(
  response: RemotePreviewWindowResponse,
  responseHeaders: Record<string, string[]> | undefined,
  policy: RemotePreviewWindowPolicy
): Record<string, string[]> | undefined {
  if (
    response.resourceType !== "mainFrame" ||
    !isRemotePreviewWindowRequestAllowed(response, policy)
  ) {
    return undefined;
  }

  const httpsSource = resolveContentSecurityPolicySource(
    policy.previewBaseUrl,
    "https:"
  );
  const wssSource = resolveContentSecurityPolicySource(
    resolveRemotePreviewWebSocketBase(policy.previewBaseUrl),
    "wss:"
  );
  const contentSecurityPolicy = [
    "default-src 'none'",
    "base-uri 'self'",
    "child-src 'none'",
    `connect-src ${httpsSource} ${wssSource}`,
    `font-src ${httpsSource} data:`,
    `form-action ${httpsSource}`,
    "frame-ancestors 'none'",
    "frame-src 'none'",
    `img-src ${httpsSource} blob: data:`,
    "manifest-src 'none'",
    `media-src ${httpsSource} blob: data:`,
    "object-src 'none'",
    `script-src ${httpsSource} blob: 'unsafe-eval' 'unsafe-inline'`,
    `style-src ${httpsSource} 'unsafe-inline'`,
    "worker-src 'none'"
  ].join("; ");

  let headers = replaceResponseHeader(
    responseHeaders,
    "Cache-Control",
    "no-store"
  );
  headers = replaceResponseHeader(
    headers,
    "Content-Security-Policy",
    contentSecurityPolicy
  );
  headers = replaceResponseHeader(
    headers,
    "Permissions-Policy",
    [
      "camera=()",
      "clipboard-read=()",
      "clipboard-write=()",
      "display-capture=()",
      "geolocation=()",
      "microphone=()",
      "payment=()",
      "usb=()"
    ].join(", ")
  );
  headers = replaceResponseHeader(headers, "Referrer-Policy", "no-referrer");
  headers = replaceResponseHeader(headers, "X-Content-Type-Options", "nosniff");
  return replaceResponseHeader(headers, "X-DNS-Prefetch-Control", "off");
}

export function isRemotePreviewUrlBelowBase(
  value: string | URL,
  baseValue: string
): boolean {
  if (
    remoteUrlHasUnsafePath(typeof value === "string" ? value : value.href) ||
    remoteUrlHasUnsafePath(baseValue)
  ) {
    return false;
  }
  let url: URL;
  let base: URL;
  try {
    url = typeof value === "string" ? new URL(value) : value;
    base = new URL(baseValue);
  } catch {
    return false;
  }
  if (
    url.protocol !== base.protocol ||
    !["https:", "wss:"].includes(base.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    base.username !== "" ||
    base.password !== "" ||
    base.search !== "" ||
    base.hash !== "" ||
    url.origin !== base.origin ||
    remoteUrlPathHasUnsafeEncoding(url.pathname) ||
    remoteUrlPathHasUnsafeEncoding(base.pathname)
  ) {
    return false;
  }
  const basePath = base.pathname.endsWith("/")
    ? base.pathname
    : `${base.pathname}/`;
  return url.pathname === base.pathname || url.pathname.startsWith(basePath);
}

function resolveRemotePreviewWebSocketBase(previewBaseUrl: string): string {
  try {
    const url = new URL(previewBaseUrl);
    url.protocol = "wss:";
    return url.toString();
  } catch {
    return "";
  }
}

function resolveContentSecurityPolicySource(
  value: string,
  expectedProtocol: "https:" | "wss:"
): string {
  const url = new URL(value);
  if (
    url.protocol !== expectedProtocol ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    remoteUrlPathHasUnsafeEncoding(url.pathname)
  ) {
    throw new Error("Remote preview base URL is invalid.");
  }
  const path = url.pathname === "/" ? "" : url.pathname;
  return `${url.origin}${path}${path && !path.endsWith("/") ? "/" : ""}`;
}

function replaceResponseHeader(
  responseHeaders: Record<string, string[]> | undefined,
  name: string,
  value: string
): Record<string, string[]> {
  const normalizedName = name.toLowerCase();
  const headers = Object.fromEntries(
    Object.entries(responseHeaders ?? {}).filter(
      ([key]) => key.toLowerCase() !== normalizedName
    )
  );
  headers[name] = [value];
  return headers;
}

function normalizeHttpMethod(value: string): string | null {
  const normalized = value.trim().toUpperCase();
  return /^[A-Z]+$/u.test(normalized) ? normalized : null;
}
