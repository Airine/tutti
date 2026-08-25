import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  assertRemoteWorkspaceAuthorizationInvalidator,
  assertWorkspaceWindowAuthorized,
  createRemoteWorkspaceSecurityResponseHeaders,
  invalidateRemoteWorkspaceAuthorizationForResponse,
  isBlockedRemoteWorkspaceInput,
  isRemoteWorkspaceRequestAllowed,
  resolveRemoteWorkspacePartition,
  selectRemoteWorkspaceRequestDetails,
  selectRemoteWorkspaceResponseDetails,
  resolveWorkspaceWindowWebPreferences,
  shouldDestroyRemoteWorkspaceForCreatedFrame,
  shouldDestroyRemoteWorkspaceForFrameNavigation
} from "./workspaceWindowSecurity.ts";

const remoteApiBaseUrl =
  "https://gateway.example.test/assignments/assignment-1/";
const remotePreviewBaseUrl = "https://preview.example.test/assignment-1/";

function createRemoteNetworkPolicy(overrides: Record<string, unknown> = {}) {
  return {
    apiBaseUrl: remoteApiBaseUrl,
    assignmentId: "assignment-1",
    capabilities: ["agent", "files", "git", "preview", "terminal"] as const,
    allowedWebSocketOrigins: ["wss://gateway.example.test"],
    previewBaseUrl: remotePreviewBaseUrl,
    ...overrides
  };
}

function createRemoteRequest(
  url: string,
  method = "GET",
  resourceType = "xhr"
) {
  return { method, resourceType, url };
}

test("remote workspace window requires its authorization guard before creation", () => {
  let checks = 0;
  assert.doesNotThrow(() =>
    assertWorkspaceWindowAuthorized("local", undefined)
  );
  assert.throws(
    () => assertWorkspaceWindowAuthorized("remote", undefined),
    /requires an authorization guard/u
  );
  assert.doesNotThrow(() =>
    assertWorkspaceWindowAuthorized("remote", () => {
      checks += 1;
    })
  );
  assert.equal(checks, 1);
  assert.throws(
    () =>
      assertWorkspaceWindowAuthorized("remote", () => {
        throw new Error("authorization inactive");
      }),
    /authorization inactive/u
  );
});

test("remote workspace window requires a main-owned authorization invalidator", () => {
  assert.doesNotThrow(() =>
    assertRemoteWorkspaceAuthorizationInvalidator("local", undefined)
  );
  assert.throws(
    () => assertRemoteWorkspaceAuthorizationInvalidator("remote", undefined),
    /requires an authorization invalidator/u
  );
  assert.doesNotThrow(() =>
    assertRemoteWorkspaceAuthorizationInvalidator("remote", () => true)
  );
});

test("local workspace window keeps the existing desktop preload and webviews", () => {
  assert.deepEqual(
    resolveWorkspaceWindowWebPreferences({
      mode: "local",
      preloadPath: "/tmp/preload.cjs"
    }),
    {
      contextIsolation: true,
      devTools: true,
      nodeIntegration: false,
      preload: "/tmp/preload.cjs",
      sandbox: false,
      webviewTag: true
    }
  );
});

test("remote workspace window uses an ephemeral partition and disables devtools and webviews", () => {
  assert.deepEqual(
    resolveWorkspaceWindowWebPreferences({
      assignmentId: "assignment-1",
      capabilities: ["agent", "terminal"],
      mode: "remote",
      preloadPath: "/tmp/preload.cjs",
      remotePreloadPath: "/tmp/remote.cjs",
      watermarkText: "intern@example.test · assignment-1"
    }),
    {
      additionalArguments: [
        "--tutti-runtime-mode=remote",
        "--tutti-remote-capabilities=agent,terminal",
        "--tutti-remote-watermark=intern%40example.test%20%C2%B7%20assignment-1"
      ],
      contextIsolation: true,
      devTools: false,
      nodeIntegration: false,
      partition: resolveRemoteWorkspacePartition("assignment-1"),
      preload: "/tmp/remote.cjs",
      sandbox: true,
      spellcheck: false,
      webviewTag: false
    }
  );
  assert.notEqual(
    resolveRemoteWorkspacePartition("assignment-1"),
    resolveRemoteWorkspacePartition("assignment-2")
  );
  assert.throws(
    () => resolveRemoteWorkspacePartition(" "),
    /requires an assignmentId/u
  );
  assert.throws(
    () =>
      resolveWorkspaceWindowWebPreferences({
        assignmentId: "assignment-1",
        mode: "remote",
        preloadPath: "/tmp/preload.cjs"
      }),
    /requires its sandboxed preload/u
  );
});

