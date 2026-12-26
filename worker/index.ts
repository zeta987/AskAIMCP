import { version as serverVersion } from "../package.json";
import { authorize, type Env } from "./access.js";

const MAX_BYTES = 256 * 1024;
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const HEADERS = { "Cache-Control": "no-store, no-transform", "X-Content-Type-Options": "nosniff" };
type Id = string | number;
type Access = NonNullable<Awaited<ReturnType<typeof authorize>>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is Id {
  return typeof value === "string" || Number.isSafeInteger(value);
}

function error(status: number, code: number, message: string, id: Id | null = null) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status, headers: HEADERS });
}

// Enforce the byte limit even when Content-Length is missing or incorrect.
async function readMessage(request: Request): Promise<unknown> {
  if (Number(request.headers.get("Content-Length")) > MAX_BYTES) {
    return error(413, -32600, "Request too large");
  }
  const reader = request.body?.getReader();
  if (!reader) return error(400, -32700, "Parse error");
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let length = 0;
    let text = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BYTES) {
        void reader.cancel().catch(() => {});
        return error(413, -32600, "Request too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return error(400, -32700, "Parse error");
  } finally {
    reader.releaseLock();
  }
}

function streamCall(
  request: Request, access: Access, id: Id, name: string, args: unknown, progressToken?: Id
) {
  const abort = new AbortController();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (data: object) => controller.enqueue(
        encoder.encode("event: message\ndata: " + JSON.stringify(data) + "\n\n")
      );
      const comment = () => controller.enqueue(encoder.encode(": keep-alive\n\n"));
      let progress = 0;
      let finished = false;
      const heartbeat = setInterval(() => {
        comment();
        if (progressToken !== undefined) {
          send({
            jsonrpc: "2.0", method: "notifications/progress",
            params: { progressToken, progress: ++progress, message: "Waiting for model response" },
          });
        }
      }, 10_000);
      const timeout = setTimeout(() => {
        finish("Tool call timed out", true);
        abort.abort();
      }, access.timeoutMs);

      function disconnect() {
        abort.abort();
        controller.close();
      }

      function cleanup() {
        finished = true;
        clearInterval(heartbeat);
        clearTimeout(timeout);
        request.signal.removeEventListener("abort", disconnect);
      }

      function finish(text: string, isError: boolean) {
        if (finished) return;
        cleanup();
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError } });
        controller.close();
      }

      abort.signal.addEventListener("abort", cleanup, { once: true });
      if (request.signal.aborted) return disconnect();
      request.signal.addEventListener("abort", disconnect, { once: true });
      comment();
      // Keep start synchronous so cancellation can interrupt a pending provider.
      void (async () => {
        try {
          finish(await access.call(name, args, abort.signal), false);
        } catch {
          finish("Tool call failed", true);
        }
      })();
    },
    cancel() {
      abort.abort();
    },
  });
  return new Response(stream, {
    headers: { ...HEADERS, "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { headers } = request;
    if (new URL(request.url).pathname !== "/mcp") return new Response(null, { status: 404, headers: HEADERS });
    // Only non-browser agents are supported. No Origin is trusted.
    if (headers.has("Origin")) return new Response(null, { status: 403, headers: HEADERS });
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { ...HEADERS, Allow: "POST" } });
    }

    let access;
    try {
      access = await authorize(request, env);
    } catch {
      return error(503, -32603, "Service unavailable");
    }
    if (!access) {
      return new Response(null, { status: 401, headers: { ...HEADERS, "WWW-Authenticate": "Bearer" } });
    }
    if (headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return error(415, -32600, "Expected application/json");
    }
    const accept = headers.get("Accept")?.toLowerCase().split(",").map(item => item.split(";")[0].trim());
    if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) {
      return error(406, -32600, "Expected application/json and text/event-stream");
    }
    const version = headers.get("MCP-Protocol-Version");
    if (version !== null && !VERSIONS.includes(version)) {
      return error(400, -32600, "Unsupported protocol version");
    }
    const message = await readMessage(request);
    if (message instanceof Response) return message;
    if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string"
        || "result" in message || "error" in message) {
      return error(400, -32600, "Invalid Request");
    }
    const { id, method, params = {} } = message;
    if (id === undefined && method.startsWith("notifications/") && isObject(params)) {
      return new Response(null, { status: 202, headers: HEADERS });
    }
    if (!isId(id)) return error(400, -32600, "Invalid Request");
    const result = (value: object) => Response.json(
      { jsonrpc: "2.0", id, result: value }, { headers: HEADERS }
    );
    const invalidParams = () => error(200, -32602, "Invalid params", id);
    if (!isObject(params)) return invalidParams();
    const { _meta = {} } = params;
    if (!isObject(_meta)) return invalidParams();
    const { progressToken } = _meta;
    if (progressToken !== undefined && !isId(progressToken)) return invalidParams();

    switch (method) {
      case "initialize": {
        const { protocolVersion, clientInfo, capabilities } = params;
        if (typeof protocolVersion !== "string" || !isObject(capabilities)
            || !isObject(clientInfo) || typeof clientInfo.name !== "string"
            || typeof clientInfo.version !== "string") return invalidParams();
        return result({
          protocolVersion: VERSIONS.includes(protocolVersion) ? protocolVersion : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "ask-ai", version: serverVersion },
        });
      }
      case "ping":
        return result({});
      case "tools/list":
        return result({ tools: access.tools });
      case "tools/call": {
        const { name, arguments: args = {} } = params;
        if (typeof name !== "string" || !isObject(args)
            || !access.tools.some(tool => tool.name === name)) return invalidParams();
        return streamCall(request, access, id, name, args, progressToken);
      }
      default:
        return error(200, -32601, "Method not found", id);
    }
  },
};
