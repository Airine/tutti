import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { WebPreferences } from "electron";
import {
  encodeRemoteDesktopCapabilitiesArgument,
  encodeRemoteDesktopWatermarkArgument,
  remoteDesktopRuntimeArgument,
  type DesktopRuntimeMode,
  type RemoteDesktopCapability,
  type RemoteDesktopNetworkPolicy
} from "../../shared/contracts/runtime.ts";
import {
  isAuthoritativeRemoteWorkspaceApiUnauthorizedResponse,
  isRemoteWorkspaceHttpRequestAllowed,
  type RemoteWorkspaceHttpRequest,
  type RemoteWorkspaceHttpResponse
} from "./remoteWorkspaceHttpPolicy.ts";

export interface WorkspaceWindowWebPreferencesInput {
  assignmentId?: string;
  capabilities?: readonly RemoteDesktopCapability[];
  mode: DesktopRuntimeMode;
  preloadPath: string;
  remotePreloadPath?: string;
  watermarkText?: string;
}

export type WorkspaceWindowSecurityWebPreferences = Pick<
  WebPreferences,
  | "contextIsolation"
  | "devTools"
  | "nodeIntegration"
  | "preload"
  | "sandbox"
  | "webviewTag"
> &
  Partial<
    Pick<WebPreferences, "additionalArguments" | "partition" | "spellcheck">
  >;

export function assertWorkspaceWindowAuthorized(
  mode: DesktopRuntimeMode,
  assertAuthorized: (() => void) | undefined
): void {
  if (mode === "local") {
    return;
  }
  if (!assertAuthorized) {
    throw new Error("Remote workspace window requires an authorization guard.");
  }
  assertAuthorized();
}

export function assertRemoteWorkspaceAuthorizationInvalidator(
  mode: DesktopRuntimeMode,
  invalidateAuthorization: (() => boolean) | undefined
): void {
  if (mode === "remote" && !invalidateAuthorization) {
    throw new Error(
      "Remote workspace window requires an authorization invalidator."
    );
  }
}

export function resolveWorkspaceWindowWebPreferences({
  assignmentId,
  capabilities = [],
  mode,
  preloadPath,
  remotePreloadPath,
  watermarkText = ""
}: WorkspaceWindowWebPreferencesInput): WorkspaceWindowSecurityWebPreferences {
  const remote = mode === "remote";
  const selectedPreloadPath = remote
    ? requireRemotePreloadPath(remotePreloadPath)
    : preloadPath;
  return {
    ...(remote
      ? {
          additionalArguments: [
            remoteDesktopRuntimeArgument,
            encodeRemoteDesktopCapabilitiesArgument(capabilities),
            ...(watermarkText
              ? [encodeRemoteDesktopWatermarkArgument(watermarkText)]
              : [])
          ]
        }
      : {}),
    contextIsolation: true,
    devTools: !remote,
    nodeIntegration: false,
    ...(remote
      ? {
          partition: resolveRemoteWorkspacePartition(assignmentId ?? ""),
          spellcheck: false
        }
      : {}),
    preload: selectedPreloadPath,
    sandbox: remote,
    webviewTag: !remote
  };
}

function requireRemotePreloadPath(value: string | undefined): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw new Error("Remote workspace window requires its sandboxed preload.");
  }
  return normalized;
}

export function resolveRemoteWorkspacePartition(assignmentId: string): string {
  const normalized = assignmentId.trim();
  if (!normalized) {
    throw new Error("Remote workspace partition requires an assignmentId.");
  }
  const digest = createHash("sha256").update(normalized).digest("hex");
  // No `persist:` prefix: remote cookies/cache/storage stay in memory for the
  // current process, while the digest prevents cross-assignment sharing.
  return `tutti-remote-${digest.slice(0, 32)}`;
}

export interface WorkspaceWindowInputEvent {
  control?: boolean;
  key: string;
  meta?: boolean;
  shift?: boolean;
  type: string;
}

export interface RemoteWorkspaceNetworkPolicy extends RemoteDesktopNetworkPolicy {
  consumeWebSocketTicketUrl?: (url: string) => boolean;
  packagedRendererRoot?: string;
  refreshAuthorization?: () => Promise<void>;
}

export type RemoteWorkspaceRequestDetails = RemoteWorkspaceHttpRequest;
export type RemoteWorkspaceResponseDetails = RemoteWorkspaceHttpResponse;

const blockedRemoteWorkspaceResourceTypes = new Set([
  "object",
  "serviceWorker",
  "sharedWorker",
  "subFrame",
  "worker"
]);
const remoteWorkspaceInlineResourceTypes = new Set(["font", "image", "media"]);