test("remote workspace input blocks print and local clipboard shortcuts", () => {
  for (const key of ["c", "C", "x", "v", "p"]) {
    assert.equal(
      isBlockedRemoteWorkspaceInput({ key, meta: true, type: "keyDown" }),
      true,
      key
    );
  }
  assert.equal(
    isBlockedRemoteWorkspaceInput({ control: true, key: "p", type: "keyDown" }),
    true
  );
  assert.equal(
    isBlockedRemoteWorkspaceInput({ control: true, key: "c", type: "keyDown" }),
    false,
    "Control+C remains available to send SIGINT in a terminal"
  );
  assert.equal(
    isBlockedRemoteWorkspaceInput({ control: true, key: "v", type: "keyDown" }),
    true
  );
  assert.equal(
    isBlockedRemoteWorkspaceInput({
      key: "Insert",
      shift: true,
      type: "keyDown"
    }),
    true
  );
  assert.equal(
    isBlockedRemoteWorkspaceInput({
      control: true,
      key: "Insert",
      type: "keyDown"
    }),
    true
  );
  assert.equal(
    isBlockedRemoteWorkspaceInput({
      key: "Delete",
      shift: true,
      type: "keyDown"
    }),
    false,
    "Shift+Delete remains available to terminal applications; DOM cut events are denied by the preload"
  );
  assert.equal(
    isBlockedRemoteWorkspaceInput({ key: "c", type: "keyDown" }),
    false
  );
  assert.equal(
    isBlockedRemoteWorkspaceInput({ key: "p", meta: true, type: "keyUp" }),
    false
  );
});

test("remote workspace treats every created child frame as a fatal boundary violation", () => {
  assert.equal(
    shouldDestroyRemoteWorkspaceForCreatedFrame({ parent: null }),
    false
  );
  assert.equal(
    shouldDestroyRemoteWorkspaceForCreatedFrame({ parent: {} }),
    true
  );
  assert.equal(shouldDestroyRemoteWorkspaceForCreatedFrame(null), true);
  assert.equal(
    shouldDestroyRemoteWorkspaceForFrameNavigation({ isMainFrame: true }),
    false
  );
  assert.equal(
    shouldDestroyRemoteWorkspaceForFrameNavigation({ isMainFrame: false }),
    true
  );
});

