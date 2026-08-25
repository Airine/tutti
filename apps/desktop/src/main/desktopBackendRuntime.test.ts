import assert from "node:assert/strict";
import test from "node:test";
import {
  TuttidProtocolError,
  type TuttidClient
} from "@tutti-os/client-tuttid-ts";
import type {
  DesktopBackendConfig,
  RemoteBackendConfig,
  RemoteDesktopCapability
} from "../shared/contracts/runtime.ts";
import type { DesktopAgentEnvironmentIssueReport } from "../shared/contracts/ipc.ts";
import {
  createDesktopRemoteBackendRuntime as createDesktopRemoteBackendRuntimeBase,
  resolveDesktopRemoteNetworkPolicy,
  type CreateDesktopRemoteBackendRuntimeInput,
  type DesktopRemotePreviewResolverClient,
  type DesktopRemoteRendererSessionBootstrap,
  type DesktopRemoteWebSocketTicketClient
} from "./desktopBackendRuntime.ts";
import { DesktopRemoteAuthorizationError } from "./desktopRemoteAuthorization.ts";
import type {
  DesktopRemoteMergeRequestEnsureClient,
  DesktopRemoteMergeRequestStatusClient
} from "./desktopRemoteMergeRequest.ts";

type CreateTestDesktopRemoteBackendRuntimeInput = Omit<
  CreateDesktopRemoteBackendRuntimeInput,
  | "mergeRequestEnsureClient"
  | "mergeRequestStatusClient"
  | "previewResolverClient"
> & {
  mergeRequestEnsureClient?: DesktopRemoteMergeRequestEnsureClient;
  mergeRequestStatusClient?: DesktopRemoteMergeRequestStatusClient;
  previewResolverClient?: DesktopRemotePreviewResolverClient;
};

function createDesktopRemoteBackendRuntime(
  input: CreateTestDesktopRemoteBackendRuntimeInput
) {
  return createDesktopRemoteBackendRuntimeBase({
    ...input,
    mergeRequestEnsureClient:
      input.mergeRequestEnsureClient ?? createMergeRequestEnsureClient(),
    previewResolverClient:
      input.previewResolverClient ?? createPreviewResolverClient()
  });
}

test("remote backend runtime exposes credential-free bootstrap config", async () => {
  const capabilities: RemoteDesktopCapability[] = ["agent", "terminal"];
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities }),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  capabilities.push("preview");
  const config = await runtime.getBackendConfig();

  assert.deepEqual(config, {
    apiBaseUrl: "https://gateway.example.test/api/",
    assignmentId: "assignment-1",
    capabilities: ["agent", "terminal"],
    mode: "remote",
    minimumClientVersion: "1.2.3",
    previewBaseUrl: "https://preview.example.test/",
    schemaVersion: 1,
    watermarkText: "intern@example.test · assignment-1",
    wsTicketUrl: "https://gateway.example.test/ws-tickets"
  });
  assert.equal("accessToken" in config, false);
  assert.equal("baseUrl" in config, false);

  if (config.mode === "remote") {
    (config.capabilities as string[]).push("mutated-return-value");
  }
  assert.deepEqual((await runtime.getBackendConfig()).capabilities, [
    "agent",
    "terminal"
  ]);
});

