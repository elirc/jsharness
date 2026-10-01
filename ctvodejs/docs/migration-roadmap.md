# Migration roadmap

The Rust application remains the behavioral reference until parity is proven.
Each row should become one or more issues with a runnable vertical outcome.

| Phase | Rust source | TypeScript target | Outcome | Status |
| --- | --- | --- | --- | --- |
| 1 | `vtcode-exec-events` | `@ctvodejs/exec-events` | Complete runtime event wire contract | Complete |
| 2 | `vtcode-config` | `@ctvodejs/config` | Layered loader and core runtime schema | In progress |
| 3 | `vtcode-llm` | `@ctvodejs/llm` | Neutral contract plus OpenAI, OpenRouter, and Anthropic Messages streaming; more adapters planned | In progress |
| 4 | `vtcode-safety` + bash runner | `@ctvodejs/safety`, `@ctvodejs/exec` | Command and file-write policy gates started; OS sandboxing remains planned | In progress |
| 5 | `vtcode-memory` | `@ctvodejs/session-store` | Append-only events, turn replay, and bounded session retention | In progress |
| 6 | `vtcode-mcp`, tools, skills, indexer | matching packages | Read, bounded literal search, command, previewed write, transactional patch, explicit local skill activation, bounded resources, approval-gated skill scripts, configured MCP agent sessions, policy-gated stdio and Streamable HTTP transports, and config-driven mixed-provider lifecycle started; OAuth, indexing, and advanced search planned | In progress |
| 7 | `vtcode-core` | `@ctvodejs/core` | Persisted streaming turns and bounded tool continuation; broader orchestration planned | In progress |
| 8 | `vtcode-ui` + binary | `apps/cli` | Interactive terminal experience | Planned |
| 9 | ACP, A2A, eval, extensions | matching packages/apps | Integration parity | Planned |

## Parity rule

A phase is complete only when fixtures produced by the Rust implementation can
be consumed by the TypeScript implementation (and vice versa where applicable),
with differences documented in an ADR.