test("remote workspace network policy allows app resources and closed gateway routes only", () => {
  const tickets = new Set(["wss://gateway.example.test/events?ticket=1"]);
  const policy = createRemoteNetworkPolicy({
    consumeWebSocketTicketUrl(url: string) {
      if (!tickets.has(url)) {
        return false;
      }
      tickets.delete(url);
      return true;
    },
    packagedRendererRoot: "/Applications/Tutti/resources/app/out/renderer"
  });
  for (const request of [
    createRemoteRequest(
      "file:///Applications/Tutti/resources/app/out/renderer/index.html",
      "GET",
      "mainFrame"
    ),
    createRemoteRequest(
      "file:///Applications/Tutti/resources/app/out/renderer/assets/index.js",
      "GET",
      "script"
    ),
    createRemoteRequest("blob:file:///preview-id", "GET", "image"),
    createRemoteRequest("data:image/png;base64,cG5n", "GET", "image"),
    createRemoteRequest("tutti-asset://bundle/icon.png", "GET", "image"),
    createRemoteRequest(`${remoteApiBaseUrl}v1/health`),
    createRemoteRequest(
      "wss://gateway.example.test/events?ticket=1",
      "GET",
      "webSocket"
    )
  ]) {
    assert.equal(
      isRemoteWorkspaceRequestAllowed(request, policy),
      true,
      request.url
    );
  }
  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(
        "wss://gateway.example.test/events?ticket=1",
        "GET",
        "webSocket"
      ),
      policy
    ),
    false,
    "a renderer cannot replay a consumed ticket URL"
  );
  for (const request of [
    createRemoteRequest("file:///etc/passwd", "GET", "mainFrame"),
    createRemoteRequest(
      "file:///Applications/Tutti/resources/app/out/preload/index.cjs",
      "GET",
      "script"
    ),
    createRemoteRequest(`${remoteApiBaseUrl}v1/workspaces/assignment-2`),
    createRemoteRequest(`${remoteApiBaseUrl}v1/admin/arbitrary-post`, "POST"),
    createRemoteRequest(
      "https://preview.example.test/assignment-2/port/3000/",
      "GET",
      "image"
    ),
    createRemoteRequest("https://example.com/exfiltrate"),
    createRemoteRequest(
      "wss://gateway.example.test/arbitrary?ticket=forged",
      "GET",
      "webSocket"
    ),
    createRemoteRequest(
      "ws://gateway.example.test/insecure",
      "GET",
      "webSocket"
    ),
    createRemoteRequest("http://169.254.169.254/latest/meta-data/"),
    createRemoteRequest("not a url")
  ]) {
    assert.equal(
      isRemoteWorkspaceRequestAllowed(request, policy),
      false,
      request.url
    );
  }
});

test("remote workspace request policy rejects child frames, objects, and workers before URL allowlisting", () => {
  const policy = createRemoteNetworkPolicy({
    packagedRendererRoot: "/Applications/Tutti/resources/app/out/renderer"
  });
  for (const request of [
    createRemoteRequest("about:blank", "GET", "subFrame"),
    createRemoteRequest("data:text/html,child", "GET", "subFrame"),
    createRemoteRequest("blob:file:///child", "GET", "subFrame"),
    createRemoteRequest(
      "file:///Applications/Tutti/resources/app/out/renderer/index.html",
      "GET",
      "subFrame"
    ),
    createRemoteRequest(`${remoteApiBaseUrl}v1/health`, "GET", "subFrame"),
    createRemoteRequest("data:application/pdf;base64,", "GET", "object"),
    createRemoteRequest(`${remoteApiBaseUrl}v1/health`, "GET", "object"),
    createRemoteRequest("blob:file:///worker", "GET", "worker"),
    createRemoteRequest(`${remoteApiBaseUrl}v1/health`, "GET", "worker"),
    createRemoteRequest("blob:file:///shared-worker", "GET", "sharedWorker"),
    createRemoteRequest(`${remoteApiBaseUrl}v1/health`, "GET", "serviceWorker")
  ]) {
    assert.equal(
      isRemoteWorkspaceRequestAllowed(request, policy),
      false,
      `${request.resourceType} ${request.url}`
    );
  }
});

test("remote workspace request policy rejects executable data and blob resources", () => {
  const policy = createRemoteNetworkPolicy({
    packagedRendererRoot: "/Applications/Tutti/resources/app/out/renderer"
  });
  for (const request of [
    createRemoteRequest("data:text/javascript,alert(1)", "GET", "script"),
    createRemoteRequest("blob:file:///script", "GET", "script"),
    createRemoteRequest("data:text/css,body{}", "GET", "stylesheet"),
    createRemoteRequest("tutti-asset://agent/codex.png", "GET", "script")
  ]) {
    assert.equal(
      isRemoteWorkspaceRequestAllowed(request, policy),
      false,
      `${request.resourceType} ${request.url}`
    );
  }
});