test("remote diagnostics stay in main and bind the authenticated assignment", async () => {
  const calls: unknown[] = [];
  const report = createAgentEnvironmentIssueReport();
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig(),
    diagnosticsClient: {
      async reportAgentEnvironmentIssue(input) {
        calls.push(input);
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  await runtime.reportAgentEnvironmentIssue?.(report);

  assert.equal(calls.length, 1);
  const call = calls[0] as {
    accessToken: string;
    apiBaseUrl: string;
    assignmentId: string;
    report: DesktopAgentEnvironmentIssueReport;
  };
  assert.equal(call.accessToken, "short-lived-access");
  assert.equal(call.apiBaseUrl, "https://gateway.example.test/api/");
  assert.equal(call.assignmentId, "assignment-1");
  assert.deepEqual(call.report, report);
});

test("remote backend stop performs prompt and final renderer-session clears", async () => {
  let established:
    | Parameters<DesktopRemoteRendererSessionBootstrap["establish"]>[0]
    | undefined;
  let establishes = 0;
  let clears = 0;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: {
      async clear() {
        clears += 1;
      },
      async establish(input) {
        establishes += 1;
        established = input;
      }
    },
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  await Promise.all([runtime.start(), runtime.start()]);
  await runtime.start();
  assert.ok(established);
  assert.equal(established.accessToken, "short-lived-access");
  assert.equal(established.backendConfig.assignmentId, "assignment-1");
  assert.equal("accessToken" in established.backendConfig, false);
  assert.equal(established.signal.aborted, false);
  assert.equal(establishes, 1);

  await runtime.stop();
  assert.equal(established.signal.aborted, true);
  assert.equal(clears, 2);
  await runtime.stop();
  assert.equal(clears, 2);
});

test("remote backend renews the HttpOnly renderer session without clearing renderer storage", async () => {
  const scheduled: Array<() => void> = [];
  const clearedTimers: unknown[] = [];
  const tokens = ["initial-access", "renewed-access"];
  const establishes: string[] = [];
  const renewals: string[] = [];
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: {
      async getValidAccessToken() {
        return tokens.shift() ?? "renewed-access";
      }
    },
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: {
      async clear() {},
      async establish(input) {
        establishes.push(input.accessToken);
      },
      async renew(input) {
        renewals.push(input.accessToken);
      }
    },
    rendererSessionRenewalIntervalMs: 1_000,
    rendererSessionRenewalScheduler: {
      clearTimeout(timer) {
        clearedTimers.push(timer);
      },
      setTimeout(callback) {
        scheduled.push(callback);
        return { unref() {} };
      }
    },
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  await runtime.start();
  assert.deepEqual(establishes, ["initial-access"]);
  assert.equal(scheduled.length, 1);

  scheduled.shift()?.();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(renewals, ["renewed-access"]);
  assert.equal(scheduled.length, 1);
  await runtime.stop();
  assert.equal(clearedTimers.length, 1);
});

test("remote backend stop aborts and rejects a late renderer session bootstrap", async () => {
  const establishWait = createDeferred<void>();
  let establishSignal: AbortSignal | undefined;
  let clears = 0;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: {
      async clear() {
        clears += 1;
      },
      async establish(input) {
        establishSignal = input.signal;
        await establishWait.promise;
      }
    },
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  const start = runtime.start();
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(establishSignal);
  const stop = runtime.stop();
  assert.equal(establishSignal.aborted, true);
  establishWait.resolve(undefined);

  await stop;
  await assert.rejects(start, DesktopRemoteAuthorizationError);
  assert.equal(clears, 3);
});

test("remote backend final clear wins when establish commits after abort and an early clear", async () => {
  const establishStarted = createDeferred<void>();
  const allowLateCommit = createDeferred<void>();
  const earlyClearCompleted = createDeferred<void>();
  const events: string[] = [];
  let clearCalls = 0;
  let sessionState: "absent" | "committed" = "absent";
  let establishSignal: AbortSignal | undefined;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: {
      async clear() {
        clearCalls += 1;
        events.push(`clear:${clearCalls}:${sessionState}`);
        sessionState = "absent";
        if (clearCalls === 1) {
          earlyClearCompleted.resolve(undefined);
        }
      },
      async establish(input) {
        establishSignal = input.signal;
        events.push("establish:start");
        establishStarted.resolve(undefined);
        // Deliberately model a private implementation whose final cookie commit
        // cannot be cancelled after its exchange has started.
        await allowLateCommit.promise;
        sessionState = "committed";
        events.push("establish:commit");
      }
    },
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  const start = runtime.start();
  await establishStarted.promise;
  const firstStop = runtime.stop();
  const secondStop = runtime.stop();
  assert.equal(firstStop, secondStop);
  assert.equal(establishSignal?.aborted, true);

  await earlyClearCompleted.promise;
  assert.equal(sessionState, "absent");
  allowLateCommit.resolve(undefined);

  await assert.rejects(start, DesktopRemoteAuthorizationError);
  await Promise.all([firstStop, secondStop]);

  assert.equal(sessionState, "absent");
  assert.equal(clearCalls, 3);
  assert.deepEqual(events, [
    "establish:start",
    "clear:1:absent",
    "establish:commit",
    "clear:2:committed",
    "clear:3:absent"
  ]);
});

test("remote backend runtime resolves fresh websocket tickets", async () => {
  const calls: Array<{ input: Record<string, unknown>; kind: string }> = [];
  const signals: AbortSignal[] = [];
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities: ["terminal"] }),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      async createBusinessEventStreamUrl(input) {
        const { signal, ...safeInput } = input;
        signals.push(signal);
        calls.push({ input: safeInput, kind: "events" });
        return createTestTicketEnvelope({
          assignmentId: input.assignmentId,
          channel: "events",
          idempotencyKey: input.idempotencyKey,
          ticketId: String(calls.length),
          url: `wss://gateway.example.test/events?ticket=${calls.length}`
        });
      },
      async createTerminalStreamUrl(input) {
        const { signal, ...safeInput } = input;
        signals.push(signal);
        calls.push({ input: safeInput, kind: "terminal" });
        return createTestTicketEnvelope({
          afterSeq: input.afterSeq,
          assignmentId: input.assignmentId,
          channel: "terminal",
          idempotencyKey: input.idempotencyKey,
          sessionId: input.sessionId,
          ticketId: String(calls.length),
          url: `wss://gateway.example.test/terminal?ticket=${calls.length}`
        });
      }
    }
  });

  const firstEventUrl = await runtime.getBusinessEventStreamUrl();
  assert.equal(firstEventUrl, "wss://gateway.example.test/events?ticket=1");
  assert.equal(runtime.consumeWebSocketTicketUrl(firstEventUrl), true);
  assert.equal(runtime.consumeWebSocketTicketUrl(firstEventUrl), false);
  assert.equal(
    await runtime.getBusinessEventStreamUrl(),
    "wss://gateway.example.test/events?ticket=2"
  );
  assert.equal(
    await runtime.getTerminalStreamUrl({
      afterSeq: 42,
      assignmentId: "attacker-assignment",
      sessionId: " terminal-1 ",
      workspaceId: "assignment-1",
      wsTicketUrl: "https://attacker.example.test/ticket"
    } as Parameters<typeof runtime.getTerminalStreamUrl>[0]),
    "wss://gateway.example.test/terminal?ticket=3"
  );
  const requestIds = new Set<string>();
  const callsWithoutRequestIdentity = calls.map(({ input, kind }) => {
    const { correlation, idempotencyKey, ...rest } = input;
    assert.match(
      String(idempotencyKey),
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
    );
    assert.equal(typeof correlation === "object" && correlation !== null, true);
    const correlationId = String(
      (correlation as { correlationId?: unknown }).correlationId
    );
    assert.match(
      correlationId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
    );
    requestIds.add(String(idempotencyKey));
    requestIds.add(correlationId);
    return { input: rest, kind };
  });
  assert.equal(requestIds.size, 6);
  assert.deepEqual(callsWithoutRequestIdentity, [
    {
      input: {
        accessToken: "short-lived-access",
        assignmentId: "assignment-1",
        wsTicketUrl: "https://gateway.example.test/ws-tickets"
      },
      kind: "events"
    },
    {
      input: {
        accessToken: "short-lived-access",
        assignmentId: "assignment-1",
        wsTicketUrl: "https://gateway.example.test/ws-tickets"
      },
      kind: "events"
    },
    {
      input: {
        accessToken: "short-lived-access",
        afterSeq: 42,
        assignmentId: "assignment-1",
        sessionId: "terminal-1",
        workspaceId: "assignment-1",
        wsTicketUrl: "https://gateway.example.test/ws-tickets"
      },
      kind: "terminal"
    }
  ]);
  assert.equal(signals.length, 3);
  assert.equal(
    signals.every((signal) => !signal.aborted),
    true
  );

  await runtime.start();
  await runtime.stop();
  assert.equal(
    signals.every((signal) => signal.aborted),
    true
  );
});

test("remote ticket retries reuse an uncertain effect identity then rotate after success", async () => {
  const identities: Array<Record<string, unknown>> = [];
  let attempts = 0;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      async createBusinessEventStreamUrl(input) {
        identities.push({
          correlation: input.correlation,
          idempotencyKey: input.idempotencyKey
        });
        attempts += 1;
        if (attempts === 1) {
          throw new Error("response lost after issue");
        }
        return createTestTicketEnvelope({
          assignmentId: input.assignmentId,
          channel: "events",
          idempotencyKey: input.idempotencyKey,
          ticketId: String(attempts),
          url: `wss://gateway.example.test/events?ticket=${attempts}`
        });
      },
      async createTerminalStreamUrl() {
        throw new Error("not used");
      }
    }
  });

  await assert.rejects(
    runtime.getBusinessEventStreamUrl(),
    /ticket request failed/u
  );
  assert.equal(
    await runtime.getBusinessEventStreamUrl(),
    "wss://gateway.example.test/events?ticket=2"
  );
  assert.equal(
    await runtime.getBusinessEventStreamUrl(),
    "wss://gateway.example.test/events?ticket=3"
  );
  assert.deepEqual(identities[0], identities[1]);
  assert.notDeepEqual(identities[1], identities[2]);
});

