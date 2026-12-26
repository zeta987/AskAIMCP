# Shared HTTP MCP on Workers or Node

Use one stateless HTTP endpoint across agents. The npm CLI still uses stdio and
reads its original environment variables. The Worker has a separate entry point
and reads its own bindings. No change to an agent or cloud account is necessary
to run the tests. Both HTTP targets run the same bundled handler.

## Build and test locally

Use Node 24+ and pnpm 9.15.0 from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm run worker:typecheck
pnpm run worker:build
pnpm test
```

The bundle is `build/worker/index.mjs`. Use the repository's esbuild script
instead of `cf build`, which expects a separate framework integration here.
The Cloudflare CLI configuration
references this artifact with Node compatibility enabled. Rebuild it after each
source change. The ordinary `pnpm run build` still builds only the stdio package.
No command above publishes a Worker or an npm package.

Run the slow integration test separately in PowerShell with
`$env:MCP_LONG_TEST='1'` set for the test process, then
`pnpm exec vitest run worker/integration.test.ts`. It uses the pinned MCP SDK
and a mock upstream that waits 130 seconds before returning headers.

## Access and model selection

Send a bearer token in the Authorization header on every POST to `/mcp`.
Use separate randomly generated tokens for independent trust boundaries.
Agents under a single owner's control can share a token. Keep the provider key,
client list and private alias mapping in Worker secrets. Never place them in
source control, URLs, browser code or client-visible tool descriptions.
The caller needs only its own token. This endpoint is for server-side clients
with custom header support. It does not provide interactive OAuth.
Requests with a browser Origin are rejected. The transport implements the
initialize-based revisions 2025-03-26, 2025-06-18 and 2025-11-25. Clients must
accept both `application/json` and `text/event-stream`. No session ID or GET
stream is needed. Each request is limited to 256 KiB.

Example bindings with fictional models and placeholders (replace every token
with an independently generated secret of at least 32 random bytes encoded as hex).

```dotenv
PROVIDER=openai-compatible
BASE_URL=https://gateway.example.org/v1
API_KEY=<provider-key>
MODELS=fast=model-one,deep=model-two
EDITOR_MODELS=editor-a=model-three
CLIENTS_JSON=[{"token":"<client-one>","models":["fast","deep"],"editors":["editor-a"]},{"token":"<client-two>","models":["fast"],"editors":[]}]
TIMEOUT_MS=600000
```

For a shared token, replace the example client list with this shape:

```json
[{"token":"<shared-secret>","profiles":{"codex":{"models":["fast"],"editors":["editor-a"]},"claude":{"models":["deep"],"editors":[]}}}]
```

Send `X-AskAI-Profile: codex` or `X-AskAI-Profile: claude` on every request
in addition to the bearer token. Missing or unknown profiles are rejected.
Profiles choose the displayed models and defaults. Anyone with the shared token
can select any of its profiles, so they cannot isolate mutually untrusted clients.
Rotating this token requires updating every client that uses it.

The two tools are `ask_ai` and `ask_ai_editor`. Each call takes a required
`question`, optional `context`, and optional `model` alias. One call selects
one model. Clients see only their allowed tools and aliases. Reusing aliases
does not redact model-generated text. A model can identify itself in its answer.
Use a separate access policy or gateway if the text itself must be anonymized.
Treat a client token as permission to spend provider credits. Set upstream cost
and rate limits before exposing the service.

The first alias in each client's list is the default for that tool. Give an
empty list to hide one tool. Use unique tokens, omit clients with no access,
and use explicit aliases for every editor. The combined answer and reasoning
limit is 262,144 UTF-16 code units for deltas reported by the provider SDK.
HTTP mode also limits the raw upstream body to 8 MiB and rejects redirects.
The provider must signal a normal finish (SDK finish reason `stop`). An
incomplete stream or a token cutoff is reported as a tool error.
Set `MAX_TOKENS` to limit generation at
the provider. Optional `TEMPERATURE` and `REASONING_EFFORT` follow the stdio
provider semantics. Use HTTPS for custom provider URLs.

## Node / Dokploy alternative

Use the same bindings as environment variables. After building, start Node
with `node --env-file=.env.local worker/node.mjs` on a trusted host.
It listens on all interfaces on port 8080 by default (`PORT` overrides it).
For a loopback-only Docker port, run from the repository root:

```sh
docker build -t ask-ai-mcp:local .
docker run --rm --env-file .env.local -p 127.0.0.1:8080:8080 ask-ai-mcp:local
```

Keep the JSON on a single line without shell quotes in Docker env files.
For Dokploy, use the root Dockerfile, inject secrets at runtime only, and
route HTTPS to port 8080 at `/mcp`. Disable response buffering and configure
the ingress to allow long SSE responses. Keep the container port private.
Node's built-in fetch can still fail if the upstream is silent for minutes
while sending headers or body data. Check the installed Node version's
[Undici timeouts](https://undici.nodejs.org/api/Client) and the gateway limits.

## Long requests

The Worker opens the downstream SSE response immediately for tool calls.
It keeps that connection active with comments and sends MCP progress only when
the client supplies a progress token. The upstream model streams separately.
The client receives one final tool result. No background job survives a disconnect.
Closing the response cancels the upstream operation. A separate cancellation
notification cannot locate a request on a different stateless isolate. A client
that only sends `notifications/cancelled` can leave a billable request running
until completion or the Worker deadline. Close the corresponding HTTP stream
when abandoning a call. A progress-aware client can reset its idle timer on
notifications. Comments alone do not reset an MCP tool timeout.

Set the client tool deadline above the Worker's deadline (default 10 minutes).
Check the upstream gateway's first-byte and idle limits independently. Downstream
heartbeats cannot stop a proxy between the Worker and the model from timing out
when the model sends no data.

[Workers Free](https://developers.cloudflare.com/workers/platform/limits/)
allows 100,000 requests per account per UTC day, 10 ms CPU per invocation,
128 MB per isolate and 50 external subrequests per invocation. MCP initialization,
notifications and listing also consume requests. HTTP wall time has no fixed
limit while connected. Waiting for the model consumes no CPU, but parsing
each stream event and serializing a large result do. Local timing cannot certify
the production CPU budget. Before relying on Free, measure CPU on representative
long outputs in an authorized environment. If CPU is the constraint, a hosted
Node service or a higher CPU allowance can be preferable to increasing timeouts.