const remoteWorkspaceContentSecurityPolicyHeader = "Content-Security-Policy";
const remoteWorkspaceDnsPrefetchControlHeader = "X-DNS-Prefetch-Control";

export function selectRemoteWorkspaceRequestDetails(
  details: Pick<
    Electron.OnBeforeRequestListenerDetails,
    "method" | "resourceType" | "url"
  >
): RemoteWorkspaceRequestDetails {
  return {
    method: details.method,
    resourceType: details.resourceType,
    url: details.url
  };
}

export function selectRemoteWorkspaceResponseDetails(
  details: Pick<
    Electron.OnHeadersReceivedListenerDetails,
    "method" | "resourceType" | "statusCode" | "url"
  >
): RemoteWorkspaceResponseDetails {
  return {
    method: details.method,
    resourceType: details.resourceType,
    statusCode: details.statusCode,
    url: details.url
  };
}

export function invalidateRemoteWorkspaceAuthorizationForResponse(
  response: RemoteWorkspaceResponseDetails,
  policy: RemoteWorkspaceNetworkPolicy,
  invalidateAuthorization: () => boolean
): boolean {
  if (
    !isAuthoritativeRemoteWorkspaceApiUnauthorizedResponse(response, policy)
  ) {
    return false;
  }
  invalidateAuthorization();
  return true;
}

export function shouldDestroyRemoteWorkspaceForCreatedFrame(
  frame: { parent: object | null } | null
): boolean {
  // BrowserWindow has already created its main frame before restrictions are
  // installed. A null frame here means the newly-created frame disappeared
  // before main could inspect it, which must fail closed as well.
  return frame === null || frame.parent !== null;
}

export function shouldDestroyRemoteWorkspaceForFrameNavigation(
  details: Pick<Electron.WebContentsWillFrameNavigateEventParams, "isMainFrame">
): boolean {
  return !details.isMainFrame;
}

export function createRemoteWorkspaceSecurityResponseHeaders(
  response: RemoteWorkspaceResponseDetails,
  responseHeaders: Record<string, string[]> | undefined,
  policy: RemoteWorkspaceNetworkPolicy
): Record<string, string[]> | undefined {
  if (!isPackagedRendererMainFrameResponse(response, policy)) {
    return undefined;
  }

  const connectSources = resolveRemoteWorkspaceConnectSources(policy);
  const imageSources = resolveRemoteWorkspaceImageSources(policy);
  const contentSecurityPolicy = [
    "default-src 'none'",
    "base-uri 'none'",
    `connect-src ${connectSources.length > 0 ? connectSources.join(" ") : "'none'"}`,
    "font-src 'self' data:",
    "form-action 'none'",
    "frame-src 'none'",
    `img-src ${imageSources.join(" ")}`,
    "manifest-src 'none'",
    "media-src 'self' blob: data:",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'none'"
  ].join("; ");
  let headers = appendResponseHeader(
    responseHeaders,
    remoteWorkspaceContentSecurityPolicyHeader,
    contentSecurityPolicy
  );
  headers = replaceResponseHeader(
    headers,
    remoteWorkspaceDnsPrefetchControlHeader,
    "off"
  );
  return headers;
}

export function isRemoteWorkspaceRequestAllowed(
  request: RemoteWorkspaceRequestDetails,
  policy: RemoteWorkspaceNetworkPolicy
): boolean {
  if (blockedRemoteWorkspaceResourceTypes.has(request.resourceType)) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }

  if (url.protocol === "about:") {
    return request.resourceType === "mainFrame";
  }
  if (url.protocol === "blob:" || url.protocol === "data:") {
    return remoteWorkspaceInlineResourceTypes.has(request.resourceType);
  }
  if (url.protocol === "tutti-asset:") {
    return request.resourceType === "image";
  }
  if (url.protocol === "file:") {
    return isPackagedRendererFileAllowed(url, policy.packagedRendererRoot);
  }

  if (url.protocol === "https:") {
    return isRemoteWorkspaceHttpRequestAllowed(request, policy);
  }
  if (url.protocol === "wss:") {
    return (
      request.method.toUpperCase() === "GET" &&
      request.resourceType === "webSocket" &&
      policy.allowedWebSocketOrigins.some(
        (origin) => normalizeOrigin(origin) === url.origin
      ) &&
      policy.consumeWebSocketTicketUrl?.(url.toString()) === true
    );
  }
  return false;
}