test("remote effect identity registry coalesces concurrent ticket issuance", async () => {
  const issued = createDeferred<unknown>();
  const started = createDeferred<void>();
  let calls = 0;
  let ticketInput:
    | Parameters<
        DesktopRemoteWebSocketTicketClient["createBusinessEventStreamUrl"]
      >[0]
    | undefined;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      createBusinessEventStreamUrl(input) {
        ticketInput = input;
        calls += 1;
        started.resolve(undefined);
        return issued.promise;
      },
      async createTerminalStreamUrl() {
        throw new Error("not used");
      }
    }
  });

  const first = runtime.getBusinessEventStreamUrl();
  const second = runtime.getBusinessEventStreamUrl();
  await started.promise;
  assert.equal(calls, 1);
  assert.ok(ticketInput);
  issued.resolve(
    createTestTicketEnvelope({
      assignmentId: ticketInput.assignmentId,
      channel: "events",
      idempotencyKey: ticketInput.idempotencyKey,
      ticketId: "coalesced",
      url: "wss://gateway.example.test/events?ticket=coalesced"
    })
  );
  const [firstUrl, secondUrl] = await Promise.all([first, second]);
  assert.equal(firstUrl, secondUrl);
  assert.equal(runtime.consumeWebSocketTicketUrl(firstUrl), true);
  assert.equal(runtime.consumeWebSocketTicketUrl(secondUrl), false);
});

test("remote effect identity registry bounds uncertain ticket scopes", async () => {
  let calls = 0;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities: ["terminal"] }),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      async createBusinessEventStreamUrl() {
        throw new Error("not used");
      },
      async createTerminalStreamUrl() {
        calls += 1;
        throw new Error("uncertain ticket issue");
      }
    }
  });

  for (let index = 0; index < 64; index += 1) {
    await assert.rejects(
      runtime.getTerminalStreamUrl({
        sessionId: `terminal-${index}`,
        workspaceId: "assignment-1"
      }),
      /ticket request failed/u
    );
  }
  await assert.rejects(
    runtime.getTerminalStreamUrl({
      sessionId: "terminal-over-capacity",
      workspaceId: "assignment-1"
    }),
    /identity capacity exceeded/u
  );
  assert.equal(calls, 64);
});

test("remote backend runtime sanitizes private websocket ticket failures", async () => {
  const canary = "main-secret-token private-upstream-body";
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities: ["terminal"] }),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      async createBusinessEventStreamUrl() {
        throw new Error(canary);
      },
      async createTerminalStreamUrl() {
        throw new Error(canary);
      }
    }
  });

  for (const request of [
    runtime.getBusinessEventStreamUrl(),
    runtime.getTerminalStreamUrl({
      sessionId: "terminal-1",
      workspaceId: "assignment-1"
    })
  ]) {
    await assert.rejects(request, (error: unknown) => {
      assert.match(String(error), /Remote WebSocket ticket request failed/u);
      assert.doesNotMatch(String(error), new RegExp(canary, "u"));
      return true;
    });
  }
});

test("remote backend invalidation aborts ticket issuance and wins a late rejection", async () => {
  const issuance = createDeferred<string>();
  const started = createDeferred<void>();
  let issuanceSignal: AbortSignal | undefined;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      async createBusinessEventStreamUrl(input) {
        issuanceSignal = input.signal;
        started.resolve(undefined);
        return issuance.promise;
      },
      async createTerminalStreamUrl() {
        throw new Error("not used");
      }
    }
  });

  const request = runtime.getBusinessEventStreamUrl();
  await started.promise;
  assert.equal(issuanceSignal?.aborted, false);
  runtime.authorization.invalidate("logout");
  assert.equal(issuanceSignal?.aborted, true);
  issuance.reject(new Error("main-secret-token late-private-error"));

  await assert.rejects(request, DesktopRemoteAuthorizationError);
});

