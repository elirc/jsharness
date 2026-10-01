# Model Context Protocol client

`@ctvodejs/mcp` owns VTCode's MCP client and its production transports.
It targets the stable MCP `2025-11-25` lifecycle, tools, stdio, and Streamable
HTTP contracts.

The protocol references are the official
[lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle),
[tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools),
[transports](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports),
and [pagination](https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/pagination)
sections.

## State and authority boundaries

```text
new -- initialize response + version/capability validation --> initialized notification --> ready
 |                                                                                         |
 +------------------------ any initialization failure --> closed <-- close ----------------+
```

Only a ready client may list or call tools. Initialization failures close the
transport so callers cannot accidentally continue on a partially negotiated
session. Requests have caller cancellation, a timeout, monotonically increasing
IDs, and exact response-ID validation.

`McpTransport` remains injectable. `TranscriptMcpTransport` verifies request
order entirely in memory, while `StdioMcpTransport` connects the same client to
an allowlisted local subprocess and `StreamableHttpMcpTransport` connects it to
a policy-checked HTTP endpoint.

## Stdio authority and framing

Creating the transport is an explicit async operation. Before spawning, it
requires all of the following:

- the exact `program` string appears in `allowed_programs`;
- arguments are a structured array and the child always starts with
  `shell: false`;
- `cwd` resolves to a real directory inside the canonical workspace without a
  symlink or junction in its path;
- the child environment contains only literal `env` entries plus names listed
  in `inherit_env`—the host environment is never copied wholesale.

Environment values are not included in transport errors or diagnostics. An
allowlist grants permission to start one executable; it does not make stdout,
stderr, notifications, or tool results trusted.

The wire format is UTF-8 JSON-RPC, one object per newline. Stdout is protocol
only: blank lines, invalid UTF-8, malformed JSON, non-objects, unknown response
IDs, and server-initiated requests fail the transport closed. Bytes are buffered
until a complete line arrives, so arbitrary stream fragmentation is safe.
Stderr is separate bounded diagnostic data and does not make a successful
request fail.

```ts
const transport = await createStdioMcpTransport(
    {
        program: process.execPath,
        args: ["./my-server.mjs"],
        cwd: ".",
        env: { SERVER_MODE: "local" },
        inherit_env: ["PATH"],
    },
    {
        workspace_root: process.cwd(),
        allowed_programs: [process.execPath],
    },
);
```

The defaults are deliberately finite: 1 MiB per stdout line, 64 KiB captured
stderr, 64 pending requests/notification handlers, a 1 second notification
handler deadline, and a 1 second shutdown grace period. Configured values also
have hard ceilings. Cancellation removes the pending request before sending a
best-effort `notifications/cancelled`; late responses to retired IDs are
ignored. Close rejects pending requests, closes stdin, waits for graceful exit,
then terminates the process tree if necessary.

## Streamable HTTP trust layers

`createStreamableHttpMcpTransport` validates authority before calling `fetch`.
HTTPS is required by default. Plain HTTP is available only with the explicit
`allow_loopback_http` development option and only for `localhost`, `127.0.0.0/8`,
or `::1`. Endpoint credentials and fragments are rejected. Redirect following
is disabled: a redirect is a new authority decision, so callers must validate
and configure its target explicitly.

Caller headers pass through the platform's name/value validation. Transport
headers such as `Content-Type`, `MCP-Session-Id`, `MCP-Protocol-Version`, and
`Last-Event-ID` are reserved. Literal authorization and `bearer_token` cannot
both be configured. Errors report an operation and status, never endpoint query
values, header values, bearer tokens, or session IDs.

Each JSON-RPC message uses a new POST with both supported response media types
in `Accept`. Notifications require an empty HTTP 202 response. Requests accept
only bounded UTF-8 `application/json` or `text/event-stream`. The SSE decoder is
incremental across arbitrary byte boundaries and caps stream bytes, event
bytes, event count, retry delay, reconnect count, and notification-handler
time. It supports id-only priming events and resumes a disconnected stream with
GET plus `Last-Event-ID`; a disconnect is never reported as caller cancellation.

An initialization response may establish a visible-ASCII `MCP-Session-Id`.
Later requests carry that opaque ID and the negotiated protocol version. Close
aborts in-flight work and attempts DELETE; HTTP 405 means the server does not
offer client-driven deletion and is accepted. HTTP 404 on a session-bearing
request becomes a typed `session_expired` failure so a higher-level owner can
create a fresh client and initialize again.

```ts
const transport = createStreamableHttpMcpTransport("https://tools.example.com/mcp", {
    bearer_token: process.env.MCP_TOKEN,
    headers: { "X-Tenant": "engineering" },
});
```

Validated `transport = "http"` providers reuse this boundary through
`McpConnectionManager`; configuration does not duplicate its policy or parser.
API keys and env-backed headers remain variable names during config loading and
resolve only when an explicit connect begins.

## Configured provider lifecycle

