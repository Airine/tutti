import assert from "node:assert/strict";
import test from "node:test";
import type { IpcMainInvokeEvent } from "electron";
import {
  desktopIpcChannels,
  type DesktopInvokeChannel
} from "../../shared/contracts/ipc.ts";
import { resolveDesktopHostPolicy } from "../desktopHostPolicy.ts";
import type { DesktopWindowAccess } from "../host/desktopWindowAccess.ts";
import type {
  WorkspaceLaunchAgentWindowInput,
  WorkspaceLaunchOwnerWindow
} from "../host/workspaceLaunch.ts";
import type { registerDesktopIpcHandler } from "./handle.ts";
import {
  registerRemoteHostIpc,
  type RemoteHostIpcDependencies
} from "./registerRemoteHost.ts";
import type {
  RemoteHostOwnerWindow,
  RemoteHostWindowIpcAdapters
} from "./registerRemoteHostWindow.ts";

test("Remote host IPC registers only the capability-independent allowlist", () => {
  const harness = createRemoteHostIpcHarness([]);

  assert.deepEqual(harness.registeredChannels(), [
    desktopIpcChannels.host.window.approveClose,
    desktopIpcChannels.host.window.capturePreview,
    desktopIpcChannels.host.window.minimize,
    desktopIpcChannels.host.window.toggleMaximize,
    desktopIpcChannels.host.workspace.showWorkspace
  ]);
  assert.equal(
    harness.hasHandler(
      desktopIpcChannels.host.workspace.openWorkspaceAppFolder
    ),
    false
  );
  assert.equal(
    harness.hasHandler(desktopIpcChannels.host.files.selectUploadFiles),
    false
  );
  assert.equal(
    harness.hasHandler(desktopIpcChannels.host.window.openAgentWindow),
    false
  );
});

test("Remote host IPC adds the agent-window channel only for the agent capability", () => {
  const harness = createRemoteHostIpcHarness(["agent"]);

  assert.deepEqual(harness.registeredChannels(), [
    desktopIpcChannels.host.window.approveClose,
    desktopIpcChannels.host.window.capturePreview,
    desktopIpcChannels.host.window.minimize,
    desktopIpcChannels.host.window.openAgentWindow,
    desktopIpcChannels.host.window.toggleMaximize,
    desktopIpcChannels.host.workspace.showWorkspace
  ]);
});

test("Remote host IPC never captures window content and preserves allowed workspace routing", async () => {
  const owner = createOwnerWindow();
  const harness = createRemoteHostIpcHarness([], owner.window);

  const captureResult = await harness.invoke(
    desktopIpcChannels.host.window.capturePreview,
    harness.event,
    {
      rect: { height: 10, width: 10, x: 0, y: 0 }
    }
  );
  assert.equal(captureResult, null);
  assert.equal(harness.ownerResolutionCalls(), 0);

  await harness.invoke(
    desktopIpcChannels.host.window.approveClose,
    harness.event
  );
  assert.deepEqual(harness.approvedCloseWindows, [owner.window]);

  await harness.invoke(
    desktopIpcChannels.host.workspace.showWorkspace,
    harness.event,
    "assignment-workspace"
  );
  assert.deepEqual(harness.shownWorkspaces, [
    {
      ownerWindow: owner.window,
      workspaceID: "assignment-workspace"
    }
  ]);
});

test("Remote window controls ignore unavailable or destroyed owners", async () => {
  const noOwnerHarness = createRemoteHostIpcHarness([], null);
  await noOwnerHarness.invoke(
    desktopIpcChannels.host.window.minimize,
    noOwnerHarness.event
  );
  await noOwnerHarness.invoke(
    desktopIpcChannels.host.window.toggleMaximize,
    noOwnerHarness.event
  );

  const destroyedOwner = createOwnerWindow({ destroyed: true });
  const destroyedHarness = createRemoteHostIpcHarness(
    [],
    destroyedOwner.window
  );
  await destroyedHarness.invoke(
    desktopIpcChannels.host.window.minimize,
    destroyedHarness.event
  );
  await destroyedHarness.invoke(
    desktopIpcChannels.host.window.toggleMaximize,
    destroyedHarness.event
  );
  assert.equal(destroyedOwner.minimizeCalls(), 0);
  assert.deepEqual(destroyedOwner.fullScreenChanges, []);
});

test("Remote window controls minimize and toggle fullscreen for a live owner", async () => {
  const owner = createOwnerWindow();
  const harness = createRemoteHostIpcHarness([], owner.window);

  await harness.invoke(desktopIpcChannels.host.window.minimize, harness.event);
  await harness.invoke(
    desktopIpcChannels.host.window.toggleMaximize,
    harness.event
  );
  await harness.invoke(
    desktopIpcChannels.host.window.toggleMaximize,
    harness.event
  );

  assert.equal(owner.minimizeCalls(), 1);
  assert.deepEqual(owner.fullScreenChanges, [true, false]);
});

