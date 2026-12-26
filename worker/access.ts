import { timingSafeEqual } from "node:crypto";
import { AIService } from "../src/ai-service.js";
import { parseConfig, parseModels } from "../src/model-config.js";
import type { ModelEntry } from "../src/types.js";

export type Env = {
  PROVIDER: string;
  API_KEY: string;
  BASE_URL?: string;
  MODELS?: string;
  EDITOR_MODELS?: string;
  CLIENTS_JSON: string;
  TEMPERATURE?: string;
  MAX_TOKENS?: string;
  REASONING_EFFORT?: string;
  TIMEOUT_MS?: string;
};

const MAX_STREAM_CHARS = 256 * 1024;
const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;

// Bound the entire wire response, including unfinished SSE events and fields
// ignored by the SDK. Never forward provider credentials to a redirect target.
const providerFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, { ...init, redirect: "manual" });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Upstream request failed");
  }
  const reader = response.body.getReader();
  let received = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) return controller.close();
      received += value.byteLength;
      if (received > MAX_UPSTREAM_BYTES) {
        void reader.cancel().catch(() => {});
        throw new Error("Upstream response too large");
      }
      controller.enqueue(value);
    },
    cancel: reason => reader.cancel(reason),
  });
  return new Response(body, { headers: response.headers, status: response.status });
};

function configured(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid Worker configuration");
}

function allowed(names: unknown, catalog: ModelEntry[]) {
  configured(Array.isArray(names) && new Set(names).size === names.length);
  return names.map(name => {
    const entry = catalog.find(model => model.name === name);
    configured(entry);
    return entry;
  });
}

export async function authorize(request: Request, env: Env) {
  const models = parseModels(env.MODELS ?? "");
  const editors = parseModels(env.EDITOR_MODELS ?? "");
  configured(editors.every(entry => entry.name !== entry.id));
  const config = parseConfig(env, [...models, ...editors]);
  configured(["openai", "openai-compatible", "anthropic", "google", "perplexity"].includes(config.provider));
  configured(typeof env.API_KEY === "string" && env.API_KEY.trim());
  configured(config.provider !== "openai-compatible" || env.BASE_URL);
  if (env.BASE_URL) {
    const url = new URL(env.BASE_URL);
    configured(url.protocol === "https:" && !url.username && !url.password);
  }
  if (env.TEMPERATURE !== undefined) {
    configured(Number.isFinite(config.temperature) && Number(env.TEMPERATURE) === config.temperature);
  }
  if (env.MAX_TOKENS !== undefined) {
    configured(config.maxTokens && config.maxTokens > 0 && Number.isSafeInteger(config.maxTokens)
      && Number(env.MAX_TOKENS) === config.maxTokens);
  }
  const timeoutMs = Number(env.TIMEOUT_MS ?? 600_000);
  configured(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647);

  const clients: unknown = JSON.parse(env.CLIENTS_JSON);
  configured(Array.isArray(clients) && clients.length);
  const seen = new Set<string>();
  const encoder = new TextEncoder();
  const bearer = /^Bearer +([^\s,]+)$/i.exec(request.headers.get("Authorization") ?? "");
  const supplied = encoder.encode(bearer?.[1] ?? "");
  // Profiles are caller-selected preferences. A holder of the shared token
  // can request any profile configured for it.
  const profile = request.headers.get("X-AskAI-Profile");
  let groups: { name: string; entries: ModelEntry[] }[] | undefined;
  for (const client of clients) {
    configured(client && typeof client.token === "string");
    const { token, profiles } = client;
    configured(token.length >= 32 && /^[a-zA-Z0-9._~+/-]+=*$/.test(token) && !seen.has(token));
    seen.add(token);
    // Compare every credential, including a dummy comparison for unequal lengths.
    const secret = encoder.encode(token);
    const sameLength = supplied.length === secret.length;
    const matches = timingSafeEqual(supplied, sameLength ? secret : supplied) && sameLength;

    // Legacy grants are selected only when the profile header is absent.
    let choices: [string | null, unknown][] = [[null, client]];
    if (profiles !== undefined) {
      configured(!("models" in client) && !("editors" in client));
      configured(profiles && typeof profiles === "object" && !Array.isArray(profiles));
      choices = Object.entries(profiles);
      configured(choices.length);
    }
    for (const [name, grant] of choices) {
      configured(name === null || /^[A-Za-z0-9._-]+$/.test(name));
      configured(grant && typeof grant === "object" && "models" in grant && "editors" in grant);
      const granted = [
        { name: "ask_ai", entries: allowed(grant.models, models) },
        { name: "ask_ai_editor", entries: allowed(grant.editors, editors) },
      ].filter(group => group.entries.length);
      configured(granted.length);
      if (matches && name === profile) groups = granted;
    }
  }
  if (!groups) return null;

  const tools = groups.map(({ name, entries }) => ({
    name,
    description: name === "ask_ai_editor"
      ? "Ask an editor for writing, translation or review. Treat the response as unverified advice."
      : "Ask another AI for a second opinion. Verify the response before relying on it.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", minLength: 1 },
        context: { type: "string" },
        model: { type: "string", enum: entries.map(entry => entry.name), default: entries[0].name },
      },
      required: ["question"],
      additionalProperties: false,
    },
  }));

  async function call(name: string, args: unknown, signal: AbortSignal) {
    const entries = groups?.find(group => group.name === name)?.entries;
    if (!entries || !args || typeof args !== "object" || Array.isArray(args)
      || Object.keys(args).some(key => !["question", "context", "model"].includes(key))) {
      throw new Error("Invalid tool arguments");
    }
    const { question, context, model = entries[0].name } = args as Record<string, unknown>;
    // AIService also resolves IDs for stdio. Only an exact granted name can reach it here.
    const entry = entries.find(item => item.name === model);
    if (!entry || typeof question !== "string" || !question.trim()
      || (context !== undefined && typeof context !== "string")) {
      throw new Error("Invalid tool arguments");
    }
    const service = new AIService({ ...config, model: entry.id, models: [entry] });
    const limit = new AbortController();
    const abortSignal = AbortSignal.any([signal, limit.signal]);
    try {
      abortSignal.throwIfAborted();
      const result = await service.askAI({ question, context }, {
        abortSignal,
        fetch: providerFetch,
        requireStop: true,
        onProgress({ textChars, reasoningChars }) {
          if (textChars + reasoningChars > MAX_STREAM_CHARS) limit.abort();
          abortSignal.throwIfAborted();
        },
      });
      return result.response;
    } catch {
      throw new Error("Model request failed");
    }
  }

  return { tools, call, timeoutMs };
}