`McpConnectionManager` turns validated `[mcp]` configuration into lazy, named
stdio or HTTP connections. Concurrent calls for the same provider share one startup;
different providers consume the global connection limit. A connection enters
the shared map before startup only as an internal promise and becomes
observable as ready after initialize and tool discovery both succeed.

Provider configuration is a discriminated union. Missing `transport` preserves
legacy stdio TOML and normalizes to `stdio`; HTTP requires an explicit tag and
cannot contain process-only fields in its typed shape. HTTP credentials resolve
at connect time. `max_concurrent_requests` bounds stdio pending requests and
HTTP in-flight operations with the same validated limit. Closing the manager
aborts providers still initializing before awaiting their idempotent cleanup.

Failed startup is removed from the map so a later call can retry. Disconnect
removes admission first and then closes the client. Manager close changes the
manager state before draining every starting or ready connection, so no new
work can race into shutdown. Status snapshots expose only provider name,
enabled state, transport kind, and lifecycle state—never environment data.

`createMcpSessionCatalog` adds an atomic session boundary above the manager.
Provider selection is explicit and unique, startup uses a bounded worker pool
plus one total deadline, and any failure disconnects every selected provider
before returning a secret-free diagnostic. Only a complete ordered catalog can
be merged into model-facing tool definitions.

`createMcpCatalogToolRegistry` verifies provider/client identity and rejects
canonical collisions before publication. `runConfiguredMcpAgentSession` owns
that catalog, approval-gated registry, agent loop, and teardown. Its outer
`finally` closes the manager on success, denial, cancellation, malformed remote
results, model failure, and initialization failure.

## Tool behavior

- `tools/list` follows opaque `nextCursor` values and rejects repeated cursors
  or a configurable page bound.
- `mcpToolToDefinition` reuses `@ctvodejs/llm`'s `ToolDefinition`; it does not
  invent a parallel model contract.
- Canonical model-facing names contain readable, bounded server/tool segments
  plus a SHA-256-derived suffix. The executor keeps an immutable mapping back
  to the exact server and raw tool name and rejects catalog collisions.
- MCP descriptions and results remain untrusted server data.
- JSON-RPC errors throw structured `McpClientError` values because the protocol
  exchange failed.
- A successful `tools/call` response with `isError: true` remains a normal tool
  protocol result. The tool adapter preserves it as a structured error outcome;
  the current bounded agent loop then stops rather than treating it as success.

`createMcpToolRegistry` places one-shot consent above `callTool`. Every remote
invocation emits `permission.requested`, shows the approval resolver the exact
server, raw tool, untrusted description, and arguments, then persists
`permission.resolved`. Only `allow` reaches the MCP client. Deny, follow-up,
cancellation, invalid resolver output, resolver failure, missing event sinks,
and cancellation races all fail closed without dispatch.

Approval is not cached. Advertising a remote tool never implies authorization.

## Offline demo

```powershell
pnpm --filter ctvodejs start -- mcp-demo
pnpm --filter ctvodejs start -- mcp-stdio-demo
pnpm --filter ctvodejs start -- mcp-http-demo
pnpm --filter ctvodejs start -- mcp-server-check local-tools ./vtcode.toml
pnpm --filter ctvodejs start -- agent-mcp-demo
pnpm --filter ctvodejs start -- agent-mcp-config-demo
```

The command verifies this transcript without external services:

1. `initialize`
2. `notifications/initialized`
3. `tools/list`
4. `tools/call`

It prints the server name, canonical model-facing tool name, and fixture result
as one JSON object. `mcp-stdio-demo` performs the same lifecycle against the
checked-in Node fixture through a real child process. `agent-mcp-demo` extends
the in-memory transcript through model tool
selection, explicit approval, linked tool output, and a second model request.
`agent-mcp-config-demo` proves that same continuation through validated config,
a real stdio child process, and automatic session-scoped teardown.
`mcp-http-demo` validates an HTTP provider config, resolves its demo credentials
through an injected environment, starts a loopback-only fixture, exercises JSON
and SSE responses, propagates the negotiated session, and verifies manager-owned
DELETE cleanup.

## Junior SWE review exercise

Start with `protocol.ts`, then follow request ID `1` through `client.ts` and the
transcript test. Ask these questions at each boundary:

- What state permits this operation?
- Is this value trusted, validated, or merely forwarded?
- Does failure mean the wire exchange failed, or the remote tool reported an
  execution error?
- What resource bound stops a server or transport from hanging the host?
- Why are process lifecycle state and pending request IDs two separate state
  machines?
- Which checks must finish before `spawn`, and why does their order matter?
- Why is a startup promise cached before a ready client, and which failure path
  removes it?
- Can any decision other than `allow` reach `client.callTool`?
- Do permission events persist before remote authority is exercised?
- Can a partial provider catalog become visible to the model?
- Does cleanup run in the reverse order of the ownership tree?
- Which layer owns URL/header policy, HTTP status/media type, byte framing, and
  JSON-RPC identity?
- Why must a redirect target pass a new authority check instead of inheriting
  trust from the original endpoint?

OAuth, resources, prompts, client features, connection pooling, and cache
invalidation remain later slices.
