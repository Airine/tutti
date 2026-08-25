import assert from "node:assert/strict";
import test from "node:test";
import type { TuttidClient } from "@tutti-os/client-tuttid-ts";
import type {
  DesktopComputerUseApi,
  DesktopDeveloperApi,
  DesktopRuntimeApi
} from "@preload/types";
import { createDesktopWorkspaceSettingsClient } from "./desktopWorkspaceSettingsClient.ts";

test("desktop workspace settings uses the injected typed tuttid client", async () => {
  const calls: string[] = [];
  const provider = {
    baseUrl: "https://models.example.com",
    enabled: true,
    hasApiKey: true,
    models: [{ id: "model-1", name: "Model 1", provider: "openai" }],
    provider: "openai",
    updatedAt: "2026-07-10T00:00:00Z",
    workspaceId: "workspace-1"
  } as const;
  const tuttidClient = {
    async clearWorkspaceAgentSessions() {
      calls.push("clear");
      return { removedMessages: 3, removedSessions: 2 };
    },
    async deleteManagedModelProvider() {
      calls.push("delete");
    },
    async listManagedModelProviderModels() {
      calls.push("models");
      return { models: provider.models };
    },
    async listManagedModelProviders() {
      calls.push("list");
      return { providers: [provider] };
    },
    async putManagedModelProvider() {
      calls.push("put");
      return { provider };
    },
    async testManagedModelProvider() {
      calls.push("test");
    }
  } as unknown as TuttidClient;
  const client = createDesktopWorkspaceSettingsClient({
    computerUseApi: {} as DesktopComputerUseApi,
    developerApi: {} as DesktopDeveloperApi,
    runtimeApi: {
      async getBackendConfig() {
        throw new Error("settings must not derive backend transport");
      }
    } as unknown as DesktopRuntimeApi,
    tuttidClient
  });

  assert.deepEqual(await client.listManagedModelProviders("workspace-1"), [
    provider
  ]);
  assert.deepEqual(
    await client.listManagedModelProviderModels("workspace-1", "openai"),
    provider.models
  );
  assert.deepEqual(
    await client.putManagedModelProvider("workspace-1", "openai", {
      enabled: true,
      models: [...provider.models]
    }),
    provider
  );
  assert.deepEqual(await client.clearWorkspaceAgentSessions("workspace-1"), {
    removedMessages: 3,
    removedSessions: 2
  });
  await client.testManagedModelProvider("workspace-1", "openai");
  await client.deleteManagedModelProvider("workspace-1", "openai");

  assert.deepEqual(calls, ["list", "models", "put", "clear", "test", "delete"]);
});
