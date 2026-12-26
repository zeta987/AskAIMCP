/* global AbortController, Headers, Request, process */
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const bindings = [
  "PROVIDER", "API_KEY", "BASE_URL", "MODELS", "EDITOR_MODELS", "CLIENTS_JSON",
  "TEMPERATURE", "MAX_TOKENS", "REASONING_EFFORT", "TIMEOUT_MS",
];

export function createMcpServer(worker, environment) {
  const env = Object.fromEntries(bindings.map(key => [key, environment[key]]));
  return createServer({ joinDuplicateHeaders: true }, async (req, res) => {
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    try {
      if (!req.url.startsWith("/")) {
        res.writeHead(400).end();
        return;
      }
      const headers = new Headers(req.headers);
      headers.delete("host");
      const request = new Request("http://localhost" + req.url, {
        method: req.method, headers, signal: abort.signal,
        // A cancelled oversized upload must leave the socket open for the 413.
        body: req.method === "POST" ? req.iterator({ destroyOnReturn: false }) : undefined,
        duplex: "half",
      });
      const response = await worker.fetch(request, env);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(response.body, res);
      else res.end();
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(500).end();
      else res.destroy();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { default: worker } = await import("../build/worker/index.mjs");
  createMcpServer(worker, process.env).listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
}
