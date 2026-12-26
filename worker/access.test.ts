import { afterEach, describe, expect, it, vi } from "vitest";
import { streamText } from "ai";
import { authorize, type Env } from "./access.js";

vi.mock("ai", () => ({ streamText: vi.fn() }));

const alice = { token: "a".repeat(32), models: ["second", "first"], editors: [] };
const bob = { token: "b".repeat(48), models: [], editors: ["first"] };
const env: Env = {
  PROVIDER: "openai-compatible",
  API_KEY: "private-key",
  BASE_URL: "https://example.invalid/v1",
  MODELS: "first=private-1,second=private-2,third=private-3",
  EDITOR_MODELS: "first=private-editor",
  CLIENTS_JSON: JSON.stringify([alice, bob]),
};
const request = (value = `Bearer ${alice.token}`) =>
  new Request("https://worker.invalid/mcp", { headers: { authorization: value } });
const signal = new AbortController().signal;

function stream(...parts: object[]) {
  vi.mocked(streamText).mockReturnValue({
    fullStream: (async function* () { yield* parts; })(),
    response: Promise.resolve({ modelId: "private-served-id" }),
    finishReason: Promise.resolve("stop"),
  } as never);
}

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe("Shared bearer profiles", () => {
  const profiles = {
    codex: { models: ["third", "first"], editors: [] },
    edit: { models: [], editors: ["first"] },
  };
  const shared = { token: alice.token, profiles };
  const another = { token: bob.token, profiles: { other: profiles.edit } };
  const settings = { ...env, CLIENTS_JSON: JSON.stringify([shared, another]) };
  const select = (name: string, token = alice.token) => {
    const req = request(`Bearer ${token}`);
    req.headers.set("X-AskAI-Profile", name);
    return req;
  };

  it("selects isolated lists, defaults and calls with the same token", async () => {
    const [codex, edit] = await Promise.all([
      authorize(select("codex"), settings), authorize(select("edit"), settings),
    ]);
    expect(codex?.tools).toMatchObject([{ name: "ask_ai", inputSchema: { properties: {
      model: { enum: ["third", "first"], default: "third" },
    } } }]);
    expect(edit?.tools.map(tool => tool.name)).toEqual(["ask_ai_editor"]);
    await expect(codex!.call("ask_ai_editor", { question: "q" }, signal)).rejects.toThrow();
    await expect(edit!.call("ask_ai", { question: "q" }, signal)).rejects.toThrow();
    await expect(codex!.call("ask_ai", { question: "q", model: "second" }, signal)).rejects.toThrow();
    expect(streamText).not.toHaveBeenCalled();
    stream({ type: "text-delta", textDelta: "answer" });
    await codex!.call("ask_ai", { question: "q" }, signal);
    stream({ type: "text-delta", textDelta: "edit" });
    await edit!.call("ask_ai_editor", { question: "q" }, signal);
    expect(vi.mocked(streamText).mock.calls.map(([options]) => options.model.modelId))
      .toEqual(["private-3", "private-editor"]);
  });

  it("rejects missing, unknown, multiple, inherited or cross-token selections", async () => {
    for (const req of [
      request(), select(""), select("unknown"), select("codex, edit"), select("__proto__"),
      select("constructor"), select("other"), select("codex", bob.token), select("codex", "x".repeat(32)),
    ]) {
      await expect(authorize(req, settings)).resolves.toBeNull();
    }
  });

  it("keeps legacy tokens valid only without a profile, including in a mixed list", async () => {
    const mixed = { ...env, CLIENTS_JSON: JSON.stringify([shared, bob]) };
    expect((await authorize(request(`Bearer ${bob.token}`), mixed))?.tools.map(t => t.name))
      .toEqual(["ask_ai_editor"]);
    await expect(authorize(select("codex", bob.token), mixed)).resolves.toBeNull();
    await expect(authorize(request(), mixed)).resolves.toBeNull();
  });

  it.each([
    { ...shared, models: [] }, { ...shared, editors: [] }, { ...shared, profiles: {} },
    { ...shared, profiles: null }, { ...shared, profiles: [profiles.edit] },
    ...[null, {}, { models: [], editors: [] }, { models: ["private-1"], editors: [] },
      { models: ["first"], editors: ["unknown"] }, { models: ["third", "third"], editors: [] },
    ].map(bad => ({ ...shared, profiles: { ...profiles, bad } })),
    { ...shared, profiles: { ...profiles, "": profiles.edit } },
    { ...shared, profiles: { ...profiles, "codex, edit": profiles.edit } },
  ])("rejects malformed and unselected grants %#", async invalid => {
    const CLIENTS_JSON = JSON.stringify([invalid]);
    await expect(authorize(select("codex"), { ...env, CLIENTS_JSON })).rejects.toThrow();
  });
});