test("remote packaged renderer receives a closed connection, frame, object, worker, and DNS policy", () => {
  const policy = createRemoteNetworkPolicy({
    packagedRendererRoot: "/Applications/Tutti/resources/app/out/renderer"
  });
  const response = {
    method: "GET",
    resourceType: "mainFrame",
    statusCode: 200,
    url: "file:///Applications/Tutti/resources/app/out/renderer/index.html"
  };
  assert.deepEqual(
    createRemoteWorkspaceSecurityResponseHeaders(
      response,
      {
        "content-security-policy": ["script-src 'self'"],
        "X-DNS-Prefetch-Control": ["on"],
        "X-Test": ["preserved"]
      },
      policy
    ),
    {
      "content-security-policy": [
        "script-src 'self'",
        "default-src 'none'; base-uri 'none'; connect-src https://gateway.example.test/assignments/assignment-1/ wss://gateway.example.test; font-src 'self' data:; form-action 'none'; frame-src 'none'; img-src 'self' blob: data: tutti-asset:; manifest-src 'none'; media-src 'self' blob: data:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'none'"
      ],
      "X-DNS-Prefetch-Control": ["off"],
      "X-Test": ["preserved"]
    }
  );
  assert.deepEqual(
    createRemoteWorkspaceSecurityResponseHeaders(response, undefined, policy),
    {
      "Content-Security-Policy": [
        "default-src 'none'; base-uri 'none'; connect-src https://gateway.example.test/assignments/assignment-1/ wss://gateway.example.test; font-src 'self' data:; form-action 'none'; frame-src 'none'; img-src 'self' blob: data: tutti-asset:; manifest-src 'none'; media-src 'self' blob: data:; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; worker-src 'none'"
      ],
      "X-DNS-Prefetch-Control": ["off"]
    }
  );
  assert.equal(
    createRemoteWorkspaceSecurityResponseHeaders(
      { ...response, resourceType: "xhr", url: `${remoteApiBaseUrl}v1/health` },
      undefined,
      policy
    ),
    undefined,
    "Gateway responses do not receive renderer document headers"
  );
  assert.equal(
    createRemoteWorkspaceSecurityResponseHeaders(
      { ...response, url: "file:///etc/passwd" },
      undefined,
      policy
    ),
    undefined,
    "files outside the packaged renderer root remain untouched and denied"
  );
});

test("remote renderer CSP preserves API exact and prefix forms without admitting preview content", () => {
  const policy = createRemoteNetworkPolicy({
    apiBaseUrl: "https://gateway.example.test/assignments/assignment-1",
    packagedRendererRoot: "/Applications/Tutti/resources/app/out/renderer",
    previewBaseUrl: "https://preview.example.test/assignment-1"
  });
  const headers = createRemoteWorkspaceSecurityResponseHeaders(
    {
      method: "GET",
      resourceType: "mainFrame",
      statusCode: 200,
      url: "file:///Applications/Tutti/resources/app/out/renderer/index.html"
    },
    undefined,
    policy
  );
  const csp = headers?.["Content-Security-Policy"]?.[0] ?? "";
  assert.match(
    csp,
    /connect-src https:\/\/gateway\.example\.test\/assignments\/assignment-1 https:\/\/gateway\.example\.test\/assignments\/assignment-1\//u
  );
  assert.doesNotMatch(csp, /preview\.example\.test/u);
});

test("remote workspace API rejects nested encoding and assignment escapes in main", () => {
  const policy = createRemoteNetworkPolicy();
  for (const url of [
    `${remoteApiBaseUrl}%252e%252e/assignment-2/v1/health`,
    `${remoteApiBaseUrl}scope%252fother/v1/health`,
    `${remoteApiBaseUrl}v1/workspaces/assignment-1/files/../git-diff`,
    `${remoteApiBaseUrl}v1/workspaces/assignment-1/files/%2e%2e/git-diff`,
    `${remoteApiBaseUrl}v1/workspaces/assignment-1/files/%2e%2e%2fupload`,
    `${remoteApiBaseUrl}v1/workspaces/assignment-1/files/%2500entry`,
    `${remoteApiBaseUrl}%zz/v1/health`,
    "https://gateway.example.test/assignments/assignment-2/v1/health"
  ]) {
    assert.equal(
      isRemoteWorkspaceRequestAllowed(createRemoteRequest(url), policy),
      false,
      url
    );
  }
});

