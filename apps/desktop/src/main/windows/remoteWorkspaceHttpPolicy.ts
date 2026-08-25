import type {
  RemoteDesktopCapability,
  RemoteDesktopNetworkPolicy
} from "../../shared/contracts/runtime.ts";
import {
  remoteUrlHasUnsafePath,
  remoteUrlPathHasUnsafeEncoding
} from "../../shared/remoteUrlPath.ts";

export interface RemoteWorkspaceHttpRequest {
  method: string;
  resourceType: string;
  url: string;
}

export interface RemoteWorkspaceHttpResponse extends RemoteWorkspaceHttpRequest {
  statusCode: number;
}

interface RouteRule {
  methods: readonly string[];
  path: readonly string[];
}

const wildcardSegment = "*";

const coreWorkspaceRules: readonly RouteRule[] = [
  { methods: ["GET"], path: [] },
  { methods: ["GET", "PUT"], path: ["workbench"] }
];

const agentWorkspaceRules: readonly RouteRule[] = [
  {
    methods: ["DELETE", "GET", "POST"],
    path: ["agent-sessions"]
  },
  {
    methods: ["DELETE", "GET"],
    path: ["agent-session-sections"]
  },
  {
    methods: ["GET"],
    path: ["agent-session-sections", "page"]
  },
  {
    methods: ["GET"],
    path: ["agent-session-sections", "count"]
  },
  {
    methods: ["GET"],
    path: ["agent-session-sections", "pinned-page"]
  },
  {
    methods: ["DELETE", "GET"],
    path: ["agent-sessions", wildcardSegment]
  },
  {
    methods: ["GET"],
    path: ["agent-sessions", wildcardSegment, "messages"]
  },
  {
    methods: ["GET"],
    path: ["agent-sessions", wildcardSegment, "attachments", wildcardSegment]
  },
  ...["cancel", "goal", "input", "settings", "title", "visibility", "pin"].map(
    (action): RouteRule => ({
      methods: ["POST"],
      path: ["agent-sessions", wildcardSegment, action]
    })
  ),
  {
    methods: ["POST"],
    path: [
      "agent-sessions",
      wildcardSegment,
      "interactives",
      wildcardSegment,
      "response"
    ]
  },
  {
    methods: ["GET"],
    path: ["agent-generated-files"]
  }
];

const terminalWorkspaceRules: readonly RouteRule[] = [
  { methods: ["GET", "POST"], path: ["terminals"] },
  {
    methods: ["DELETE", "GET"],
    path: ["terminals", wildcardSegment]
  },
  {
    methods: ["POST"],
    path: ["terminals", wildcardSegment, "close-guard"]
  },
  {
    methods: ["POST"],
    path: ["terminals", wildcardSegment, "resize"]
  },
  {
    methods: ["GET"],
    path: ["terminals", wildcardSegment, "snapshot"]
  }
];

const fileWorkspaceRules: readonly RouteRule[] = [
  { methods: ["GET", "PUT"], path: ["files", "directory"] },
  { methods: ["GET"], path: ["files", "recent"] },
  { methods: ["GET"], path: ["files", "tree-snapshot"] },
  { methods: ["GET"], path: ["files", "search"] },
  { methods: ["PUT"], path: ["files", "file"] },
  { methods: ["GET"], path: ["files", "file", "preview"] },
  { methods: ["PUT"], path: ["files", "file", "text"] },
  { methods: ["DELETE"], path: ["files", "entry"] },
  ...["move", "rename", "copy"].map(
    (action): RouteRule => ({
      methods: ["POST"],
      path: ["files", "entry", action]
    })
  )
];

const gitWorkspaceRules: readonly RouteRule[] = [
  { methods: ["GET"], path: ["git-branches"] },
  { methods: ["GET"], path: ["git-diff"] },
  { methods: ["GET"], path: ["git-patch-support"] }
];

const agentGlobalRules: readonly RouteRule[] = [
  { methods: ["GET"], path: ["v1", "agent-targets"] },
  {
    methods: ["POST"],
    path: ["v1", "agent-providers", wildcardSegment, "composer-options"]
  },
  {
    methods: ["POST"],
    path: ["v1", "agent-providers", wildcardSegment, "probe"]
  },
  { methods: ["GET"], path: ["v1", "agent-providers", "status"] }
];

export function isRemoteWorkspaceHttpRequestAllowed(
  request: RemoteWorkspaceHttpRequest,
  policy: RemoteDesktopNetworkPolicy
): boolean {
  const method = normalizeHttpMethod(request.method);
  if (!method) {
    return false;
  }
  const requestUrl = parseSafeHttpsUrl(request.url);
  if (!requestUrl) {
    return false;
  }

  const apiPath = resolvePathBelowBase(requestUrl, policy.apiBaseUrl);
  if (apiPath === null) {
    return false;
  }
  const path = decodePathSegments(apiPath);
  if (!path) {
    return false;
  }
  return isAllowedApiRoute(method, path, policy);
}

export function isAuthoritativeRemoteWorkspaceApiUnauthorizedResponse(
  response: RemoteWorkspaceHttpResponse,
  policy: RemoteDesktopNetworkPolicy
): boolean {
  if (response.statusCode !== 401) {
    return false;
  }
  const method = normalizeHttpMethod(response.method);
  if (!method) {
    return false;
  }
  const responseUrl = parseSafeHttpsUrl(response.url);
  if (!responseUrl) {
    return false;
  }
  const apiPath = resolvePathBelowBase(responseUrl, policy.apiBaseUrl);
  if (apiPath === null) {
    return false;
  }
  const path = decodePathSegments(apiPath);
  return path !== null && isAllowedApiRoute(method, path, policy);
}