describe("Worker authorization", () => {
  it.each(["", "Bearer", `Basic ${alice.token}`, `Bearer ${alice.token}x`,
    `Bearer ${alice.token.slice(1)}x`, `Bearer ${alice.token}, Bearer ${bob.token}`])(
    "rejects absent or invalid credentials %#",
    async value => expect(await authorize(request(value), env)).toBeNull()
  );

  it.each([
    "invalid", "{}", "[]", "[null]",
    ...[
      alice, { ...bob, token: "short" }, { ...bob, token: " ".repeat(40) },
      { ...bob, editors: [] }, { ...bob, editors: ["missing"] },
      { ...bob, models: ["private-1"] }, { ...bob, models: null },
      { ...bob, editors: ["first", "first"] },
    ].map(item => JSON.stringify([alice, item])),
  ])("fails closed for invalid clients even after a matching token %#", async CLIENTS_JSON => {
    await expect(authorize(request(), { ...env, CLIENTS_JSON })).rejects.toThrow();
  });

  it.each([
    { API_KEY: "" }, { PROVIDER: "invalid" }, { BASE_URL: undefined },
    { BASE_URL: "http://example.invalid" }, { EDITOR_MODELS: "first" },
    { MAX_TOKENS: "1x" }, { TEMPERATURE: "oops" }, { TIMEOUT_MS: "0" },
    { TIMEOUT_MS: "2147483648" },
  ])("fails closed for invalid bindings %#", async bindings => {
    await expect(authorize(request(), { ...env, ...bindings })).rejects.toThrow();
  });

  it("isolates simultaneous clients, group-specific aliases and defaults", async () => {
    const [a, b] = await Promise.all([
      authorize(request(), env),
      authorize(request(`bearer ${bob.token}`), { ...env, TIMEOUT_MS: "1234" }),
    ]);
    expect(a?.timeoutMs).toBe(600000);
    expect(b?.timeoutMs).toBe(1234);
    expect(a?.tools).toMatchObject([{ name: "ask_ai", inputSchema: { properties: {
      model: { enum: ["second", "first"], default: "second" },
    } } }]);
    expect(b?.tools.map(tool => tool.name)).toEqual(["ask_ai_editor"]);
    expect(JSON.stringify([a?.tools, b?.tools])).not.toContain("private");
    stream({ type: "text-delta", textDelta: "answer" });
    await expect(a!.call("ask_ai", { question: "test" }, signal)).resolves.toBe("answer");
    stream({ type: "text-delta", textDelta: "edited" });
    await expect(b!.call("ask_ai_editor", { question: "test" }, signal)).resolves.toBe("edited");
    expect(vi.mocked(streamText).mock.calls.map(([options]) => options.model.modelId))
      .toEqual(["private-2", "private-editor"]);
  });

  it("checks grants and argument types before provider dispatch", async () => {
    const access = await authorize(request(), env);
    for (const args of [
      null, [], {}, { question: " " }, { question: 1 }, { question: "ok", context: 1 },
      { question: "ok", apiKey: "override" }, { question: "ok", model: "third" },
      { question: "ok", model: "private-1" }, { question: "ok", model: null },
      { question: "ok", model: "" },
    ]) {
      await expect(access!.call("ask_ai", args, signal)).rejects.toThrow("Invalid tool arguments");
    }
    await expect(access!.call("ask_ai_editor", { question: "q" }, signal)).rejects.toThrow();
    expect(streamText).not.toHaveBeenCalled();
  });

  it.each(["openai", "openai-compatible", "google", "anthropic", "perplexity"])(
    "prevents %s from forwarding credentials to a redirect destination",
    async PROVIDER => {
      const actual = await vi.importActual<typeof import("ai")>("ai");
      vi.mocked(streamText).mockImplementationOnce(actual.streamText);
      const fetch = vi.fn(async () => Response.redirect("https://elsewhere.invalid", 307));
      vi.stubGlobal("fetch", fetch);
      const access = await authorize(request(), { ...env, PROVIDER });
      await expect(access!.call("ask_ai", { question: "q" }, signal)).rejects.toThrow("Model request failed");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: "manual" }));
    }
  );

  it("does not include the provider error or response metadata", async () => {
    const access = await authorize(request(), env);
    stream({ type: "error", error: new Error("private-key") });
    await expect(access!.call("ask_ai", { question: "q" }, signal))
      .rejects.toThrow(/^Model request failed$/);
  });

  it("aborts the provider on cumulative reasoning and answer overflow", async () => {
    const access = await authorize(request(), env);
    stream({ type: "reasoning", textDelta: "r".repeat(256 * 1024) },
      { type: "text-delta", textDelta: "x" });
    await expect(access!.call("ask_ai", { question: "q" }, signal)).rejects.toThrow();
    expect(vi.mocked(streamText).mock.calls[0][0].abortSignal?.aborted).toBe(true);
  });

  it("cancels oversized upstream chunks before parsing their SSE fields", async () => {
    const access = await authorize(request(), env);
    const actual = await vi.importActual<typeof import("ai")>("ai");
    vi.mocked(streamText).mockImplementationOnce(actual.streamText);
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(8 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    vi.stubGlobal("fetch", async () => new Response(body));
    await expect(access!.call("ask_ai", { question: "q" }, signal)).rejects.toThrow("Model request failed");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["length", "content_filter", null, "stop"])("checks completion before returning text (%s)", async reason => {
    const access = await authorize(request(), env);
    const actual = await vi.importActual<typeof import("ai")>("ai");
    vi.mocked(streamText).mockImplementationOnce(actual.streamText);
    const choice = { index: 0, delta: { content: "answer" }, finish_reason: reason };
    const data = `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
    vi.stubGlobal("fetch", async () => new Response(data + (reason ? "data: [DONE]\n\n" : ""), {
      headers: { "Content-Type": "text/event-stream" },
    }));
    const call = access!.call("ask_ai", { question: "q" }, signal);
    if (reason === "stop") await expect(call).resolves.toBe("answer");
    else await expect(call).rejects.toThrow("Model request failed");
  });

  it("propagates cancellation to the active provider", async () => {
    const access = await authorize(request(), env);
    const controller = new AbortController();
    stream({ type: "text-delta", textDelta: "ignored" });
    const pending = access!.call("ask_ai", { question: "q" }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow("Model request failed");
    expect(vi.mocked(streamText).mock.calls[0][0].abortSignal?.aborted).toBe(true);
  });
});
