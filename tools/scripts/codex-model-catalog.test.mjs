import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assignmentCodexModels,
  createCodexModelCatalog
} from "../docker-simulations/agent-runtime/generate-codex-model-catalog.mjs";
import { createPiModelConfig } from "../docker-simulations/agent-runtime/generate-pi-model-config.mjs";

const workspaceRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".."
);

test("Codex assignment catalog defines metadata for every allowed model", () => {
  const catalog = createCodexModelCatalog({
    models: [
      {
        slug: "gpt-5.4",
        display_name: "GPT-5.4",
        base_instructions: "bundled Codex instructions",
        context_window: 272_000,
        max_context_window: 1_000_000,
        input_modalities: ["text", "image"],
        supports_search_tool: true
      }
    ]
  });

  assert.equal(catalog.models.length, 20);
  assert.deepEqual(
    catalog.models.map((model) => model.slug),
    assignmentCodexModels.map((model) => model.slug)
  );
  assert.equal(new Set(catalog.models.map((model) => model.slug)).size, 20);
  assert.ok(
    catalog.models.every(
      (model) =>
        model.base_instructions === "bundled Codex instructions" &&
        model.supported_in_api === true &&
        model.supports_search_tool === false &&
        model.use_responses_lite === false
    )
  );

  const k3 = catalog.models.find((model) => model.slug === "k3");
  assert.equal(k3.context_window, 1_048_576);
  assert.equal(k3.supports_image_detail_original, true);

  const deepSeek = catalog.models.find(
    (model) => model.slug === "deepseek-v4-pro"
  );
  assert.equal(deepSeek.context_window, 1_000_000);
  assert.deepEqual(deepSeek.input_modalities, ["text"]);
});

test("agent runtime bakes and runner selects the Codex assignment catalog", async () => {
  const [dockerfile, runner] = await Promise.all([
    readFile(
      resolve(
        workspaceRoot,
        "tools/docker-simulations/agent-runtime/Dockerfile"
      ),
      "utf8"
    ),
    readFile(
      resolve(workspaceRoot, "tools/docker-simulations/runnerd/server.mjs"),
      "utf8"
    )
  ]);

  assert.match(dockerfile, /codex debug models/u);
  assert.match(
    dockerfile,
    /\/opt\/tutti-agent-runtime\/codex-model-catalog\.json/u
  );
  assert.match(runner, /model_catalog_json=/u);
  assert.match(
    runner,
    /\/opt\/tutti-agent-runtime\/codex-model-catalog\.json/u
  );
});

test("Pi receives the same assignment model policy through its process broker", async () => {
  const baseUrl =
    "http://192.168.194.80:8082/internal/v1/agent-processes/proc-0123456789abcdef0123456789abcdef/v1";
  const config = createPiModelConfig(baseUrl);
  const provider = config.providers["tutti-sandbox"];
  assert.equal(provider.baseUrl, baseUrl);
  assert.equal(provider.api, "openai-responses");
  assert.equal(provider.apiKey, "$OPENAI_API_KEY");
  assert.equal(provider.models.length, 20);
  assert.ok(provider.models.every((model) => model.maxTokens <= 4_096));
  assert.deepEqual(
    provider.models.map((model) => model.id),
    assignmentCodexModels.map((model) => model.slug)
  );
  assert.doesNotMatch(JSON.stringify(config), /sk-[A-Za-z0-9]/u);

  const [dockerfile, entrypoint, runner] = await Promise.all([
    readFile(
      resolve(
        workspaceRoot,
        "tools/docker-simulations/agent-runtime/Dockerfile"
      ),
      "utf8"
    ),
    readFile(
      resolve(
        workspaceRoot,
        "tools/docker-simulations/agent-runtime/entrypoint.sh"
      ),
      "utf8"
    ),
    readFile(
      resolve(workspaceRoot, "tools/docker-simulations/runnerd/server.mjs"),
      "utf8"
    )
  ]);
  assert.match(dockerfile, /node_modules\/\.bin\/pi/u);
  assert.match(dockerfile, /node:24-bookworm-slim@sha256:/u);
  assert.match(entrypoint, /generate-pi-model-config\.mjs/u);
  assert.match(runner, /TUTTI_PI_BASE_URL=/u);
  assert.match(runner, /PI_CODING_AGENT_DIR=\/tmp\/pi-agent/u);
});
