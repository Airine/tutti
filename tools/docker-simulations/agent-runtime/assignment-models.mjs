export const assignmentModels = Object.freeze([
  model("gpt-5.6-terra", "GPT-5.6 Terra", 1_050_000, 128_000),
  model("gpt-5.6-luna", "GPT-5.6 Luna", 1_050_000, 128_000),
  model("gpt-5.6-sol", "GPT-5.6 Sol", 1_050_000, 128_000),
  model("gpt-5.5", "GPT-5.5", 1_050_000, 128_000),
  model("gpt-5.4", "GPT-5.4", 1_050_000, 128_000),
  model("deepseek-v4-pro", "DeepSeek V4 Pro", 1_000_000, 384_000),
  model("deepseek-v4-flash", "DeepSeek V4 Flash", 1_000_000, 384_000),
  model("kimi-for-coding", "Kimi for Coding", 262_144, 131_072, true),
  model(
    "kimi-for-coding-highspeed",
    "Kimi for Coding Highspeed",
    262_144,
    131_072,
    true
  ),
  model("k3", "K3", 1_048_576, 131_072, true),
  model("minimax-m3", "MiniMax M3", 1_048_576, 131_072, true),
  model("glm-5.2", "GLM-5.2", 200_000, 131_072),
  model("glm-5.1", "GLM-5.1", 200_000, 131_072),
  model("glm-5", "GLM-5", 200_000, 131_072),
  model("glm-5-turbo", "GLM-5 Turbo", 200_000, 131_072),
  model("glm-4.7", "GLM-4.7", 200_000, 131_072),
  model("glm-4.6", "GLM-4.6", 200_000, 131_072),
  model("glm-4.5", "GLM-4.5", 128_000, 98_304),
  model("glm-4.5-air", "GLM-4.5 Air", 128_000, 98_304),
  model("doubao-seed-evolving", "Doubao Seed Evolving", 262_144, 131_072)
]);

function model(
  slug,
  displayName,
  contextWindow,
  maxTokens,
  supportsImages = false
) {
  return Object.freeze({
    contextWindow,
    displayName,
    inputModalities: Object.freeze(
      supportsImages ? ["text", "image"] : ["text"]
    ),
    maxTokens,
    slug
  });
}