test("remote backend runtime resolves authenticated assignment previews in main", async () => {
  const calls: unknown[] = [];
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({
      capabilities: ["preview"],
      previewBaseUrl: "https://preview.example.test/assignment-1/"
    }),
    previewResolverClient: {
      async resolvePreviewUrl(input) {
        calls.push({ ...input, signal: input.signal.aborted });
        return `${input.previewBaseUrl}port/${input.port}/${input.path}?ticket=preview-1`;
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  assert.equal(
    await runtime.resolvePreviewUrl({
      assignmentId: "assignment-1",
      path: "docs//./hello world/",
      port: 3_000
    }),
    "https://preview.example.test/assignment-1/port/3000/docs/hello%20world/?ticket=preview-1"
  );
  assert.deepEqual(calls, [
    {
      accessToken: "short-lived-access",
      assignmentId: "assignment-1",
      path: "docs/hello%20world/",
      port: 3_000,
      previewBaseUrl: "https://preview.example.test/assignment-1/",
      signal: false
    }
  ]);
  assert.equal("accessToken" in (await runtime.getBackendConfig()), false);
});

test("remote backend runtime resolves authenticated merge-request status in main", async () => {
  const calls: unknown[] = [];
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({
      capabilities: ["merge-request"]
    }),
    mergeRequestStatusClient: {
      async getMergeRequestStatus(input) {
        calls.push({ ...input, signal: input.signal.aborted });
        return {
          assignmentId: input.assignmentId,
          sourceBranch: "sandbox/intern/assignment-1",
          status: "open",
          targetBranch: "main",
          title: "Assignment MR",
          updatedAt: "2026-07-11T00:00:00.000Z",
          url: "https://gitlab.example.test/group/project/-/merge_requests/7"
        };
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  assert.deepEqual(
    await runtime.getMergeRequestStatus({ assignmentId: " assignment-1 " }),
    {
      assignmentId: "assignment-1",
      sourceBranch: "sandbox/intern/assignment-1",
      status: "open",
      targetBranch: "main",
      title: "Assignment MR",
      updatedAt: "2026-07-11T00:00:00.000Z",
      url: "https://gitlab.example.test/group/project/-/merge_requests/7"
    }
  );
  assert.deepEqual(calls, [
    {
      accessToken: "short-lived-access",
      apiBaseUrl: "https://gateway.example.test/api/",
      assignmentId: "assignment-1",
      signal: false
    }
  ]);
});

test("remote backend ensures a merge request through a main-only idempotent intent", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({
      capabilities: ["merge-request"]
    }),
    mergeRequestEnsureClient: {
      async ensureMergeRequest(input) {
        calls.push({ ...input, signal: input.signal.aborted });
        return {
          assignmentId: input.assignmentId,
          sourceBranch: "sandbox/intern/assignment-1",
          status: "open",
          targetBranch: "main",
          title: "Assignment MR",
          updatedAt: "2026-07-11T00:00:00.000Z",
          url: "https://gitlab.example.test/group/project/-/merge_requests/7"
        };
      }
    },
    mergeRequestStatusClient: {
      async getMergeRequestStatus() {
        throw new Error("not used");
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  assert.equal(
    (await runtime.ensureMergeRequest({ assignmentId: " assignment-1 " }))
      .status,
    "open"
  );
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  const correlationId = String(
    (call.correlation as { correlationId?: unknown }).correlationId
  );
  assert.deepEqual(
    { ...call, correlation: undefined, idempotencyKey: undefined },
    {
      accessToken: "short-lived-access",
      apiBaseUrl: "https://gateway.example.test/api/",
      assignmentId: "assignment-1",
      correlation: undefined,
      idempotencyKey: undefined,
      signal: false
    }
  );
  assert.match(
    String(call.idempotencyKey),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
  );
  assert.match(
    correlationId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
  );
  assert.notEqual(correlationId, call.idempotencyKey);
});

test("remote merge-request retries reuse an uncertain effect identity", async () => {
  const identities: Array<Record<string, unknown>> = [];
  let attempts = 0;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({
      capabilities: ["merge-request"]
    }),
    mergeRequestEnsureClient: {
      async ensureMergeRequest(input) {
        identities.push({
          correlation: input.correlation,
          idempotencyKey: input.idempotencyKey
        });
        attempts += 1;
        if (attempts === 1) {
          throw new Error("response lost after MR creation");
        }
        return {
          assignmentId: input.assignmentId,
          sourceBranch: "sandbox/intern/assignment-1",
          status: "open",
          targetBranch: "main",
          title: "Assignment MR",
          updatedAt: "2026-07-11T00:00:00.000Z",
          url: "https://gitlab.example.test/group/project/-/merge_requests/7"
        };
      }
    },
    mergeRequestStatusClient: {
      async getMergeRequestStatus() {
        throw new Error("not used");
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  await assert.rejects(
    runtime.ensureMergeRequest({ assignmentId: "assignment-1" }),
    /ensure request failed/u
  );
  assert.equal(
    (
      await runtime.ensureMergeRequest({
        assignmentId: "assignment-1"
      })
    ).status,
    "open"
  );
  assert.deepEqual(identities[0], identities[1]);
});

test("remote backend requires private merge-request clients only when advertised", async () => {
  let accessTokenCalls = 0;
  const accessTokenProvider = {
    async getValidAccessToken() {
      accessTokenCalls += 1;
      return "short-lived-access";
    }
  };

  assert.throws(
    () =>
      createDesktopRemoteBackendRuntime({
        accessTokenProvider,
        backendConfig: createRemoteBackendConfig({
          capabilities: ["merge-request"]
        }),
        rendererSessionBootstrap: createRendererSessionBootstrap(),
        tuttidClient: {} as TuttidClient,
        wsTicketClient: createTicketClient()
      }),
    /requires injected status and ensure clients/u
  );

  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider,
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });
  await assert.rejects(
    runtime.getMergeRequestStatus({ assignmentId: "assignment-1" }),
    /not authorized: merge-request/u
  );
  assert.equal(accessTokenCalls, 0);
});

test("remote backend validates and sanitizes private merge-request results", async () => {
  for (const [response, pattern] of [
    [
      { assignmentId: "assignment-2", status: "open" },
      /assignmentId does not match/u
    ],
    [
      { assignmentId: "assignment-1", status: "private-wire-status" },
      /status is invalid/u
    ],
    [
      {
        assignmentId: "assignment-1",
        status: "open",
        url: "https://gitlab.example.test/mr?ticket=short-lived-access"
      },
      /must not expose/u
    ],
    [
      {
        assignmentId: "assignment-1",
        status: "open",
        url: "https://short-lived-access.attacker.test/mr"
      },
      /must not expose/u
    ],
    [
      {
        assignmentId: "assignment-1",
        privateWireField: true,
        status: "open"
      },
      /unsupported fields/u
    ]
  ] as const) {
    const runtime = createDesktopRemoteBackendRuntime({
      accessTokenProvider: createAccessTokenProvider(),
      backendConfig: createRemoteBackendConfig({
        capabilities: ["merge-request"]
      }),
      mergeRequestStatusClient: {
        async getMergeRequestStatus() {
          return response;
        }
      },
      rendererSessionBootstrap: createRendererSessionBootstrap(),
      tuttidClient: {} as TuttidClient,
      wsTicketClient: createTicketClient()
    });

    await assert.rejects(
      runtime.getMergeRequestStatus({ assignmentId: "assignment-1" }),
      pattern
    );
  }

  const canary = "CANARY_GATEWAY_BODY short-lived-access";
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({
      capabilities: ["merge-request"]
    }),
    mergeRequestStatusClient: {
      async getMergeRequestStatus() {
        throw new Error(canary);
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });
  await assert.rejects(
    runtime.getMergeRequestStatus({ assignmentId: "assignment-1" }),
    (error: unknown) => {
      assert.doesNotMatch(String(error), /CANARY_GATEWAY_BODY/u);
      assert.doesNotMatch(String(error), /short-lived-access/u);
      return true;
    }
  );
});

test("remote backend merge-request status rejects unauthorized and unsafe requests before resolution", async () => {
  let calls = 0;
  const createRuntime = (capabilities: RemoteDesktopCapability[]) =>
    createDesktopRemoteBackendRuntime({
      accessTokenProvider: createAccessTokenProvider(),
      backendConfig: createRemoteBackendConfig({ capabilities }),
      mergeRequestStatusClient: {
        async getMergeRequestStatus(input) {
          calls += 1;
          return {
            assignmentId: input.assignmentId,
            sourceBranch: null,
            status: "unavailable",
            targetBranch: null,
            title: null,
            updatedAt: null,
            url: null
          };
        }
      },
      rendererSessionBootstrap: createRendererSessionBootstrap(),
      tuttidClient: {} as TuttidClient,
      wsTicketClient: createTicketClient()
    });

  await assert.rejects(
    createRuntime([]).getMergeRequestStatus({
      assignmentId: "assignment-1"
    }),
    /not authorized: merge-request/u
  );
  await assert.rejects(
    createRuntime(["merge-request"]).getMergeRequestStatus({
      assignmentId: "assignment-2"
    }),
    /match the authenticated assignment/u
  );
  assert.equal(calls, 0);
});

test("remote backend merge-request ensure fails closed before private mutation", async () => {
  let calls = 0;
  let accessTokenCalls = 0;
  const createRuntime = (capabilities: RemoteDesktopCapability[]) =>
    createDesktopRemoteBackendRuntime({
      accessTokenProvider: {
        async getValidAccessToken() {
          accessTokenCalls += 1;
          return "short-lived-access";
        }
      },
      backendConfig: createRemoteBackendConfig({ capabilities }),
      mergeRequestEnsureClient: {
        async ensureMergeRequest(input) {
          calls += 1;
          return {
            assignmentId: input.assignmentId,
            status: "open"
          };
        }
      },
      mergeRequestStatusClient: {
        async getMergeRequestStatus() {
          throw new Error("not used");
        }
      },
      rendererSessionBootstrap: createRendererSessionBootstrap(),
      tuttidClient: {} as TuttidClient,
      wsTicketClient: createTicketClient()
    });

  await assert.rejects(
    createRuntime([]).ensureMergeRequest({ assignmentId: "assignment-1" }),
    /not authorized: merge-request/u
  );
  await assert.rejects(
    createRuntime(["merge-request"]).ensureMergeRequest({
      assignmentId: "assignment-2"
    }),
    /match the authenticated assignment/u
  );
  assert.equal(calls, 0);
  assert.equal(accessTokenCalls, 0);

  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({
      capabilities: ["merge-request"]
    }),
    mergeRequestEnsureClient: {
      async ensureMergeRequest() {
        throw new Error("CANARY_PRIVATE_GITLAB_BODY short-lived-access");
      }
    },
    mergeRequestStatusClient: {
      async getMergeRequestStatus() {
        throw new Error("not used");
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });
  await assert.rejects(
    runtime.ensureMergeRequest({ assignmentId: "assignment-1" }),
    (error: unknown) => {
      assert.doesNotMatch(String(error), /CANARY_PRIVATE_GITLAB_BODY/u);
      assert.doesNotMatch(String(error), /short-lived-access/u);
      return true;
    }
  );
});

test("remote backend discards a merge-request mutation resolved after invalidation", async () => {
  const mutation = createDeferred<unknown>();
  const started = createDeferred<void>();
  let resolverSignal: AbortSignal | undefined;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({
      capabilities: ["merge-request"]
    }),
    mergeRequestEnsureClient: {
      ensureMergeRequest(input) {
        resolverSignal = input.signal;
        started.resolve(undefined);
        return mutation.promise;
      }
    },
    mergeRequestStatusClient: {
      async getMergeRequestStatus() {
        throw new Error("not used");
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  const result = runtime.ensureMergeRequest({ assignmentId: "assignment-1" });
  await started.promise;
  runtime.authorization.invalidate("assignment_invalidated");
  assert.equal(resolverSignal?.aborted, true);
  mutation.resolve({ assignmentId: "assignment-1", status: "open" });

  await assert.rejects(result, DesktopRemoteAuthorizationError);
});

test("remote backend runtime discards merge-request status resolved after invalidation", async () => {
  const mergeRequestStatus =
    createDeferred<
      Awaited<
        ReturnType<
          DesktopRemoteMergeRequestStatusClient["getMergeRequestStatus"]
        >
      >
    >();
  const resolverStarted = createDeferred<void>();
  let resolverSignal: AbortSignal | undefined;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({
      capabilities: ["merge-request"]
    }),
    mergeRequestStatusClient: {
      getMergeRequestStatus(input) {
        resolverSignal = input.signal;
        resolverStarted.resolve(undefined);
        return mergeRequestStatus.promise;
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  const status = runtime.getMergeRequestStatus({
    assignmentId: "assignment-1"
  });
  await resolverStarted.promise;
  runtime.authorization.invalidate("assignment_invalidated");
  assert.equal(resolverSignal?.aborted, true);
  mergeRequestStatus.resolve({
    assignmentId: "assignment-1",
    sourceBranch: null,
    status: "open",
    targetBranch: null,
    title: null,
    updatedAt: null,
    url: null
  });

  await assert.rejects(status, DesktopRemoteAuthorizationError);
});

test("remote backend preview rejects unauthorized and unsafe requests before resolution", async () => {
  let calls = 0;
  const createRuntime = (capabilities: RemoteDesktopCapability[]) =>
    createDesktopRemoteBackendRuntime({
      accessTokenProvider: createAccessTokenProvider(),
      backendConfig: createRemoteBackendConfig({ capabilities }),
      previewResolverClient: {
        async resolvePreviewUrl() {
          calls += 1;
          return "https://preview.example.test/assignment-1/port/3000/";
        }
      },
      rendererSessionBootstrap: createRendererSessionBootstrap(),
      tuttidClient: {} as TuttidClient,
      wsTicketClient: createTicketClient()
    });

  await assert.rejects(
    createRuntime([]).resolvePreviewUrl({
      assignmentId: "assignment-1",
      path: "",
      port: 3_000
    }),
    /not authorized: preview/u
  );
  const runtime = createRuntime(["preview"]);
  for (const input of [
    { assignmentId: "assignment-2", path: "", port: 3_000 },
    { assignmentId: "assignment-1", path: "../admin", port: 3_000 },
    {
      assignmentId: "assignment-1",
      path: "https://attacker.example.test/",
      port: 3_000
    }
  ]) {
    await assert.rejects(runtime.resolvePreviewUrl(input));
  }
  assert.equal(calls, 0);
});

test("remote backend runtime sanitizes private preview resolver failures", async () => {
  const accessToken = "short-lived-access";
  const privateResponse = "private-upstream-response-canary";
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities: ["preview"] }),
    previewResolverClient: {
      async resolvePreviewUrl() {
        throw new Error(`${accessToken} ${privateResponse}`);
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  await assert.rejects(
    runtime.resolvePreviewUrl({
      assignmentId: "assignment-1",
      path: "",
      port: 3_000
    }),
    (error: unknown) => {
      assert.equal(
        error instanceof Error ? error.message : String(error),
        "Remote preview request failed."
      );
      assert.doesNotMatch(String(error), new RegExp(accessToken, "u"));
      assert.doesNotMatch(String(error), new RegExp(privateResponse, "u"));
      return true;
    }
  );
});

test("remote backend runtime discards preview URLs resolved after invalidation", async () => {
  const previewResult = createDeferred<string>();
  const resolverStarted = createDeferred<void>();
  let resolverSignal: AbortSignal | undefined;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities: ["preview"] }),
    previewResolverClient: {
      resolvePreviewUrl(input) {
        resolverSignal = input.signal;
        resolverStarted.resolve(undefined);
        return previewResult.promise;
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  const url = runtime.resolvePreviewUrl({
    assignmentId: "assignment-1",
    path: "",
    port: 3_000
  });
  await resolverStarted.promise;
  runtime.authorization.invalidate("assignment_invalidated");
  assert.equal(resolverSignal?.aborted, true);
  previewResult.resolve("https://preview.example.test/assignment-1/port/3000/");

  await assert.rejects(url, DesktopRemoteAuthorizationError);
});

test("remote backend authorization loss wins a late private preview failure", async () => {
  const previewResult = createDeferred<string>();
  const privateResponse = "late-private-preview-error-canary";
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities: ["preview"] }),
    previewResolverClient: {
      resolvePreviewUrl() {
        return previewResult.promise;
      }
    },
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  const url = runtime.resolvePreviewUrl({
    assignmentId: "assignment-1",
    path: "",
    port: 3_000
  });
  await Promise.resolve();
  runtime.authorization.invalidate("assignment_invalidated");
  previewResult.reject(new Error(privateResponse));

  await assert.rejects(url, (error: unknown) => {
    assert.ok(error instanceof DesktopRemoteAuthorizationError);
    assert.doesNotMatch(String(error), new RegExp(privateResponse, "u"));
    assert.doesNotMatch(String(error), /Remote preview request failed\./u);
    return true;
  });
});

test("remote backend runtime rejects preview resolver URL escapes", async () => {
  for (const resolvedUrl of [
    "http://preview.example.test/assignment-1/port/3000/",
    "https://attacker.example.test/assignment-1/port/3000/",
    "https://preview.example.test/assignment-2/port/3000/",
    "https://preview.example.test/assignment-1-escape/port/3000/"
  ]) {
    const runtime = createDesktopRemoteBackendRuntime({
      accessTokenProvider: createAccessTokenProvider(),
      backendConfig: createRemoteBackendConfig({
        capabilities: ["preview"],
        previewBaseUrl: "https://preview.example.test/assignment-1/"
      }),
      previewResolverClient: {
        async resolvePreviewUrl() {
          return resolvedUrl;
        }
      },
      rendererSessionBootstrap: createRendererSessionBootstrap(),
      tuttidClient: {} as TuttidClient,
      wsTicketClient: createTicketClient()
    });

    await assert.rejects(
      runtime.resolvePreviewUrl({
        assignmentId: "assignment-1",
        path: "",
        port: 3_000
      }),
      (error: unknown) => error instanceof Error,
      resolvedUrl
    );
  }
});

test("remote backend runtime stop is an idempotent authorization barrier", async () => {
  const calls: string[] = [];
  const tuttidClient = {
    async getStartupWorkspace() {
      calls.push("rest");
      return null;
    }
  } as unknown as TuttidClient;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities: ["terminal"] }),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient,
    wsTicketClient: {
      async createBusinessEventStreamUrl() {
        calls.push("events");
        return "wss://gateway.example.test/events";
      },
      async createTerminalStreamUrl() {
        calls.push("terminal");
        return "wss://gateway.example.test/terminal";
      }
    }
  });

  await runtime.stop();
  await runtime.stop();

  await assert.rejects(
    runtime.getBackendConfig(),
    DesktopRemoteAuthorizationError
  );
  await assert.rejects(
    runtime.getBusinessEventStreamUrl(),
    DesktopRemoteAuthorizationError
  );
  await assert.rejects(
    runtime.getTerminalStreamUrl({
      sessionId: "terminal-1",
      workspaceId: "assignment-1"
    }),
    DesktopRemoteAuthorizationError
  );
  await assert.rejects(runtime.start(), DesktopRemoteAuthorizationError);
  await assert.rejects(
    runtime.tuttidClient.getStartupWorkspace(),
    DesktopRemoteAuthorizationError
  );
  assert.deepEqual(calls, []);
});

test("remote backend runtime discards websocket tickets resolved after invalidation", async () => {
  const eventsTicket = createDeferred<unknown>();
  const restResult = createDeferred<null>();
  const terminalTicket = createDeferred<unknown>();
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities: ["terminal"] }),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {
      getStartupWorkspace() {
        return restResult.promise;
      }
    } as unknown as TuttidClient,
    wsTicketClient: {
      createBusinessEventStreamUrl() {
        return eventsTicket.promise;
      },
      createTerminalStreamUrl() {
        return terminalTicket.promise;
      }
    }
  });

  const eventsUrl = runtime.getBusinessEventStreamUrl();
  const startupWorkspace = runtime.tuttidClient.getStartupWorkspace();
  const terminalUrl = runtime.getTerminalStreamUrl({
    sessionId: "terminal-1",
    workspaceId: "assignment-1"
  });
  runtime.authorization.invalidate("authorization_invalidated");
  eventsTicket.resolve(
    createTestTicketEnvelope({
      assignmentId: "assignment-1",
      channel: "events",
      idempotencyKey: "late-events",
      ticketId: "late",
      url: "wss://gateway.example.test/events?ticket=late"
    })
  );
  restResult.resolve(null);
  terminalTicket.resolve(
    createTestTicketEnvelope({
      assignmentId: "assignment-1",
      channel: "terminal",
      idempotencyKey: "late-terminal",
      sessionId: "terminal-1",
      ticketId: "late",
      url: "wss://gateway.example.test/terminal?ticket=late"
    })
  );

  await assert.rejects(eventsUrl, DesktopRemoteAuthorizationError);
  await assert.rejects(startupWorkspace, DesktopRemoteAuthorizationError);
  await assert.rejects(terminalUrl, DesktopRemoteAuthorizationError);
});

