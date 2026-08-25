import assert from "node:assert/strict";
import test from "node:test";
import type {
  DesktopWorkbenchContributionContext,
  DesktopWorkbenchContributionFactory
} from "./workspaceWorkbenchContributionFactory";
import type { RemoteDesktopCapability } from "@shared/contracts/runtime";
import { createWorkspaceWorkbenchContributionRegistryResult } from "./workspaceWorkbenchContributionRegistry.ts";
import type { WorkspaceWorkbenchRemoteContributionCapability } from "../workspaceWorkbenchRuntimeAccess.ts";

test("workbench contribution registry sorts factories and skips unavailable entries", () => {
  const registry = createWorkspaceWorkbenchContributionRegistryResult({
    context: createContext("local", []),
    factories: [
      createFactory({
        id: "terminal",
        order: 40,
        requiredRemoteCapability: "terminal"
      }),
      createFactory({
        id: "files",
        order: 10,
        requiredRemoteCapability: "files"
      }),
      createFactory({
        id: "browser",
        order: 20,
        requiredRemoteCapability: null,
        unavailable: true
      })
    ]
  });

  assert.deepEqual(
    registry.contributions.map((contribution) => contribution.id),
    ["files", "terminal"]
  );
});

test("workbench contribution registry disposes contributions in reverse order once", () => {
  const disposed: string[] = [];
  const registry = createWorkspaceWorkbenchContributionRegistryResult({
    context: createContext("remote", ["files", "terminal"]),
    factories: [
      createFactory({
        id: "files",
        onDispose: () => disposed.push("files"),
        order: 10,
        requiredRemoteCapability: "files"
      }),
      createFactory({
        id: "terminal",
        onDispose: () => {
          disposed.push("terminal");
          throw new Error("terminal cleanup failed");
        },
        order: 40,
        requiredRemoteCapability: "terminal"
      })
    ]
  });

  assert.doesNotThrow(() => registry.dispose());
  registry.dispose();

  assert.deepEqual(disposed, ["terminal", "files"]);
});

test("workbench contribution registry projects local and remote capabilities", () => {
  const factories = [
    createFactory({
      id: "issue-manager",
      order: 0,
      requiredRemoteCapability: null
    }),
    createFactory({
      id: "files",
      order: 10,
      requiredRemoteCapability: "files"
    }),
    createFactory({
      id: "file-preview",
      order: 15,
      requiredRemoteCapability: "files"
    }),
    createFactory({
      id: "app-center",
      order: 18,
      requiredRemoteCapability: null
    }),
    createFactory({
      id: "browser",
      order: 20,
      requiredRemoteCapability: null
    }),
    createFactory({
      id: "remote-preview",
      order: 25,
      requiredRemoteCapability: "preview"
    }),
    createFactory({
      id: "agent",
      order: 30,
      requiredRemoteCapability: "agent"
    }),
    createFactory({
      id: "git-diff",
      order: 34,
      requiredRemoteCapability: "git"
    }),
    createFactory({
      id: "merge-request",
      order: 35,
      requiredRemoteCapability: "merge-request"
    }),
    createFactory({
      id: "terminal",
      order: 40,
      requiredRemoteCapability: "terminal"
    })
  ];
  const cases: readonly {
    capabilities: readonly RemoteDesktopCapability[];
    expected: readonly string[];
    mode: "local" | "remote";
    name: string;
  }[] = [
    {
      capabilities: [],
      expected: [
        "issue-manager",
        "files",
        "file-preview",
        "app-center",
        "browser",
        "remote-preview",
        "agent",
        "git-diff",
        "merge-request",
        "terminal"
      ],
      mode: "local",
      name: "local keeps every contribution"
    },
    {
      capabilities: [],
      expected: [],
      mode: "remote",
      name: "remote without capabilities fails closed"
    },
    {
      capabilities: ["files"],
      expected: ["files", "file-preview"],
      mode: "remote",
      name: "files enables files and file preview"
    },
    {
      capabilities: ["agent"],
      expected: ["agent"],
      mode: "remote",
      name: "agent enables only AgentGUI"
    },
    {
      capabilities: ["terminal"],
      expected: ["terminal"],
      mode: "remote",
      name: "terminal enables only terminal"
    },
    {
      capabilities: ["git"],
      expected: ["git-diff"],
      mode: "remote",
      name: "git enables only workspace changes"
    },
    {
      capabilities: ["merge-request"],
      expected: ["merge-request"],
      mode: "remote",
      name: "merge-request enables only the MR workflow"
    },
    {
      capabilities: ["preview"],
      expected: ["remote-preview"],
      mode: "remote",
      name: "preview enables only the authenticated preview contribution"
    },
    {
      capabilities: [
        "agent",
        "files",
        "git",
        "merge-request",
        "preview",
        "terminal"
      ],
      expected: [
        "files",
        "file-preview",
        "remote-preview",
        "agent",
        "git-diff",
        "merge-request",
        "terminal"
      ],
      mode: "remote",
      name: "all remote capabilities still exclude Local-only contributions"
    }
  ];

  for (const entry of cases) {
    const registry = createWorkspaceWorkbenchContributionRegistryResult({
      context: createContext(entry.mode, entry.capabilities),
      factories
    });
    assert.deepEqual(
      registry.contributions.map((contribution) => contribution.id),
      entry.expected,
      entry.name
    );
  }
});

function createFactory(input: {
  id: string;
  onDispose?: () => void;
  order: number;
  requiredRemoteCapability: WorkspaceWorkbenchRemoteContributionCapability | null;
  unavailable?: boolean;
}): DesktopWorkbenchContributionFactory {
  return {
    id: input.id,
    order: input.order,
    requiredRemoteCapability: input.requiredRemoteCapability,
    create() {
      if (input.unavailable) {
        return null;
      }

      return {
        dispose: input.onDispose,
        id: input.id
      };
    }
  };
}

function createContext(
  runtimeMode: "local" | "remote",
  remoteCapabilities: readonly RemoteDesktopCapability[]
): DesktopWorkbenchContributionContext {
  return {
    remoteCapabilities,
    runtimeMode
  } as DesktopWorkbenchContributionContext;
}
