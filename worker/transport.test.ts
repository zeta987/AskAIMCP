import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authorize, type Env } from "./access.js";
import worker from "./index.js";

vi.mock("./access.js", () => ({ authorize: vi.fn() }));

const url = "https://worker.invalid/mcp";
const env = {} as Env;
const headers = { "Content-Type": "application/json; charset=utf-8", Accept: "application/json, text/event-stream" };
const ping = { jsonrpc: "2.0", id: 0, method: "ping" };
const tools = [{
  name: "ask_ai",
  description: "Test model",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", minLength: 1 },
      context: { type: "string" },
      model: { type: "string", enum: ["test"], default: "test" },
    },
    required: ["question"],
    additionalProperties: false,
  },
}];
const call = vi.fn<(name: string, args: unknown, signal: AbortSignal) => Promise<string>>();
const tool = { ...ping, method: "tools/call", params: { name: "ask_ai", arguments: { question: "hello" } } };

function post(message: unknown, extraHeaders = {}, signal?: AbortSignal) {
  return worker.fetch(new Request(url, {
    method: "POST", headers: { ...headers, ...extraHeaders }, signal,
    body: typeof message === "string" ? message : JSON.stringify(message),
  }), env);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(authorize).mockResolvedValue({ tools, call, timeoutMs: 30_000 });
  call.mockResolvedValue("ok");
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("stateless Streamable HTTP", () => {
  it.each(["GET", "DELETE", "OPTIONS"])("declines %s and unrelated paths", async method => {
    const response = await worker.fetch(new Request(url, { method }), env);
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
    expect((await worker.fetch(new Request(url + "/other"), env)).status).toBe(404);
    expect(authorize).not.toHaveBeenCalled();
  });

  it("rejects browser origins, missing authorization and broken configuration without caching or details", async () => {
    for (const origin of ["null", "", "https://worker.invalid", "https://other.invalid"]) {
      expect((await post(ping, { Origin: origin })).status).toBe(403);
    }
    expect(authorize).not.toHaveBeenCalled();
    vi.mocked(authorize).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("private configuration"));
    const unauthorized = await post("{");
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("WWW-Authenticate")).toBe("Bearer");
    const unavailable = await post(tool);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).not.toContain("private");
    expect(unavailable.headers.get("Cache-Control")).toContain("no-store");
    expect(call).not.toHaveBeenCalled();
  });

  it("requires both media types, JSON, and a supported protocol header", async () => {
    expect((await post(ping, { Accept: "application/json" })).status).toBe(406);
    expect((await post(ping, { Accept: "text/event-stream" })).status).toBe(406);
    expect((await post(ping, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await post(ping, { "MCP-Protocol-Version": "unknown" })).status).toBe(400);
  });

  it("limits bytes even with untrusted or absent lengths and rejects malformed UTF-8", async () => {
    const body = JSON.stringify(ping).padEnd(256 * 1024);
    expect((await post(body)).status).toBe(200);
    expect((await post(body + " ")).status).toBe(413);
    expect((await post(ping, { "Content-Length": "262145" })).status).toBe(413);
    expect((await post({ ...tool, extra: "字".repeat(90000) }, { "Content-Length": "1" })).status).toBe(413);
    const badUtf8 = new Request(url, { method: "POST", headers, body: new Uint8Array([34, 255, 34]) });
    expect(await (await worker.fetch(badUtf8, env)).json()).toMatchObject({ error: { code: -32700 } });
    expect(call).not.toHaveBeenCalled();
  });

  it.each(["2025-03-26", "2025-06-18", "2025-11-25", "future"])("negotiates %s without a session", async protocolVersion => {
    const response = await post({
      ...ping, id: "init", method: "initialize",
      params: { protocolVersion, clientInfo: { name: "test", version: "1" }, capabilities: {} },
    });
    expect(response.headers.has("Mcp-Session-Id")).toBe(false);
    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0", id: "init", result: {
        protocolVersion: protocolVersion === "future" ? "2025-11-25" : protocolVersion,
        capabilities: { tools: {} }, serverInfo: { name: "ask-ai" },
      },
    });
    const notification = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");
    expect(await (await post(ping)).json()).toEqual({ jsonrpc: "2.0", id: 0, result: {} });
    const list = await post({ ...ping, method: "tools/list" }, { "MCP-Protocol-Version": "2025-11-25" });
    expect(await list.json()).toMatchObject({ result: { tools } });
  });

  it.each([
    ["{", -32700], [null, -32600], [[ping], -32600], [{ ...ping, id: null }, -32600],
    [{ ...ping, id: 1.2 }, -32600], [{ ...ping, method: "other" }, -32601],
    [{ ...ping, method: "initialize" }, -32602], [{ ...tool, params: [] }, -32602],
    [{ ...tool, params: { name: "private" } }, -32602],
    [{ ...tool, params: { ...tool.params, arguments: [] } }, -32602],
    [{ ...tool, params: { ...tool.params, _meta: null } }, -32602],
    [{ ...tool, params: { ...tool.params, _meta: { progressToken: false } } }, -32602],
  ] as const)("rejects malformed or unsupported RPC %#", async (message, code) => {
    const response = await post(message);
    expect(await response.json()).toMatchObject({ jsonrpc: "2.0", error: { code } });
    expect(call).not.toHaveBeenCalled();
  });
});

