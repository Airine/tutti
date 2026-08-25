#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const assignmentCodexModels = Object.freeze([
  {
    slug: "gpt-5.6-terra",
    displayName: "GPT-5.6 Terra",
    contextWindow: 1_050_000,
    inputModalities: ["text"]
  },
  {
    slug: "gpt-5.6-luna",
    displayName: "GPT-5.6 Luna",
    contextWindow: 1_050_000,
    inputModalities: ["text"]
  },
  {
    slug: "gpt-5.6-sol",
    displayName: "GPT-5.6 Sol",
    contextWindow: 1_050_000,
    inputModalities: ["text"]
  },
  {
    slug: "gpt-5.5",
    displayName: "GPT-5.5",
    contextWindow: 1_050_000,
    inputModalities: ["text"]
  },
  {
    slug: "gpt-5.4",
    displayName: "GPT-5.4",
    contextWindow: 1_050_000,
    inputModalities: ["text"]
  },
  {
    slug: "deepseek-v4-pro",
    displayName: "DeepSeek V4 Pro",
    contextWindow: 1_000_000,
    inputModalities: ["text"]
  },
  {
    slug: "deepseek-v4-flash",
    displayName: "DeepSeek V4 Flash",
    contextWindow: 1_000_000,
    inputModalities: ["text"]
  },
  {
    slug: "kimi-for-coding",
    displayName: "Kimi for Coding",
    contextWindow: 262_144,
    inputModalities: ["text", "image"]
  },
  {
    slug: "kimi-for-coding-highspeed",
    displayName: "Kimi for Coding Highspeed",
    contextWindow: 262_144,
    inputModalities: ["text", "image"]
  },
  {
    slug: "k3",
    displayName: "K3",
    contextWindow: 1_048_576,
    inputModalities: ["text", "image"]
  },
  {
    slug: "minimax-m3",
    displayName: "MiniMax M3",
    contextWindow: 1_048_576,
    inputModalities: ["text", "image"]
  },
  {
    slug: "glm-5.2",
    displayName: "GLM-5.2",
    contextWindow: 200_000,
    inputModalities: ["text"]
  },
  {
    slug: "glm-5.1",
    displayName: "GLM-5.1",
    contextWindow: 200_000,
    inputModalities: ["text"]
  },
  {
    slug: "glm-5",
    displayName: "GLM-5",
    contextWindow: 200_000,
    inputModalities: ["text"]
  },
  {
    slug: "glm-5-turbo",
    displayName: "GLM-5 Turbo",
    contextWindow: 200_000,
    inputModalities: ["text"]
  },
  {
    slug: "glm-4.7",
    displayName: "GLM-4.7",
    contextWindow: 200_000,
    inputModalities: ["text"]
  },
  {
    slug: "glm-4.6",
    displayName: "GLM-4.6",
    contextWindow: 200_000,
    inputModalities: ["text"]
  },
  {
    slug: "glm-4.5",
    displayName: "GLM-4.5",
    contextWindow: 128_000,
    inputModalities: ["text"]
  },
  {
    slug: "glm-4.5-air",
    displayName: "GLM-4.5 Air",
    contextWindow: 128_000,
    inputModalities: ["text"]
  },
  {
    slug: "doubao-seed-evolving",
    displayName: "Doubao Seed Evolving",
    contextWindow: 262_144,
    inputModalities: ["text"]
  }
]);

export function createCodexModelCatalog(bundledCatalog) {
  if (
    !Array.isArray(bundledCatalog?.models) ||
    bundledCatalog.models.length === 0
  ) {
    throw new Error("Codex bundled model catalog is empty");
  }
  const bundledBySlug = new Map(
    bundledCatalog.models.map((model) => [model.slug, model])
  );
  const template = bundledBySlug.get("gpt-5.4") ?? bundledCatalog.models[0];
  if (
    typeof template?.base_instructions !== "string" ||
    template.base_instructions.length === 0
  ) {
    throw new Error("Codex bundled model template has no base instructions");
  }

  return {
    models: assignmentCodexModels.map((definition, index) => {
      const source = bundledBySlug.get(definition.slug) ?? template;
      const supportsImages = definition.inputModalities.includes("image");
      return {
        ...source,
        slug: definition.slug,
        display_name: definition.displayName,
        description:
          "Enterprise coding model routed through the assignment LLM proxy.",
        visibility: "list",
        supported_in_api: true,
        priority: 100 + index,
        context_window: definition.contextWindow,
        max_context_window: definition.contextWindow,
        auto_compact_token_limit: null,
        effective_context_window_percent: 95,
        input_modalities: definition.inputModalities,
        supports_image_detail_original: supportsImages,
        supports_search_tool: false,
        use_responses_lite: false,
        additional_speed_tiers: [],
        service_tiers: [],
        default_service_tier: null
      };
    })
  };
}

async function main() {
  const [inputPath, outputPath] = process.argv.slice(2);
  if (!inputPath || !outputPath) {
    throw new Error(
      "usage: generate-codex-model-catalog.mjs <bundled-catalog> <output>"
    );
  }
  const bundledCatalog = JSON.parse(await readFile(inputPath, "utf8"));
  const catalog = createCodexModelCatalog(bundledCatalog);
  await writeFile(outputPath, `${JSON.stringify(catalog, null, 2)}\n`, {
    mode: 0o444
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