function isPackagedRendererMainFrameResponse(
  response: RemoteWorkspaceResponseDetails,
  policy: RemoteWorkspaceNetworkPolicy
): boolean {
  if (
    response.method.toUpperCase() !== "GET" ||
    response.resourceType !== "mainFrame"
  ) {
    return false;
  }
  try {
    const url = new URL(response.url);
    return (
      url.protocol === "file:" &&
      isPackagedRendererFileAllowed(url, policy.packagedRendererRoot)
    );
  } catch {
    return false;
  }
}

function resolveRemoteWorkspaceConnectSources(
  policy: RemoteWorkspaceNetworkPolicy
): string[] {
  const sources = new Set<string>();
  appendRemoteWorkspaceConnectSource(sources, policy.apiBaseUrl, "https:");
  for (const origin of policy.allowedWebSocketOrigins) {
    appendRemoteWorkspaceConnectSource(sources, origin, "wss:");
  }
  return [...sources];
}

function resolveRemoteWorkspaceImageSources(
  _policy: RemoteWorkspaceNetworkPolicy
): string[] {
  return ["'self'", "blob:", "data:", "tutti-asset:"];
}

function appendRemoteWorkspaceConnectSource(
  sources: Set<string>,
  value: string,
  expectedProtocol: "https:" | "wss:"
): void {
  try {
    const url = new URL(value);
    if (
      url.protocol !== expectedProtocol ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      return;
    }
    const path = url.pathname === "/" ? "" : url.pathname;
    sources.add(`${url.origin}${path}`);
    if (path && !path.endsWith("/")) {
      sources.add(`${url.origin}${path}/`);
    }
  } catch {
    // Invalid bootstrap URLs already fail normalization. Keep this defense in
    // depth fail closed if an unvalidated policy reaches window construction.
  }
}

function appendResponseHeader(
  responseHeaders: Record<string, string[]> | undefined,
  name: string,
  value: string
): Record<string, string[]> {
  const headers = cloneResponseHeaders(responseHeaders);
  const existingName = findResponseHeaderName(headers, name) ?? name;
  headers[existingName] = [...(headers[existingName] ?? []), value];
  return headers;
}

function replaceResponseHeader(
  responseHeaders: Record<string, string[]>,
  name: string,
  value: string
): Record<string, string[]> {
  const headers = cloneResponseHeaders(responseHeaders);
  for (const existingName of Object.keys(headers)) {
    if (existingName.toLowerCase() === name.toLowerCase()) {
      delete headers[existingName];
    }
  }
  headers[name] = [value];
  return headers;
}

function cloneResponseHeaders(
  responseHeaders: Record<string, string[]> | undefined
): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(responseHeaders ?? {}).map(([name, values]) => [
      name,
      [...values]
    ])
  );
}

function findResponseHeaderName(
  responseHeaders: Record<string, string[]>,
  name: string
): string | undefined {
  const normalizedName = name.toLowerCase();
  return Object.keys(responseHeaders).find(
    (existingName) => existingName.toLowerCase() === normalizedName
  );
}

function isPackagedRendererFileAllowed(
  url: URL,
  packagedRendererRoot: string | undefined
): boolean {
  if (!packagedRendererRoot) {
    return false;
  }
  try {
    const rootPath = resolveExistingPath(packagedRendererRoot);
    const candidatePath = resolveExistingPath(fileURLToPath(url));
    const relativePath = relative(rootPath, candidatePath);
    return (
      relativePath === "" ||
      (relativePath !== ".." &&
        !relativePath.startsWith(`..${sep}`) &&
        !isAbsolute(relativePath))
    );
  } catch {
    return false;
  }
}

function resolveExistingPath(value: string): string {
  const resolved = resolve(value);
  try {
    return realpathSync(resolved);
  } catch {
    // The file loader rejects a missing path after this request filter. Keep
    // lexical validation for that harmless case, but resolve every existing
    // symlink before comparing containment.
    return resolved;
  }
}

function normalizeOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
}

export function isBlockedRemoteWorkspaceInput(
  input: WorkspaceWindowInputEvent
): boolean {
  if (input.type !== "keyDown") {
    return false;
  }

  const key = input.key.toLowerCase();
  if (key === "p" && (input.control === true || input.meta === true)) {
    return true;
  }

  if (
    (key === "v" && input.control === true) ||
    (key === "insert" && input.shift === true) ||
    (key === "insert" && input.control === true)
  ) {
    return true;
  }

  // Meta+C/X/V and Control+Insert are unambiguous clipboard shortcuts. Keep
  // plain Control+C available because the remote terminal needs it for SIGINT,
  // and keep Shift+Delete available because terminal applications may use it;
  // the isolated preload still cancels browser `cut` events.
  return input.meta === true && (key === "c" || key === "x" || key === "v");
}