describe("tool streams", () => {
  it.each([undefined, 0, "token"])("sends comments immediately and progress only with token %s", async progressToken => {
    const pending = Promise.withResolvers<string>();
    call.mockReturnValueOnce(pending.promise);
    const response = await post({ ...tool, params: { ...tool.params, _meta: { progressToken } } });
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(call).toHaveBeenCalledWith("ask_ai", tool.params.arguments, expect.any(AbortSignal));
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toMatch(/^:.*\n\n$/);
    for (const progress of [1, 2]) {
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await reader.read()).value).toMatch(/^:.*\n\n$/);
      if (progressToken !== undefined) {
        expect((await reader.read()).value).toContain(JSON.stringify({
          jsonrpc: "2.0", method: "notifications/progress",
          params: { progressToken, progress, message: "Waiting for model response" },
        }));
      }
    }
    pending.resolve("hello\n\ndata: fake event");
    expect((await reader.read()).value).toContain('"text":"hello\\n\\ndata: fake event"');
    expect((await reader.read()).done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("redacts thrown errors", async () => {
    call.mockRejectedValueOnce(new Error("private provider URL and key"));
    const body = await (await post(tool)).text();
    expect(body).toContain('"isError":true');
    expect(body).not.toContain("private");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["timeout", "cancel", "disconnect"])("aborts on %s even if a provider ignores the signal", async reason => {
    const pending = Promise.withResolvers<string>();
    call.mockReturnValueOnce(pending.promise);
    const client = new AbortController();
    const response = await post(tool, {}, client.signal);
    const signal = call.mock.calls[0][2];
    expect(signal.aborted).toBe(false);
    if (reason === "cancel") await response.body!.cancel();
    if (reason === "disconnect") client.abort();
    if (reason === "timeout") await vi.advanceTimersByTimeAsync(30_000);
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    pending.resolve("too late");
    if (reason !== "cancel") {
      const body = await response.text();
      expect(body).not.toContain("too late");
      expect(body.includes('"isError":true')).toBe(reason === "timeout");
    }
  });

  it("isolates same-id calls from cancellation notifications and other clients disconnecting", async () => {
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    call.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const client = new AbortController();
    const a = await post(tool, { Authorization: "Bearer client-a" }, client.signal);
    const b = await post(tool, { Authorization: "Bearer client-b" });
    const [signalA, signalB] = call.mock.calls.map(([, , signal]) => signal);
    const notification = await post({
      jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: tool.id },
    }, { Authorization: "Bearer client-a" });
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe("");
    expect(signalA.aborted).toBe(false);
    expect(signalB.aborted).toBe(false);

    client.abort();
    expect(signalA.aborted).toBe(true);
    expect(signalB.aborted).toBe(false);
    first.resolve("discarded");
    second.resolve("delivered");
    expect(await a.text()).not.toContain("discarded");
    expect(await b.text()).toContain("delivered");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never dispatches an already disconnected request", async () => {
    const response = await post(tool, {}, AbortSignal.abort());
    expect(await response.text()).toBe("");
    expect(call).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
