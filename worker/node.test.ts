import { once } from "node:events";
import type { Server } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import worker from "./index.js";
import { createMcpServer } from "./node.mjs";

const token = "n".repeat(32);
const env = {
  PROVIDER: "openai-compatible", BASE_URL: "https://model.invalid/v1", API_KEY: "dummy",
  MODELS: "demo=model-1", CLIENTS_JSON: JSON.stringify([{ token, models: ["demo"], editors: [] }]),
  UNRELATED_SECRET: "not a binding",
};
const headers = {
  Authorization: "Bearer " + token,
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
};
const call = { name: "ask_ai", arguments: { question: "hello" } };
const loopbackFetch = globalThis.fetch;
let server: Server;

async function listen(handler = worker) {
  server = createMcpServer(handler, env);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP port");
  return `http://127.0.0.1:${address.port}/mcp`;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
});

function post(url: string, method: string, params: object, signal?: AbortSignal) {
  return loopbackFetch(url, {
    method: "POST", headers, signal, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

it("serves initialize, tools/list and a streamed tool result over loopback", async () => {
  const url = await listen();
  vi.stubGlobal("fetch", async () => new Response(
    'data: {"choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { "Content-Type": "text/event-stream" } },
  ));
  const init = await post(url, "initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "local", version: "1" },
  });
  expect(await init.json()).toMatchObject({ result: { serverInfo: { name: "ask-ai" } } });
  const list = await post(url, "tools/list", {});
  expect(await list.json()).toMatchObject({ result: { tools: [{ name: "ask_ai" }] } });
  const result = await post(url, "tools/call", call);
  expect(result.headers.get("content-type")).toBe("text/event-stream");
  expect(await result.text()).toContain('"text":"hello"');
});

it("sends an immediate heartbeat and cancels a pending provider on disconnect", async () => {
  const url = await listen();
  const client = new AbortController();
  const upstream = Promise.withResolvers<AbortSignal>();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { signal } = new Request(input, init);
    upstream.resolve(signal);
    return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const response = await post(url, "tools/call", call, client.signal);
  const first = await response.body!.getReader().read();
  expect(new TextDecoder().decode(first.value)).toContain(": keep-alive");
  const signal = await upstream.promise;
  expect(signal.aborted).toBe(false);
  client.abort();
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
});

it("rejects unauthorized and oversized chunked requests over HTTP", async () => {
  const url = await listen();
  const denied = await loopbackFetch(url, { method: "POST", body: "{}" });
  expect(denied.status).toBe(401);
  expect(denied.headers.get("www-authenticate")).toBe("Bearer");
  const upload = {
    method: "POST", headers, body: new Blob([" ".repeat(300_000)]).stream(), duplex: "half",
  };
  expect((await loopbackFetch(url, upload)).status).toBe(413);
});

it("passes only worker bindings and a fixed origin, and hides exceptions", async () => {
  const handler = vi.fn<typeof worker.fetch>().mockRejectedValue(new Error("sensitive"));
  const url = await listen({ fetch: handler });
  const response = await loopbackFetch(url);
  expect(response.status).toBe(500);
  expect(await response.text()).toBe("");
  const [request, bindings] = handler.mock.calls[0];
  expect(request.url).toBe("http://localhost/mcp");
  expect(request.headers.has("host")).toBe(false);
  expect(bindings).not.toHaveProperty("UNRELATED_SECRET");
});