test("remote typed Tuttid 401 invalidates authorization and clears issued tickets synchronously", async () => {
  const ticketUrl = "wss://gateway.example.test/events?ticket=issued";
  let cleanupCalls = 0;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {
      async getStartupWorkspace() {
        throw new TuttidProtocolError({
          code: "unauthorized",
          statusCode: 401
        });
      }
    } as unknown as TuttidClient,
    wsTicketClient: {
      async createBusinessEventStreamUrl(input) {
        return createTestTicketEnvelope({
          assignmentId: "assignment-1",
          channel: "events",
          idempotencyKey: input.idempotencyKey,
          ticketId: "issued",
          url: ticketUrl
        });
      },
      async createTerminalStreamUrl() {
        throw new Error("not used");
      }
    }
  });
  runtime.authorization.subscribe(() => {
    cleanupCalls += 1;
  });

  assert.equal(await runtime.getBusinessEventStreamUrl(), ticketUrl);
  await assert.rejects(
    runtime.tuttidClient.getStartupWorkspace(),
    DesktopRemoteAuthorizationError
  );
  assert.deepEqual(runtime.authorization.snapshot(), {
    active: false,
    epoch: 1,
    reason: "authorization_invalidated"
  });
  assert.equal(cleanupCalls, 1);
  assert.equal(
    runtime.consumeWebSocketTicketUrl(ticketUrl),
    false,
    "authorization cleanup removes already-issued tickets"
  );
});

