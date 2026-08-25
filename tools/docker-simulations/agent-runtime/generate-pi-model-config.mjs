#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import { assignmentModels } from "./assignment-models.mjs";

// New API pre-authorizes the full requested output budget. Keep Pi below the
// reference assignment token's finite per-request quota instead of exposing
// each model's much larger theoretical maximum.
const maximumBrokerOutputTokens = 4_096;

export function createPiModelConfig(providerBaseUrl) {
  const baseUrl = readProviderBaseUrl(providerBaseUrl);
  return {
    providers: {
      "tutti-sandbox": {
        api: "openai-responses",
        apiKey: "$OPENAI_API_KEY",
        authHeader: true,
        baseUrl,
        models: assignmentModels.map((model) => ({
          api: "openai-responses",
          contextWindow: model.contextWindow,
          id: model.slug,
          input: model.inputModalities,
          // The assignment broker enforces a bounded per-turn output even
          // when the upstream model advertises a larger theoretical maximum.
          maxTokens: Math.min(model.maxTokens, maximumBrokerOutputTokens),
          name: model.displayName,
          reasoning: true
        }))
      }
    }
  };
}

function readProviderBaseUrl(value) {
  const parsed = new URL(value);
  if (
    parsed.protocol !== "http:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    !/^\/internal\/v1\/agent-processes\/proc-[a-f0-9]{32}\/v1$/u.test(
      parsed.pathname
    )
  ) {
    throw new Error("invalid Pi assignment LLM broker URL");
  }
  return parsed.toString().replace(/\/$/u, "");
}

async function main() {
  const [outputPath] = process.argv.slice(2);
  if (!outputPath) {
    throw new Error("usage: generate-pi-model-config.mjs <output>");
  }
  const config = createPiModelConfig(process.env.TUTTI_PI_BASE_URL ?? "");
  await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o400
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