test("remote workspace API permits only the closed capability route families", () => {
  const policy = createRemoteNetworkPolicy();
  const allowed: Array<[string, string]> = [
    ["POST", "desktop-session"],
    ["GET", "v1/health"],
    ["GET", "v1/workspaces"],
    ["GET", "v1/workspaces/startup"],
    ["GET", "v1/preferences/desktop"],
    ["GET", "v1/workspaces/assignment-1"],
    ["PUT", "v1/workspaces/assignment-1/workbench"],
    ["GET", "v1/agent-targets"],
    ["GET", "v1/agent-providers/status"],
    ["POST", "v1/agent-providers/codex/composer-options"],
    ["POST", "v1/agent-providers/codex/probe"],
    ["GET", "v1/workspaces/assignment-1/agent-sessions"],
    ["POST", "v1/workspaces/assignment-1/agent-sessions"],
    ["DELETE", "v1/workspaces/assignment-1/agent-session-sections"],
    ["GET", "v1/workspaces/assignment-1/agent-session-sections/page"],
    ["GET", "v1/workspaces/assignment-1/agent-session-sections/count"],
    ["GET", "v1/workspaces/assignment-1/agent-session-sections/pinned-page"],
    ["GET", "v1/workspaces/assignment-1/agent-generated-files"],
    ["GET", "v1/workspaces/assignment-1/agent-sessions/session-1/messages"],
    [
      "GET",
      "v1/workspaces/assignment-1/agent-sessions/session-1/attachments/file-1"
    ],
    ["POST", "v1/workspaces/assignment-1/agent-sessions/session-1/input"],
    [
      "POST",
      "v1/workspaces/assignment-1/agent-sessions/session-1/interactives/request-1/response"
    ],
    ["GET", "v1/workspaces/assignment-1/terminals"],
    ["POST", "v1/workspaces/assignment-1/terminals"],
    ["DELETE", "v1/workspaces/assignment-1/terminals/terminal-1"],
    ["POST", "v1/workspaces/assignment-1/terminals/terminal-1/resize"],
    ["GET", "v1/workspaces/assignment-1/terminals/terminal-1/snapshot"],
    ["GET", "v1/workspaces/assignment-1/files/directory"],
    ["PUT", "v1/workspaces/assignment-1/files/directory"],
    ["GET", "v1/workspaces/assignment-1/files/recent"],
    ["GET", "v1/workspaces/assignment-1/files/tree-snapshot"],
    ["GET", "v1/workspaces/assignment-1/files/search"],
    ["PUT", "v1/workspaces/assignment-1/files/file"],
    ["GET", "v1/workspaces/assignment-1/files/file/preview"],
    ["PUT", "v1/workspaces/assignment-1/files/file/text"],
    ["DELETE", "v1/workspaces/assignment-1/files/entry"],
    ["POST", "v1/workspaces/assignment-1/files/entry/move"],
    ["GET", "v1/workspaces/assignment-1/git-branches"],
    ["GET", "v1/workspaces/assignment-1/git-diff"],
    ["GET", "v1/workspaces/assignment-1/git-patch-support"],
    ["GET", "v1/workspaces/assignment-1/agent-sessions/session-1/git-branches"]
  ];
  for (const [method, route] of allowed) {
    assert.equal(
      isRemoteWorkspaceRequestAllowed(
        createRemoteRequest(`${remoteApiBaseUrl}${route}`, method),
        policy
      ),
      true,
      `${method} ${route}`
    );
  }

  for (const [method, route] of [
    ["GET", "desktop-session"],
    ["DELETE", "desktop-session"],
    ["POST", "v1/workspaces"],
    ["PUT", "v1/preferences/desktop"],
    ["PATCH", "v1/workspaces/assignment-1"],
    ["DELETE", "v1/workspaces/assignment-1"],
    ["POST", "v1/agent-providers/codex/actions/install/run"],
    ["GET", "v1/cli/capabilities"],
    ["POST", "v1/account/logout"],
    ["GET", "v1/workspaces/assignment-1/apps"],
    ["POST", "v1/workspaces/assignment-1/files/upload"],
    ["POST", "v1/workspaces/assignment-1/files/upload/preflight"],
    ["GET", "v1/workspaces/assignment-1/terminals/terminal-1/ws"],
    ["POST", "v1/workspaces/assignment-1/git-patch"],
    ["GET", "v1/workspaces/assignment-2/git-diff"]
  ] as Array<[string, string]>) {
    assert.equal(
      isRemoteWorkspaceRequestAllowed(
        createRemoteRequest(`${remoteApiBaseUrl}${route}`, method),
        policy
      ),
      false,
      `${method} ${route}`
    );
  }
});