function isAllowedApiRoute(
  method: string,
  path: readonly string[],
  policy: RemoteDesktopNetworkPolicy
): boolean {
  // The main process renews the HttpOnly renderer session through the same
  // partition used by the workspace BrowserWindow. Electron applies this
  // webRequest policy to session.fetch() as well, so the narrowly-scoped
  // exchange endpoint must remain reachable after the window is created.
  // The request still requires the bearer token in the Gateway; no token is
  // exposed to the renderer and the endpoint does not grant business data.
  if (matchesRoute(path, ["desktop-session"])) {
    return isAllowedMethod(method, ["POST"]);
  }
  if (matchesRoute(path, ["v1", "health"])) {
    return isAllowedMethod(method, ["GET"]);
  }
  if (matchesRoute(path, ["v1", "workspaces"])) {
    return isAllowedMethod(method, ["GET"]);
  }
  if (matchesRoute(path, ["v1", "workspaces", "startup"])) {
    return isAllowedMethod(method, ["GET"]);
  }
  if (matchesRoute(path, ["v1", "preferences", "desktop"])) {
    // Remote startup hydrates server-owned appearance/general state. Mutations
    // stay on the typed business/event path and are never granted here.
    return isAllowedMethod(method, ["GET"]);
  }
  if (
    policy.capabilities.includes("agent") &&
    agentGlobalRules.some((rule) => matchesRule(method, path, rule))
  ) {
    return true;
  }

  if (
    path.length < 3 ||
    path[0] !== "v1" ||
    path[1] !== "workspaces" ||
    path[2] !== policy.assignmentId
  ) {
    return false;
  }
  const workspacePath = path.slice(3);
  if (
    coreWorkspaceRules.some((rule) => matchesRule(method, workspacePath, rule))
  ) {
    return true;
  }
  if (
    allowsCapabilityRoute(
      method,
      workspacePath,
      policy.capabilities,
      "agent",
      agentWorkspaceRules
    )
  ) {
    return true;
  }
  if (
    allowsCapabilityRoute(
      method,
      workspacePath,
      policy.capabilities,
      "terminal",
      terminalWorkspaceRules
    )
  ) {
    return true;
  }
  if (
    allowsCapabilityRoute(
      method,
      workspacePath,
      policy.capabilities,
      "files",
      fileWorkspaceRules
    )
  ) {
    return true;
  }
  if (
    allowsCapabilityRoute(
      method,
      workspacePath,
      policy.capabilities,
      "git",
      gitWorkspaceRules
    )
  ) {
    return true;
  }

  return (
    policy.capabilities.includes("agent") &&
    policy.capabilities.includes("git") &&
    matchesRule(method, workspacePath, {
      methods: ["GET"],
      path: ["agent-sessions", wildcardSegment, "git-branches"]
    })
  );
}

function allowsCapabilityRoute(
  method: string,
  path: readonly string[],
  capabilities: readonly RemoteDesktopCapability[],
  capability: RemoteDesktopCapability,
  rules: readonly RouteRule[]
): boolean {
  return (
    capabilities.includes(capability) &&
    rules.some((rule) => matchesRule(method, path, rule))
  );
}

function matchesRule(
  method: string,
  path: readonly string[],
  rule: RouteRule
): boolean {
  return isAllowedMethod(method, rule.methods) && matchesRoute(path, rule.path);
}

function isAllowedMethod(
  method: string,
  allowedMethods: readonly string[]
): boolean {
  if (allowedMethods.includes(method)) {
    return true;
  }
  // JSON mutations from the packaged file renderer require a CORS preflight.
  // OPTIONS cannot mutate state; the subsequent business method is checked
  // independently against the same closed route rule.
  return (
    method === "OPTIONS" &&
    allowedMethods.some((allowed) => !["GET", "HEAD"].includes(allowed))
  );
}

function matchesRoute(
  path: readonly string[],
  pattern: readonly string[]
): boolean {
  return (
    path.length === pattern.length &&
    pattern.every(
      (expected, index) =>
        (expected === wildcardSegment && Boolean(path[index])) ||
        path[index] === expected
    )
  );
}

function resolvePathBelowBase(
  requestUrl: URL,
  baseValue: string
): string | null {
  const baseUrl = parseSafeHttpsUrl(baseValue);
  if (!baseUrl || baseUrl.search || requestUrl.origin !== baseUrl.origin) {
    return null;
  }
  const basePath = baseUrl.pathname.endsWith("/")
    ? baseUrl.pathname
    : `${baseUrl.pathname}/`;
  if (requestUrl.pathname === baseUrl.pathname) {
    return "";
  }
  if (!requestUrl.pathname.startsWith(basePath)) {
    return null;
  }
  return requestUrl.pathname.slice(basePath.length);
}

function parseSafeHttpsUrl(value: string): URL | null {
  if (remoteUrlHasUnsafePath(value)) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    remoteUrlPathHasUnsafeEncoding(url.pathname)
  ) {
    return null;
  }
  return url;
}

function decodePathSegments(path: string): string[] | null {
  if (!path || path.startsWith("/") || path.endsWith("/")) {
    return null;
  }
  const segments = path.split("/");
  if (segments.some((segment) => !segment)) {
    return null;
  }
  try {
    return segments.map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
}

function normalizeHttpMethod(value: string): string | null {
  const normalized = value.trim().toUpperCase();
  return /^[A-Z]+$/u.test(normalized) ? normalized : null;
}
