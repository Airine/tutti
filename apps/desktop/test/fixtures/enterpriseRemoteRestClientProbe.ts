import assert from "node:assert/strict";
import {
  createDesktopRemoteBackendRuntime,
  type DesktopRemoteBackendRuntime
} from "../../src/main/desktopBackendRuntime.ts";
import { DesktopRemoteAuthorizationError } from "../../src/main/desktopRemoteAuthorization.ts";
import { createDesktopTuttidClient } from "../../src/renderer/src/platform/tuttid/createDesktopTuttidClient.ts";

const apiBaseUrl = process.argv[2]?.trim() ?? "";
const modeValue = process.argv[3]?.trim() ?? "success";
assert.match(
  apiBaseUrl,
  /^https:\/\/127\.0\.0\.1:\d+\/assignments\/assignment-1\/$/u
);
assert.match(modeValue, /^(?:assignment-drift|runtime-unauthorized|success)$/u);
const mode = modeValue as
  | "assignment-drift"
  | "runtime-unauthorized"
  | "success";

if (mode === "runtime-unauthorized") {
  await runRuntimeUnauthorizedProbe(apiBaseUrl);
} else {
  await runRetryProbe(apiBaseUrl, mode);
}

async function runRetryProbe(
  apiBaseUrl: string,
  mode: "assignment-drift" | "success"
): Promise<void> {
  let configCalls = 0;
  const client = createDesktopTuttidClient({
    async getBackendConfig() {
      configCalls += 1;
      return {
        mode: "remote" as const,
        ...createBackendConfig(
          apiBaseUrl,
          mode === "assignment-drift" && configCalls > 1
            ? "assignment-2"
            : "assignment-1"
        )
      };
    }
  });

  const request = () => requestSectionPage(client);

  if (mode === "assignment-drift") {
    let errorMessage = "";
    try {
      await request();
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    assert.equal(
      errorMessage,
      "Workspace agent session section page request failed."
    );
    process.stdout.write(JSON.stringify({ configCalls, errorMessage }));
    return;
  }

  const result = await request();

  assert.deepEqual(result, {
    hasMore: false,
    sessions: [],
    workspaceId: "assignment-1"
  });
  process.stdout.write(
    JSON.stringify({
      configCalls,
      result
    })
  );
}

async function runRuntimeUnauthorizedProbe(apiBaseUrl: string): Promise<void> {
  const backendConfig = createBackendConfig(apiBaseUrl, "assignment-1");
  const typedClient = createDesktopTuttidClient({
    async getBackendConfig() {
      return { mode: "remote" as const, ...backendConfig };
    }
  });
  const issuedTicketUrl =
    "wss://gateway.example.test/events?ticket=runtime-unauthorized";
  const runtime: DesktopRemoteBackendRuntime =
    createDesktopRemoteBackendRuntime({
      accessTokenProvider: {
        async getValidAccessToken() {
          return "fixture-runtime-access";
        }
      },
      backendConfig,
      previewResolverClient: {
        async resolvePreviewUrl() {
          throw new Error("not used");
        }
      },
      rendererSessionBootstrap: {
        async clear() {},
        async establish() {}
      },
      tuttidClient: typedClient,
      wsTicketClient: {
        async createBusinessEventStreamUrl(input) {
          return createProbeTicketEnvelope({
            assignmentId: input.assignmentId,
            channel: "events",
            idempotencyKey: input.idempotencyKey,
            ticketId: "runtime-unauthorized",
            url: issuedTicketUrl
          });
        },
        async createTerminalStreamUrl() {
          throw new Error("not used");
        }
      }
    });
  let cleanupCalls = 0;
  runtime.authorization.subscribe(() => {
    cleanupCalls += 1;
  });
  assert.equal(await runtime.getBusinessEventStreamUrl(), issuedTicketUrl);

  let errorName = "";
  try {
    await requestSectionPage(runtime.tuttidClient);
  } catch (error) {
    assert.ok(error instanceof DesktopRemoteAuthorizationError);
    errorName = error.name;
  }
  let futureRuntimeCallsDenied = false;
  try {
    await runtime.getBackendConfig();
  } catch (error) {
    futureRuntimeCallsDenied = error instanceof DesktopRemoteAuthorizationError;
  }
  process.stdout.write(
    JSON.stringify({
      authorizationSnapshot: runtime.authorization.snapshot(),
      cleanupCalls,
      errorName,
      futureRuntimeCallsDenied,
      issuedTicketCleared:
        runtime.consumeWebSocketTicketUrl(issuedTicketUrl) === false
    })
  );
}

function createProbeTicketEnvelope(input: {
  assignmentId: string;
  channel: "events" | "terminal";
  idempotencyKey: string;
  ticketId: string;
  url: string;
}) {
  const auditRecordId = `audit-${input.ticketId}`;
  return {
    receipt: {
      assignmentId: input.assignmentId,
      auditRecordId,
      completedAt: "2026-07-19T00:00:00.001Z",
      idempotencyKey: input.idempotencyKey,
      operation: "websocket-ticket",
      outcome: "applied",
      requestFingerprint: `sha256:${"a".repeat(64)}`
    },
    ticket: {
      assignmentId: input.assignmentId,
      auditRecordId,
      channel: input.channel,
      expiresAt: "2026-07-19T00:00:30.000Z",
      issuedAt: "2026-07-19T00:00:00.000Z",
      outcome: "issued",
      policyVersion: 1,
      ticketId: input.ticketId,
      url: input.url
    }
  };
}

function createBackendConfig(apiBaseUrl: string, assignmentId: string) {
  return {
    apiBaseUrl,
    assignmentId,
    capabilities: ["agent"] as const,
    minimumClientVersion: "1.0.0",
    previewBaseUrl: "https://preview.example.test/assignment-1/",
    schemaVersion: 1 as const,
    watermarkText: "Enterprise REST fixture",
    wsTicketUrl: "https://gateway.example.test/ws-tickets"
  };
}

function requestSectionPage(
  client: ReturnType<typeof createDesktopTuttidClient>
) {
  return client.listWorkspaceAgentSessionSectionPage(
    "assignment-1",
    {
      agentTargetId: "codex-target",
      limit: 1,
      sectionKey: "project"
    },
    {}
  );
}
