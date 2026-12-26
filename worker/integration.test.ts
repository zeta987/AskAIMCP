import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, it, vi } from "vitest";
import worker from "./index.js";

const endpoint = new URL("https://worker.invalid/mcp");
const tokenA = "a".repeat(32);
const tokenB = "b".repeat(32);
const env = {
  PROVIDER: "openai-compatible",
  BASE_URL: "https://example.invalid/v1",
  API_KEY: "dummy",
  MODELS: "a=model-1,b=model-2",
  EDITOR_MODELS: "edit=model-3",
  CLIENTS_JSON: JSON.stringify([
    { token: tokenA, models: ["a"], editors: ["edit"] },
    { token: tokenB, models: ["b"], editors: [] },
  ]),
  TIMEOUT_MS: "600000",
};

const clients: Client[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function connect(token: string) {
  const client = new Client({ name: "integration-test", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return client;
}

// Route the SDK's real HTTP requests in process. No request reaches the network.
function mockNetwork(beforeReply?: (model: string) => Promise<void>) {
  const upstream: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === endpoint.href) return worker.fetch(request, env);

    expect(request.url).toBe(`${env.BASE_URL}/chat/completions`);
    expect(request.headers.get("authorization")).toBe("Bearer dummy");
    const { model, stream } = await request.json() as { model: string; stream: boolean };
    upstream.push(model);
    expect(stream).toBe(true);
    await beforeReply?.(model);

    const chunks = [
      { index: 0, delta: { content: `answer-${model}` }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "stop" },
    ].map((choice) => `data: ${JSON.stringify({ model, choices: [choice] })}\n\n`);
    return new Response(chunks.join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  return upstream;
}

it("isolates simultaneous clients and dispatches only their allowed models", async () => {
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const upstream = mockNetwork(async (model) => {
    if (model === "model-1") await gate;
  });
  const [a, b] = await Promise.all([connect(tokenA), connect(tokenB)]);
  const [listA, listB] = await Promise.all([a.listTools(), b.listTools()]);
  expect(listA.tools.map((t) => t.name).sort()).toEqual(["ask_ai", "ask_ai_editor"]);
  expect(listB.tools.map((t) => t.name)).toEqual(["ask_ai"]);
  for (const [list, name, alias] of [
    [listA, "ask_ai", "a"],
    [listA, "ask_ai_editor", "edit"],
    [listB, "ask_ai", "b"],
  ] as const) {
    expect(list.tools.find((t) => t.name === name)?.inputSchema.properties?.model)
      .toMatchObject({ enum: [alias] });
  }

  // Both SDK clients use the same RPC id. B must finish while A still waits.
  const pending = a.callTool({ name: "ask_ai", arguments: { question: "first" } });
  try {
    await vi.waitFor(() => expect(upstream).toEqual(["model-1"]));
    const second = await b.callTool({
      name: "ask_ai", arguments: { model: "b", question: "second", context: "background" },
    });
    expect(second.content).toMatchObject([{ text: expect.stringContaining("answer-model-2") }]);
  } finally {
    releaseFirst();
  }
  expect((await pending).content).toMatchObject([{ text: expect.stringContaining("answer-model-1") }]);
  const edit = await a.callTool({ name: "ask_ai_editor", arguments: { question: "edit" } });
  expect(edit.content).toMatchObject([{ text: expect.stringContaining("answer-model-3") }]);
  expect(upstream).toEqual(["model-1", "model-2", "model-3"]);
});

it("rejects unauthorized tools, aliases and upstream IDs before dispatch", async () => {
  const upstream = mockNetwork();
  const b = await connect(tokenB);
  await expect(b.callTool({ name: "ask_ai_editor", arguments: { question: "denied" } }))
    .rejects.toMatchObject({ code: -32602 });
  for (const model of ["a", "model-1"]) {
    const result = await b.callTool({ name: "ask_ai", arguments: { model, question: "denied" } });
    expect(result).toMatchObject({ isError: true, content: [{ text: "Tool call failed" }] });
  }
  expect(upstream).toEqual([]);
});

it.runIf(process.env.MCP_LONG_TEST === "1")(
  "keeps the SDK alive while the upstream sends no headers or bytes for 130 seconds",
  { timeout: 160_000 },
  async () => {
    const progress: number[] = [];
    let waiting = false;
    const upstream = mockNetwork(async () => {
      waiting = true;
      await delay(130_000);
      waiting = false;
    });
    const client = await connect(tokenA);
    const start = performance.now();
    const result = await client.callTool(
      { name: "ask_ai", arguments: { question: "wait" } },
      undefined,
      {
        resetTimeoutOnProgress: true,
        onprogress: () => {
          if (waiting) progress.push(performance.now() - start);
        },
      },
    );
    expect(performance.now() - start).toBeGreaterThanOrEqual(129_999);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress[0]).toBeLessThan(60_000);
    expect(progress.at(-1)).toBeGreaterThan(70_000);
    expect(result.content).toMatchObject([{ text: expect.stringContaining("answer-model-1") }]);
    expect(upstream).toEqual(["model-1"]);
  },
);