test("remote Tuttid authorization invalidation requires the typed 401 unauthorized pair", async () => {
  for (const protocolError of [
    new TuttidProtocolError({ code: "unauthorized", statusCode: 403 }),
    new TuttidProtocolError({ code: "workspace_not_found", statusCode: 401 })
  ]) {
    const runtime = createDesktopRemoteBackendRuntime({
      accessTokenProvider: createAccessTokenProvider(),
      backendConfig: createRemoteBackendConfig(),
      rendererSessionBootstrap: createRendererSessionBootstrap(),
      tuttidClient: {
        async getStartupWorkspace() {
          throw protocolError;
        }
      } as unknown as TuttidClient,
      wsTicketClient: createTicketClient()
    });

    await assert.rejects(
      runtime.tuttidClient.getStartupWorkspace(),
      (error) => error === protocolError
    );
    assert.equal(runtime.authorization.snapshot().active, true);
  }
});

test("remote backend runtime fails closed before downstream calls without a valid access token", async () => {
  const calls: string[] = [];
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: {
      async getValidAccessToken() {
        calls.push("authorization");
        return null;
      }
    },
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {
      async getStartupWorkspace() {
        calls.push("rest");
        return null;
      }
    } as unknown as TuttidClient,
    wsTicketClient: {
      async createBusinessEventStreamUrl() {
        calls.push("ticket");
        return "wss://gateway.example.test/events";
      },
      async createTerminalStreamUrl() {
        calls.push("terminal");
        return "wss://gateway.example.test/terminal";
      }
    }
  });

  await assert.rejects(
    runtime.getBusinessEventStreamUrl(),
    DesktopRemoteAuthorizationError
  );
  await assert.rejects(
    runtime.tuttidClient.getStartupWorkspace(),
    DesktopRemoteAuthorizationError
  );
  assert.deepEqual(calls, ["authorization"]);
  assert.deepEqual(runtime.authorization.snapshot(), {
    active: false,
    epoch: 1,
    reason: "authorization_invalidated"
  });
});