test("Remote agent-window IPC validates and normalizes renderer input", async () => {
  const owner = createOwnerWindow();
  const harness = createRemoteHostIpcHarness(["agent"], owner.window);

  await harness.invoke(
    desktopIpcChannels.host.window.openAgentWindow,
    harness.event,
    {
      agentSessionId: " session-1 ",
      agentTargetId: "   ",
      provider: " codex ",
      providerTargets: [],
      workspaceId: " assignment-workspace "
    }
  );

  assert.deepEqual(harness.shownAgents, [
    {
      agentSessionID: "session-1",
      agentTargetID: null,
      provider: "codex",
      providerStatusSnapshot: null,
      providerTargets: [],
      workspaceID: "assignment-workspace"
    }
  ]);
  assert.equal(owner.minimizeCalls(), 1);

  await assert.rejects(
    async () =>
      harness.invoke(
        desktopIpcChannels.host.window.openAgentWindow,
        harness.event,
        { workspaceId: "   " }
      ),
    /workspaceId is required/u
  );
  assert.equal(harness.shownAgents.length, 1);
  assert.equal(owner.minimizeCalls(), 1);
});

test("Remote agent-window IPC rechecks the owner after the launch awaits", async () => {
  const owner = createOwnerWindow();
  const harness = createRemoteHostIpcHarness(["agent"], owner.window, () => {
    owner.destroy();
  });

  await harness.invoke(
    desktopIpcChannels.host.window.openAgentWindow,
    harness.event,
    { workspaceId: "assignment-workspace" }
  );

  assert.equal(owner.minimizeCalls(), 0);
});

function createRemoteHostIpcHarness(
  capabilities: readonly "agent"[],
  ownerWindow: RemoteHostOwnerWindow | null = null,
  onShowAgentWindow?: () => void
) {
  const handlers = new Map<
    DesktopInvokeChannel,
    (...args: unknown[]) => unknown
  >();
  const shownAgents: WorkspaceLaunchAgentWindowInput[] = [];
  const shownWorkspaces: Array<{
    ownerWindow: WorkspaceLaunchOwnerWindow | null;
    workspaceID: string;
  }> = [];
  const approvedCloseWindows: Array<WorkspaceLaunchOwnerWindow | null> = [];
  const event = {} as IpcMainInvokeEvent;
  let ownerResolutionCalls = 0;
  const workspaceLaunch: RemoteHostIpcDependencies["workspaceLaunch"] = {
    async showAgentWindow(input) {
      shownAgents.push(input);
      onShowAgentWindow?.();
    },
    async showWorkspace(resolvedOwnerWindow, workspaceID) {
      shownWorkspaces.push({
        ownerWindow: resolvedOwnerWindow,
        workspaceID
      });
    }
  };
  const registerHandler = ((
    channel: DesktopInvokeChannel,
    handler: (...args: unknown[]) => unknown
  ) => {
    assert.equal(handlers.has(channel), false, `duplicate handler: ${channel}`);
    handlers.set(channel, handler);
  }) as typeof registerDesktopIpcHandler;
  const windowAccess: DesktopWindowAccess = {
    async approveClose(resolvedOwnerWindow) {
      approvedCloseWindows.push(resolvedOwnerWindow ?? null);
    }
  };
  const adapters: RemoteHostWindowIpcAdapters = {
    registerHandler,
    resolveOwnerWindow(receivedEvent) {
      assert.equal(receivedEvent, event);
      ownerResolutionCalls += 1;
      return ownerWindow;
    },
    windowAccess
  };
  const hostPolicy = resolveDesktopHostPolicy("remote", capabilities);

  registerRemoteHostIpc(
    {
      allowAgentWindows: hostPolicy.allowAgent,
      workspaceLaunch
    },
    adapters
  );

  return {
    approvedCloseWindows,
    event,
    hasHandler(channel: DesktopInvokeChannel): boolean {
      return handlers.has(channel);
    },
    invoke(channel: DesktopInvokeChannel, ...args: unknown[]): unknown {
      const handler = handlers.get(channel);
      assert.ok(handler, `missing handler: ${channel}`);
      return handler(...args);
    },
    ownerResolutionCalls: () => ownerResolutionCalls,
    registeredChannels(): DesktopInvokeChannel[] {
      return [...handlers.keys()].sort();
    },
    shownAgents,
    shownWorkspaces
  };
}

function createOwnerWindow(options: { destroyed?: boolean } = {}) {
  let destroyed = options.destroyed === true;
  let fullScreen = false;
  let minimizeCallCount = 0;
  const fullScreenChanges: boolean[] = [];
  const window: RemoteHostOwnerWindow = {
    close() {
      destroyed = true;
    },
    destroy() {
      destroyed = true;
    },
    isDestroyed() {
      return destroyed;
    },
    isFullScreen() {
      return fullScreen;
    },
    minimize() {
      minimizeCallCount += 1;
    },
    setFullScreen(nextFullScreen) {
      fullScreen = nextFullScreen;
      fullScreenChanges.push(nextFullScreen);
    }
  };
  return {
    destroy() {
      destroyed = true;
    },
    fullScreenChanges,
    minimizeCalls: () => minimizeCallCount,
    window
  };
}