test("remote workspace API matches the path independently from query input", () => {
  const policy = createRemoteNetworkPolicy();
  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(
        `${remoteApiBaseUrl}v1/workspaces/assignment-1/files/search?query=..%2Fsrc&root=workspace`
      ),
      policy
    ),
    true,
    "file paths remain valid query data after the route itself is confined"
  );
  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(
        `${remoteApiBaseUrl}v1/workspaces/assignment-2/git-diff?workspaceId=assignment-1`
      ),
      policy
    ),
    false,
    "query input cannot repair a sibling-assignment path"
  );
  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(
        `${remoteApiBaseUrl}v1/workspaces/assignment-1/files/upload?path=src`
      ),
      policy
    ),
    false,
    "query input cannot turn a denied route into an allowed route"
  );
  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(
        `${remoteApiBaseUrl}v1/workspaces/assignment-1/git-diff/`
      ),
      policy
    ),
    false,
    "route matching remains exact"
  );
});

test("remote workspace API capability gates are enforced in main", () => {
  const withoutCapabilities = createRemoteNetworkPolicy({ capabilities: [] });
  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(`${remoteApiBaseUrl}v1/workspaces/assignment-1`),
      withoutCapabilities
    ),
    true,
    "core assignment metadata remains available"
  );
  for (const route of [
    "v1/agent-targets",
    "v1/workspaces/assignment-1/terminals",
    "v1/workspaces/assignment-1/files/recent",
    "v1/workspaces/assignment-1/git-diff"
  ]) {
    assert.equal(
      isRemoteWorkspaceRequestAllowed(
        createRemoteRequest(`${remoteApiBaseUrl}${route}`),
        withoutCapabilities
      ),
      false,
      route
    );
  }
});

test("workspace renderer never loads assignment preview content directly", () => {
  const url = `${remotePreviewBaseUrl}port/3000/snapshot.png`;
  for (const [method, resourceType] of [
    ["GET", "image"],
    ["HEAD", "image"],
    ["POST", "image"],
    ["DELETE", "image"],
    ["GET", "xhr"],
    ["GET", "media"],
    ["HEAD", "xhr"]
  ]) {
    assert.equal(
      isRemoteWorkspaceRequestAllowed(
        createRemoteRequest(url, method, resourceType),
        createRemoteNetworkPolicy()
      ),
      false,
      `${method} ${resourceType}`
    );
  }
  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(`${remoteApiBaseUrl}v1/health`),
      createRemoteNetworkPolicy({ previewBaseUrl: remoteApiBaseUrl })
    ),
    true,
    "preview configuration cannot shadow the workspace API policy"
  );
});

test("remote request selection preserves production method and resource type", () => {
  assert.deepEqual(
    selectRemoteWorkspaceRequestDetails({
      method: "PUT",
      resourceType: "xhr",
      url: `${remoteApiBaseUrl}v1/workspaces/assignment-1/workbench`
    }),
    {
      method: "PUT",
      resourceType: "xhr",
      url: `${remoteApiBaseUrl}v1/workspaces/assignment-1/workbench`
    }
  );
  assert.deepEqual(
    selectRemoteWorkspaceResponseDetails({
      method: "GET",
      resourceType: "xhr",
      statusCode: 401,
      url: `${remoteApiBaseUrl}v1/workspaces/assignment-1`
    }),
    {
      method: "GET",
      resourceType: "xhr",
      statusCode: 401,
      url: `${remoteApiBaseUrl}v1/workspaces/assignment-1`
    }
  );
});