test("remote backend runtime stop during access refresh prevents a late ticket call", async () => {
  const accessToken = createDeferred<string | null>();
  let tickets = 0;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: {
      getValidAccessToken() {
        return accessToken.promise;
      }
    },
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      async createBusinessEventStreamUrl() {
        tickets += 1;
        return "wss://gateway.example.test/events";
      },
      async createTerminalStreamUrl() {
        throw new Error("not used");
      }
    }
  });

  const streamUrl = runtime.getBusinessEventStreamUrl();
  const stop = runtime.stop();
  accessToken.resolve("late-access");

  await stop;
  await assert.rejects(streamUrl, DesktopRemoteAuthorizationError);
  assert.equal(tickets, 0);
});

function createTicketClient(): DesktopRemoteWebSocketTicketClient {
  return {
    createBusinessEventStreamUrl(input) {
      return Promise.resolve(
        createTestTicketEnvelope({
          assignmentId: input.assignmentId,
          channel: "events",
          idempotencyKey: input.idempotencyKey,
          ticketId: "events",
          url: "wss://gateway.example.test/events"
        })
      );
    },
    createTerminalStreamUrl(input) {
      return Promise.resolve(
        createTestTicketEnvelope({
          assignmentId: input.assignmentId,
          channel: "terminal",
          idempotencyKey: input.idempotencyKey,
          sessionId: input.sessionId,
          ticketId: "terminal",
          url: "wss://gateway.example.test/terminal"
        })
      );
    }
  };
}

function createTestTicketEnvelope(input: {
  afterSeq?: number;
  assignmentId: string;
  channel: "events" | "terminal";
  idempotencyKey: string;
  sessionId?: string;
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
      url: input.url,
      ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId })
    }
  };
}

function createPreviewResolverClient(): DesktopRemotePreviewResolverClient {
  return {
    async resolvePreviewUrl(input) {
      const baseUrl = input.previewBaseUrl.endsWith("/")
        ? input.previewBaseUrl
        : `${input.previewBaseUrl}/`;
      return `${baseUrl}port/${input.port}/${input.path}`;
    }
  };
}

function createMergeRequestEnsureClient(): DesktopRemoteMergeRequestEnsureClient {
  return {
    async ensureMergeRequest(input) {
      return {
        assignmentId: input.assignmentId,
        sourceBranch: null,
        status: "unavailable",
        targetBranch: null,
        title: null,
        updatedAt: null,
        url: null
      };
    }
  };
}

function createAccessTokenProvider(): {
  getValidAccessToken(): Promise<string>;
} {
  return {
    async getValidAccessToken() {
      return "short-lived-access";
    }
  };
}

function createRendererSessionBootstrap(): {
  clear(): Promise<void>;
  establish(): Promise<void>;
} {
  return {
    async clear() {},
    async establish() {}
  };
}

function createRemoteBackendConfig(
  overrides: Partial<RemoteBackendConfig> = {}
): RemoteBackendConfig {
  return {
    apiBaseUrl: "https://gateway.example.test/api/",
    assignmentId: "assignment-1",
    capabilities: [],
    minimumClientVersion: "1.2.3",
    previewBaseUrl: "https://preview.example.test/",
    schemaVersion: 1,
    watermarkText: "intern@example.test · assignment-1",
    wsTicketUrl: "https://gateway.example.test/ws-tickets",
    ...overrides
  };
}

function createAgentEnvironmentIssueReport(): DesktopAgentEnvironmentIssueReport {
  return {
    accountPresent: true,
    adapterInstalled: true,
    adapterRequiredVersion: "1.0.0",
    adapterTarget: "codex",
    adapterVersion: "1.0.0",
    apiEndpoint: "https://api.example.test",
    authenticated: true,
    availabilityStatus: "ready",
    cliInstalled: true,
    cliPath: "/workspace/bin/codex",
    cliVersion: "1.0.0",
    clientTimestamp: 1749124800000,
    consentGiven: true,
    networkApiStatus: "reachable",
    networkProxyConfigured: null,
    networkProxyReachable: null,
    networkRegistryReachable: true,
    provider: "codex",
    proxyUrl: "",
    reasonCode: "",
    registryEndpoint: "https://registry.example.test"
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  reject(error: unknown): void;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

test("remote backend runtime rejects non-HTTPS and credentialed bootstrap URLs", () => {
  const base = createRemoteBackendConfig();
  for (const backendConfig of [
    { ...base, apiBaseUrl: "http://gateway.example.test/api/" },
    { ...base, wsTicketUrl: "file:///tmp/ticket" },
    {
      ...base,
      wsTicketUrl: "https://gateway.example.test/ticket?token=secret"
    },
    {
      ...base,
      previewBaseUrl: "https://user:password@preview.example.test/"
    }
  ]) {
    assert.throws(
      () =>
        createDesktopRemoteBackendRuntime({
          accessTokenProvider: createAccessTokenProvider(),
          backendConfig,
          rendererSessionBootstrap: createRendererSessionBootstrap(),
          tuttidClient: {} as TuttidClient,
          wsTicketClient: createTicketClient()
        }),
      /absolute HTTPS URL/u
    );
  }
});

test("remote backend runtime rejects insecure websocket ticket routes", async () => {
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig({ capabilities: ["terminal"] }),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      createBusinessEventStreamUrl(input) {
        return Promise.resolve(
          createTestTicketEnvelope({
            assignmentId: input.assignmentId,
            channel: "events",
            idempotencyKey: input.idempotencyKey,
            ticketId: "insecure-events",
            url: "ws://gateway.example.test/events?ticket=1"
          })
        );
      },
      createTerminalStreamUrl(input) {
        return Promise.resolve(
          createTestTicketEnvelope({
            assignmentId: input.assignmentId,
            channel: "terminal",
            idempotencyKey: input.idempotencyKey,
            sessionId: input.sessionId,
            ticketId: "credentialed-terminal",
            url: "wss://user:password@gateway.example.test/terminal"
          })
        );
      }
    }
  });

  await assert.rejects(
    runtime.getBusinessEventStreamUrl(),
    /response is invalid/u
  );
  await assert.rejects(
    runtime.getTerminalStreamUrl({
      sessionId: "terminal-1",
      workspaceId: "assignment-1"
    }),
    /response is invalid/u
  );
});

