# Configuration quick reference

`@ctvodejs/config` reads TOML, merges layers, coerces documented environment
variables, and validates the effective configuration at runtime.

## Precedence

Later rows win when two layers define the same leaf key.

| Precedence | Layer | Typical source |
| ---: | --- | --- |
| 0 | Defaults | Built into `DEFAULT_CONFIG` |
| 20 | User | `~/.vtcode/vtcode.toml` |
| 30 | Workspace | `<workspace>/vtcode.toml` |
| 35 | Environment | Supported `VTCODE_*` variables |
| 40 | CLI | Explicit runtime overrides |

Objects merge recursively. Arrays and scalar values replace the lower layer.
When layers share a precedence, the later insertion wins.

## Ported ownership boundaries

| TOML table | Purpose |
| --- | --- |
| `[agent]` | Provider and default model |
| `[agent.harness]` | Turn budgets, retries, compaction, and event logging |
| `[automation.full_auto]` | Autonomous execution safeguards |
| `[context.dynamic]` | Dynamic context spooling and retention |
| `[mcp]` | MCP client enablement and global connection/request bounds |
| `[mcp.requirements]` | Exact stdio executable allowlist |
| `[[mcp.providers]]` | Named, lazy stdio or Streamable HTTP provider definitions |

Unknown keys are preserved while the rest of the Rust configuration surface is
ported. Known keys are validated strictly enough to prevent unsafe coercion.

## MCP stdio providers

Configuration describes a provider but does not start it. Only an explicit
consumer such as `mcp-server-check` asks the connection manager to exercise
process authority.

```toml
[mcp]
enabled = true
max_concurrent_connections = 4
request_timeout_seconds = 30
startup_timeout_seconds = 10

[mcp.requirements]
allowed_stdio_commands = ["/absolute/path/to/node"]

[[mcp.providers]]
name = "local-tools"
transport = "stdio" # optional for backwards compatibility
command = "/absolute/path/to/node"
args = ["./servers/local-tools.mjs"]
working_directory = "."
inherit_env = ["PATH"]
max_concurrent_requests = 16
startup_timeout_ms = 5000

[mcp.providers.env]
SERVER_MODE = "local"
```

Provider names must be unique. The schema caps providers at 64, allowed
programs at 64, global connections at 32, pending requests per provider at
1,024, request timeouts at 300 seconds, and startup timeouts at 30 seconds.
Environment values are either explicit literals in `env` or host values named
by `inherit_env`; the child never receives the whole host environment.

Unlike the Rust source's optional enforcement switch, the TypeScript port
always requires `command` to match `allowed_stdio_commands` exactly. A config
file is data, not authorization to execute arbitrary programs.

## MCP Streamable HTTP providers

HTTP providers require an explicit transport tag. HTTPS is the default policy;
plain HTTP additionally requires `allow_loopback_http = true` and the transport
still rejects non-loopback hosts. The protocol is pinned to `2025-11-25`.

```toml
[[mcp.providers]]
name = "remote-tools"
transport = "http"
endpoint = "https://tools.example.com/mcp"
api_key_env = "MCP_API_KEY"
protocol_version = "2025-11-25"
max_concurrent_requests = 16

[mcp.providers.http_headers]
X-Tenant = "engineering"

[mcp.providers.env_http_headers]
X-Trace = "MCP_TRACE_ID"
```

The loader validates only environment variable names; values are resolved from
the manager's injected environment when that provider is explicitly connected.
A configured API-key variable is required and must be non-empty. Missing or
empty optional env-backed headers are skipped. Literal and environment-backed
headers cannot define the same case-insensitive field name. Reserved transport
headers and invalid values fail before network I/O.

Provider status exposes only name, enabled state, lifecycle state, and
`transport = "stdio" | "http"`. It never includes endpoint, header, token,
environment, or session values.

## Environment variables

| Variable | Target key | Type |
| --- | --- | --- |
| `VTCODE_AGENT_PROVIDER` | `agent.provider` | string |
| `VTCODE_AGENT_MODEL` | `agent.default_model` | string |
| `VTCODE_HARNESS_MAX_TOOL_CALLS_PER_TURN` | `agent.harness.max_tool_calls_per_turn` | integer |
| `VTCODE_FULL_AUTO_ENABLED` | `automation.full_auto.enabled` | boolean |
| `VTCODE_FULL_AUTO_MAX_TURNS` | `automation.full_auto.max_turns` | positive integer |
| `VTCODE_DYNAMIC_CONTEXT_ENABLED` | `context.dynamic.enabled` | boolean |
| `VTCODE_DYNAMIC_TOOL_OUTPUT_THRESHOLD` | `context.dynamic.tool_output_threshold` | integer ≥ 1024 |

Boolean values accept `1/0`, `true/false`, `yes/no`, and `on/off`, ignoring
case. Invalid environment values fail with the variable name.

## API

```ts
import { loadConfig } from "@ctvodejs/config";

const loaded = await loadConfig({
    cwd: process.cwd(),
    cliOverrides: { agent: { provider: "anthropic" } },
});

console.log(loaded.config.agent.provider);
console.log(loaded.origins.get("agent.provider")?.label);
```
