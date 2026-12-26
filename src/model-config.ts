import type { AIProvider, AskAIConfig, ModelEntry } from "./types.js";

/**
 * Parse a model list such as "gpt-5,gemini=gemini-3-pro" (comma or newline
 * separated). An entry "name=id" exposes `name` to the agent and sends `id`
 * to the provider; a bare entry uses the ID as its name.
 */
export function parseModels(raw: string): ModelEntry[] {
  const entries: ModelEntry[] = [];
  const seen = new Set<string>();

  for (const part of raw.split(/[,\n]/)) {
    const item = part.trim();
    if (!item) continue;

    const eq = item.indexOf("=");
    const name = (eq >= 0 ? item.slice(0, eq) : item).trim();
    const id = (eq >= 0 ? item.slice(eq + 1) : item).trim();

    if (!name || !id) {
      throw new Error(`Invalid model entry: "${item}"`);
    }
    if (seen.has(name)) {
      throw new Error(`Duplicate model name: "${name}"`);
    }
    seen.add(name);
    entries.push({ name, id });
  }

  return entries;
}

export function parseConfig(
  env: Record<string, string | undefined>,
  configuredModels?: ModelEntry[]
): AskAIConfig {
  const provider = env.PROVIDER as AIProvider;

  if (!provider) {
    throw new Error("PROVIDER environment variable is required");
  }

  const models = configuredModels ?? parseModels(env.MODELS ?? env.MODEL ?? "");
  const defaultModel = models[0];
  if (!defaultModel) {
    throw new Error("MODELS (or MODEL) environment variable is required");
  }

  const config: AskAIConfig = {
    provider,
    model: defaultModel.id,
    models,
  };

  const apiKey = env.API_KEY;
  if (apiKey) {
    config.apiKey = apiKey;
  }

  const temperature = env.TEMPERATURE;
  if (temperature) {
    config.temperature = parseFloat(temperature);
  }

  const maxTokens = env.MAX_TOKENS;
  if (maxTokens) {
    config.maxTokens = parseInt(maxTokens, 10);
  }

  const baseUrl = env.BASE_URL;
  if (baseUrl) {
    config.baseUrl = baseUrl;
  }

  const reasoningEffort = env.REASONING_EFFORT;
  if (reasoningEffort) {
    config.reasoningEffort = reasoningEffort;
  }

  return config;
}