test("remote backend runtime rejects websocket URLs that expose the main access token", async () => {
  const accessToken = "main/access token";
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: {
      async getValidAccessToken() {
        return accessToken;
      }
    },
    backendConfig: createRemoteBackendConfig({ capabilities: ["terminal"] }),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      createBusinessEventStreamUrl(input) {
        return Promise.resolve(
          createTestTicketEnvelope({
            assignmentId: input.assignmentId,
            channel: "events",
            idempotencyKey: input.idempotencyKey,
            ticketId: "token-events",
            url: "wss://gateway.example.test/events?ticket=main%2Faccess%20token"
          })
        );
      },
      createTerminalStreamUrl(input) {
        return Promise.resolve(
          createTestTicketEnvelope({
            assignmentId: input.assignmentId,
            channel: "terminal",
            idempotencyKey: input.idempotencyKey,
            sessionId: input.sessionId,
            ticketId: "token-terminal",
            url: "wss://gateway.example.test/terminal/main%252Faccess%2520token"
          })
        );
      }
    }
  });

  await assert.rejects(
    runtime.getBusinessEventStreamUrl(),
    /must not expose the main access token/u
  );
  await assert.rejects(
    runtime.getTerminalStreamUrl({
      sessionId: "terminal-1",
      workspaceId: "assignment-1"
    }),
    /must not expose the main access token/u
  );
});

test("remote backend runtime rejects websocket tickets from another origin", async () => {
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: createAccessTokenProvider(),
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      createBusinessEventStreamUrl(input) {
        return Promise.resolve(
          createTestTicketEnvelope({
            assignmentId: input.assignmentId,
            channel: "events",
            idempotencyKey: input.idempotencyKey,
            ticketId: "other-events",
            url: "wss://other.example.test/events?ticket=1"
          })
        );
      },
      createTerminalStreamUrl(input) {
        return Promise.resolve(
          createTestTicketEnvelope({
            assignmentId: input.assignmentId,
            channel: "terminal",
            idempotencyKey: input.idempotencyKey,
            sessionId: input.sessionId,
            ticketId: "other-terminal",
            url: "wss://other.example.test/terminal?ticket=1"
          })
        );
      }
    }
  });

  await assert.rejects(
    runtime.getBusinessEventStreamUrl(),
    /configured Gateway origin/u
  );
});

test("remote backend runtime binds terminal tickets to the assignment workspace", async () => {
  let accessTokenCalls = 0;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: {
      async getValidAccessToken() {
        accessTokenCalls += 1;
        return "short-lived-access";
      }
    },
    backendConfig: createRemoteBackendConfig({ capabilities: ["terminal"] }),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: createTicketClient()
  });

  await assert.rejects(
    runtime.getTerminalStreamUrl({
      sessionId: "terminal-1",
      workspaceId: "assignment-2"
    }),
    /match the authenticated assignment/u
  );
  await assert.rejects(
    runtime.getTerminalStreamUrl({
      sessionId: " ",
      workspaceId: "assignment-1"
    }),
    /sessionId is required/u
  );
  for (const sessionId of ["terminal\n1", "x".repeat(257)]) {
    await assert.rejects(
      runtime.getTerminalStreamUrl({
        sessionId,
        workspaceId: "assignment-1"
      }),
      /terminal sessionId is invalid/u
    );
  }
  await assert.rejects(
    runtime.getTerminalStreamUrl({
      afterSeq: -1,
      sessionId: "terminal-1",
      workspaceId: "assignment-1"
    }),
    /afterSeq must be a non-negative integer/u
  );
  assert.equal(accessTokenCalls, 0);
});

test("remote backend network policy carries assignment-bound HTTP inputs and ticket WSS origin", () => {
  assert.deepEqual(
    resolveDesktopRemoteNetworkPolicy({
      ...createRemoteBackendConfig({ capabilities: ["preview"] }),
      previewBaseUrl: "https://preview.example.test/assignment-1/"
    }),
    {
      apiBaseUrl: "https://gateway.example.test/api/",
      assignmentId: "assignment-1",
      capabilities: ["preview"],
      allowedWebSocketOrigins: ["wss://gateway.example.test"],
      previewBaseUrl: "https://preview.example.test/assignment-1/"
    }
  );
});

test("remote backend network policy accepts only the runtime remote discriminant", () => {
  assert.deepEqual(
    resolveDesktopRemoteNetworkPolicy({
      mode: "remote",
      ...createRemoteBackendConfig({ capabilities: ["terminal"] })
    }),
    {
      apiBaseUrl: "https://gateway.example.test/api/",
      assignmentId: "assignment-1",
      capabilities: ["terminal"],
      allowedWebSocketOrigins: ["wss://gateway.example.test"]
    }
  );
  assert.throws(
    () =>
      resolveDesktopRemoteNetworkPolicy({
        mode: "remote",
        ...createRemoteBackendConfig(),
        unexpected: true
      } as Extract<DesktopBackendConfig, { mode: "remote" }>),
    /fields do not match/u
  );
});

test("remote backend config rejects schema drift and unknown capabilities", () => {
  for (const [backendConfig, pattern] of [
    [
      { ...createRemoteBackendConfig(), schemaVersion: 2 },
      /schemaVersion is unsupported/u
    ],
    [
      { ...createRemoteBackendConfig(), unexpected: true },
      /fields do not match/u
    ],
    [
      { ...createRemoteBackendConfig(), capabilities: ["terminal", "admin"] },
      /capability is unsupported/u
    ],
    [
      { ...createRemoteBackendConfig(), minimumClientVersion: "latest" },
      /semantic version/u
    ],
    [
      { ...createRemoteBackendConfig(), minimumClientVersion: "1.2.3-rc..1" },
      /semantic version/u
    ],
    [
      { ...createRemoteBackendConfig(), assignmentId: "../other" },
      /assignmentId is invalid/u
    ]
  ] as const) {
    assert.throws(
      () =>
        createDesktopRemoteBackendRuntime({
          accessTokenProvider: createAccessTokenProvider(),
          backendConfig: backendConfig as RemoteBackendConfig,
          rendererSessionBootstrap: createRendererSessionBootstrap(),
          tuttidClient: {} as TuttidClient,
          wsTicketClient: createTicketClient()
        }),
      pattern
    );
  }
});

test("remote terminal tickets require the terminal capability", async () => {
  let calls = 0;
  let accessTokenCalls = 0;
  const runtime = createDesktopRemoteBackendRuntime({
    accessTokenProvider: {
      async getValidAccessToken() {
        accessTokenCalls += 1;
        return "short-lived-access";
      }
    },
    backendConfig: createRemoteBackendConfig(),
    rendererSessionBootstrap: createRendererSessionBootstrap(),
    tuttidClient: {} as TuttidClient,
    wsTicketClient: {
      ...createTicketClient(),
      createTerminalStreamUrl() {
        calls += 1;
        return Promise.resolve("wss://gateway.example.test/terminal");
      }
    }
  });

  await assert.rejects(
    runtime.getTerminalStreamUrl({
      sessionId: "terminal-1",
      workspaceId: "assignment-1"
    }),
    /not authorized: terminal/u
  );
  assert.equal(calls, 0);
  assert.equal(accessTokenCalls, 0);
});

test("remote network policy omits preview when the capability is absent", () => {
  assert.deepEqual(
    resolveDesktopRemoteNetworkPolicy(createRemoteBackendConfig()),
    {
      apiBaseUrl: "https://gateway.example.test/api/",
      assignmentId: "assignment-1",
      capabilities: [],
      allowedWebSocketOrigins: ["wss://gateway.example.test"]
    }
  );
});