test("only an authoritative current-assignment API 401 invalidates remote authorization", () => {
  const policy = createRemoteNetworkPolicy();
  let active = true;
  let invalidationCount = 0;
  const invalidate = () => {
    if (!active) {
      return false;
    }
    active = false;
    invalidationCount += 1;
    return true;
  };
  const currentApiUnauthorized = {
    method: "GET",
    resourceType: "xhr",
    statusCode: 401,
    url: `${remoteApiBaseUrl}v1/workspaces/assignment-1`
  };

  assert.equal(
    invalidateRemoteWorkspaceAuthorizationForResponse(
      currentApiUnauthorized,
      policy,
      invalidate
    ),
    true
  );
  assert.equal(active, false);
  assert.equal(invalidationCount, 1);
  assert.equal(
    invalidateRemoteWorkspaceAuthorizationForResponse(
      currentApiUnauthorized,
      policy,
      invalidate
    ),
    true,
    "a repeated authoritative 401 is still cancelled"
  );
  assert.equal(
    invalidationCount,
    1,
    "the authorization lease invalidates once"
  );

  for (const response of [
    { ...currentApiUnauthorized, statusCode: 403 },
    {
      ...currentApiUnauthorized,
      resourceType: "image",
      url: `${remotePreviewBaseUrl}port/3000/snapshot.png`
    },
    {
      ...currentApiUnauthorized,
      url: `${remoteApiBaseUrl}v1/workspaces/assignment-2`
    },
    {
      ...currentApiUnauthorized,
      url: `${remoteApiBaseUrl}v1/admin/session`
    }
  ]) {
    assert.equal(
      invalidateRemoteWorkspaceAuthorizationForResponse(
        response,
        policy,
        invalidate
      ),
      false,
      `${response.statusCode} ${response.url}`
    );
  }
  assert.equal(
    invalidateRemoteWorkspaceAuthorizationForResponse(
      currentApiUnauthorized,
      createRemoteNetworkPolicy({ previewBaseUrl: remoteApiBaseUrl }),
      invalidate
    ),
    true,
    "preview configuration cannot shadow API authorization authority"
  );
  assert.equal(invalidationCount, 1);
});

test("remote workspace policy never grants renderer-origin websocket exceptions", () => {
  const consumed: string[] = [];
  const hostedRendererPolicy = createRemoteNetworkPolicy({
    allowedWebSocketOrigins: ["wss://gateway.example.test"],
    consumeWebSocketTicketUrl(url: string) {
      consumed.push(url);
      return false;
    },
    // Preserve the legacy input shape in this regression test: even if a
    // caller accidentally supplies it, Remote policy must ignore it.
    rendererUrl: "https://gateway.example.test/renderer"
  });

  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(
        "wss://gateway.example.test/forged?ticket=attacker",
        "GET",
        "webSocket"
      ),
      hostedRendererPolicy
    ),
    false
  );
  assert.deepEqual(consumed, [
    "wss://gateway.example.test/forged?ticket=attacker"
  ]);

  const developmentRendererPolicy = {
    ...hostedRendererPolicy,
    allowedWebSocketOrigins: [],
    rendererUrl: "http://127.0.0.1:5173/workspace"
  };
  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest("ws://127.0.0.1:5173/?token=hmr", "GET", "webSocket"),
      developmentRendererPolicy
    ),
    false
  );
  assert.equal(consumed.length, 1);
});

test("remote packaged renderer policy rejects an existing symlink escape", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "tutti-renderer-root-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const rendererRoot = join(directory, "renderer");
  const outsideRoot = join(directory, "outside");
  mkdirSync(rendererRoot);
  mkdirSync(outsideRoot);
  const indexPath = join(rendererRoot, "index.html");
  const secretPath = join(outsideRoot, "secret.txt");
  writeFileSync(indexPath, "renderer");
  writeFileSync(secretPath, "secret");
  try {
    symlinkSync(outsideRoot, join(rendererRoot, "escape"), "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("directory symlinks require additional privileges");
      return;
    }
    throw error;
  }
  const policy = createRemoteNetworkPolicy({
    allowedWebSocketOrigins: [],
    packagedRendererRoot: rendererRoot
  });

  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(pathToFileURL(indexPath).href, "GET", "mainFrame"),
      policy
    ),
    true
  );
  assert.equal(
    isRemoteWorkspaceRequestAllowed(
      createRemoteRequest(
        pathToFileURL(join(rendererRoot, "escape", "secret.txt")).href,
        "GET",
        "mainFrame"
      ),
      policy
    ),
    false
  );
});
