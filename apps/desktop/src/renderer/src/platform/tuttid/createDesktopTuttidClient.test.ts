import assert from "node:assert/strict";
import test from "node:test";
import { createDesktopTuttidClient } from "./createDesktopTuttidClient.ts";
import { desktopBackendConfigsShareClient } from "./desktopTuttidBackendClient.ts";

test("createDesktopTuttidClient forwards workspace agent session query params", async () => {
  let requestMethod = "";
  let requestPath = "";
  let requestQueryEntries: Record<string, string> = {};
  const capturedRequest: { signal: AbortSignal | null } = { signal: null };
  const abortController = new AbortController();
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    requestMethod = request.method;
    requestPath = url.pathname;
    requestQueryEntries = Object.fromEntries(url.searchParams.entries());
    capturedRequest.signal = request.signal;

    return new Response(
      JSON.stringify({
        hasMore: false,
        sessions: [],
        workspaceId: "ws-1"
      }),
      {
        headers: {
          "content-type": "application/json"
        },
        status: 200
      }
    );
  };

  try {
    const client = createDesktopTuttidClient({
      getBackendConfig: async () => ({
        accessToken: "test-token",
        baseUrl: "http://127.0.0.1:18080",
        mode: "local"
      })
    });

    await client.listWorkspaceAgentSessionSectionPage(
      "ws-1",
      {
        agentTargetId: "claude-target",
        cursor: "1000|session-1",
        limit: 30,
        sectionKey: "project:/workspace/project"
      },
      { signal: abortController.signal }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(requestMethod, "GET");
  assert.equal(requestPath, "/v1/workspaces/ws-1/agent-session-sections/page");
  assert.notEqual(capturedRequest.signal, null);
  abortController.abort();
  assert.equal(capturedRequest.signal?.aborted, true);
  assert.deepEqual(requestQueryEntries, {
    agentTargetId: "claude-target",
    cursor: "1000|session-1",
    limit: "30",
    sectionKey: "project:/workspace/project"
  });
});

test("createDesktopTuttidClient re-resolves the daemon base URL after it changes (e.g. daemon restart)", async () => {
  const requestedBaseUrls: string[] = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requestedBaseUrls.push(new URL(request.url).origin);

    return new Response(
      JSON.stringify({ hasMore: false, sessions: [], workspaceId: "ws-1" }),
      { headers: { "content-type": "application/json" }, status: 200 }
    );
  };

  let currentBaseUrl = "http://127.0.0.1:18080";

  try {
    const client = createDesktopTuttidClient({
      getBackendConfig: async () => ({
        accessToken: "test-token",
        baseUrl: currentBaseUrl,
        mode: "local"
      })
    });

    await client.listWorkspaceAgentSessionSectionPage(
      "ws-1",
      { agentTargetId: "claude-target", limit: 30, sectionKey: "s" },
      {}
    );

    // Simulate the managed tuttid daemon dying and being respawned on a new
    // ephemeral port, as happens on crash/update-relaunch recovery.
    currentBaseUrl = "http://127.0.0.1:19090";

    await client.listWorkspaceAgentSessionSectionPage(
      "ws-1",
      { agentTargetId: "claude-target", limit: 30, sectionKey: "s" },
      {}
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(requestedBaseUrls, [
    "http://127.0.0.1:18080",
    "http://127.0.0.1:19090"
  ]);
});

test("createDesktopTuttidClient uses remote API config without daemon auth", async () => {
  const captured: {
    authorization: string | null;
    credentials: RequestCredentials | null;
    url: string;
  } = {
    authorization: null,
    credentials: null,
    url: ""
  };
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    captured.authorization = request.headers.get("authorization");
    captured.credentials = request.credentials;
    captured.url = request.url;
    return new Response(
      JSON.stringify({ hasMore: false, sessions: [], workspaceId: "ws-1" }),
      { headers: { "content-type": "application/json" }, status: 200 }
    );
  };

  try {
    const client = createDesktopTuttidClient({
      getBackendConfig: async () => ({
        apiBaseUrl: "https://gateway.example.test/assignments/assignment-1/",
        assignmentId: "assignment-1",
        capabilities: ["agent"],
        minimumClientVersion: "1.0.0",
        mode: "remote",
        previewBaseUrl: "https://preview.example.test/assignment-1/",
        schemaVersion: 1,
        watermarkText: "Intern - assignment-1",
        wsTicketUrl: "https://gateway.example.test/ws-tickets"
      })
    });

    await client.listWorkspaceAgentSessionSectionPage(
      "ws-1",
      { agentTargetId: "codex-target", limit: 1, sectionKey: "project" },
      {}
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  const requestUrl = new URL(captured.url);
  assert.equal(
    requestUrl.origin + requestUrl.pathname,
    "https://gateway.example.test/assignments/assignment-1/v1/workspaces/ws-1/agent-session-sections/page"
  );
  assert.deepEqual(Object.fromEntries(requestUrl.searchParams), {
    agentTargetId: "codex-target",
    limit: "1",
    sectionKey: "project"
  });
  assert.equal(captured.authorization, null);
  assert.equal(captured.credentials, "include");
});

test("createDesktopTuttidClient reads Remote Git diff without cache or client-selected scope", async () => {
  const captured: {
    cache: RequestCache | null;
    credentials: RequestCredentials | null;
    method: string;
    url: string;
  } = {
    cache: null,
    credentials: null,
    method: "",
    url: ""
  };
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    captured.cache = request.cache;
    captured.credentials = request.credentials;
    captured.method = request.method;
    captured.url = request.url;
    return new Response(
      JSON.stringify({
        root: "/workspace",
        stagedPatch: "",
        status: "ready",
        unstagedPatch: "",
        untrackedPaths: []
      }),
      {
        headers: {
          "cache-control": "no-store",
          "content-type": "application/json"
        },
        status: 200
      }
    );
  };

  try {
    const client = createDesktopTuttidClient({
      getBackendConfig: async () => ({
        apiBaseUrl: "https://gateway.example.test/assignments/assignment-1/",
        assignmentId: "assignment-1",
        capabilities: ["git"],
        minimumClientVersion: "1.0.0",
        mode: "remote",
        previewBaseUrl: "https://preview.example.test/assignment-1/",
        schemaVersion: 1,
        watermarkText: "Intern - assignment-1",
        wsTicketUrl: "https://gateway.example.test/ws-tickets"
      })
    });

    assert.equal(
      (await client.readWorkspaceGitDiff("assignment-1")).status,
      "ready"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  const requestUrl = new URL(captured.url);
  assert.equal(captured.method, "GET");
  assert.equal(
    requestUrl.origin + requestUrl.pathname,
    "https://gateway.example.test/assignments/assignment-1/v1/workspaces/assignment-1/git-diff"
  );
  assert.equal(requestUrl.search, "");
  assert.equal(captured.cache, "no-store");
  assert.equal(captured.credentials, "include");
});

test("createDesktopTuttidClient does not fetch after the runtime config barrier rejects", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("fetch must not run");
  };

  try {
    const client = createDesktopTuttidClient({
      async getBackendConfig() {
        throw new Error("remote authorization is no longer active");
      }
    });

    await assert.rejects(
      client.getHealth(),
      /remote authorization is no longer active/u
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(fetchCalls, 0);
});

test("createDesktopTuttidClient delegates managed model provider operations", async () => {
  const originalFetch = globalThis.fetch;
  let requestPath = "";
  let authorization = "";

  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requestPath = new URL(request.url).pathname;
    authorization = request.headers.get("authorization") ?? "";
    return new Response(JSON.stringify({ providers: [] }), {
      headers: { "content-type": "application/json" },
      status: 200
    });
  };

  try {
    const client = createDesktopTuttidClient({
      getBackendConfig: async () => ({
        accessToken: "test-token",
        baseUrl: "http://127.0.0.1:18080",
        mode: "local"
      })
    });
    assert.deepEqual(await client.listManagedModelProviders("workspace-1"), {
      providers: []
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(
    requestPath,
    "/v1/workspaces/workspace-1/managed-model-providers"
  );
  assert.equal(authorization, "Bearer test-token");
});

test("createDesktopTuttidClient retries Remote GET only after rechecking runtime authorization", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let configCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    if (fetchCalls === 1) {
      throw new TypeError("temporary network failure");
    }
    return new Response(
      JSON.stringify({ hasMore: false, sessions: [], workspaceId: "ws-1" }),
      { headers: { "content-type": "application/json" }, status: 200 }
    );
  };

  try {
    const config = createRemoteBackendConfig();
    const client = createDesktopTuttidClient({
      async getBackendConfig() {
        configCalls += 1;
        return config;
      }
    });
    await client.listWorkspaceAgentSessionSectionPage(
      "ws-1",
      { agentTargetId: "codex-target", limit: 1, sectionKey: "project" },
      {}
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(fetchCalls, 2);
  assert.equal(configCalls, 2);
});

test("createDesktopTuttidClient refuses Remote replay after assignment config changes", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let configCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new TypeError("temporary network failure");
  };

  try {
    const initial = createRemoteBackendConfig();
    const client = createDesktopTuttidClient({
      async getBackendConfig() {
        configCalls += 1;
        if (configCalls === 1) {
          return initial;
        }
        return {
          ...initial,
          apiBaseUrl: "https://gateway.example.test/assignments/assignment-2/",
          assignmentId: "assignment-2"
        };
      }
    });
    await assert.rejects(
      client.listWorkspaceAgentSessionSectionPage(
        "ws-1",
        { agentTargetId: "codex-target", limit: 1, sectionKey: "project" },
        {}
      )
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(fetchCalls, 1);
  assert.equal(configCalls, 2);
});

test("createDesktopTuttidClient never retries Local REST failures", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let configCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new TypeError("local daemon unavailable");
  };

  try {
    const client = createDesktopTuttidClient({
      async getBackendConfig() {
        configCalls += 1;
        return {
          accessToken: "test-token",
          baseUrl: "http://127.0.0.1:18080",
          mode: "local" as const
        };
      }
    });
    await assert.rejects(client.getHealth());
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(fetchCalls, 1);
  assert.equal(configCalls, 1);
});

test("Remote REST replay identity includes every runtime policy field", () => {
  const expected = {
    ...createRemoteBackendConfig(),
    capabilities: ["agent", "terminal"] as const
  };
  assert.equal(
    desktopBackendConfigsShareClient(expected, {
      ...expected,
      capabilities: [...expected.capabilities].reverse()
    }),
    true
  );

  const changedConfigs = [
    { ...expected, assignmentId: "assignment-2" },
    { ...expected, apiBaseUrl: `${expected.apiBaseUrl}changed/` },
    { ...expected, capabilities: ["files"] as const },
    { ...expected, minimumClientVersion: "2.0.0" },
    { ...expected, previewBaseUrl: `${expected.previewBaseUrl}changed/` },
    { ...expected, schemaVersion: 2 as 1 },
    { ...expected, watermarkText: "Different watermark" },
    { ...expected, wsTicketUrl: `${expected.wsTicketUrl}/changed` },
    {
      accessToken: "local-token",
      baseUrl: "http://127.0.0.1:18080",
      mode: "local" as const
    }
  ];
  for (const current of changedConfigs) {
    assert.equal(desktopBackendConfigsShareClient(expected, current), false);
  }
});

function createRemoteBackendConfig() {
  return {
    apiBaseUrl: "https://gateway.example.test/assignments/assignment-1/",
    assignmentId: "assignment-1",
    capabilities: ["agent"] as const,
    minimumClientVersion: "1.0.0",
    mode: "remote" as const,
    previewBaseUrl: "https://preview.example.test/assignment-1/",
    schemaVersion: 1 as const,
    watermarkText: "Intern - assignment-1",
    wsTicketUrl: "https://gateway.example.test/ws-tickets"
  };
}
