# Anthropic Messages streaming adapter

The Anthropic adapter implements the provider-neutral `LLMProvider` contract
with native `fetch`. It supports text, images, extended-thinking deltas, client
function tools, usage accounting, and cancellation. Prompt-cache policy,
Anthropic server tools, files, citations, retries, and live credential tests are
separate parity slices.

## Keep the three boundaries visible

| Boundary | Input | Output | Test location |
| --- | --- | --- | --- |
| 1. Request projection | Neutral `LLMRequest` | Anthropic Messages JSON | `anthropic/wire.test.ts` |
| 2. Transport | URL, headers, body, signal | HTTP response or neutral `LLMError` | `anthropic/adapter.test.ts` |
| 3. Stream projection | Named Anthropic SSE events | Neutral `StreamEvent` values | `anthropic/adapter.test.ts` |

This separation is a useful review tool for junior engineers: when a test
fails, first identify its boundary. Anthropic content blocks should not appear
in the core agent loop, and neutral stream assembly should not know which HTTP
header carried the API key.

Anthropic differs from OpenAI-compatible APIs in a few important ways:

- system instructions use the top-level `system` field;
- assistant tool calls are `tool_use` content blocks;
- tool outputs are `tool_result` blocks in a `user` message;
- streams use named events ending in `message_stop`, not `[DONE]`;
- tool arguments arrive as partial JSON strings and must be accumulated;
- new event types can be added, so unknown events are ignored while malformed
  known events fail loudly.

These shapes follow Anthropic's official [Messages API reference](https://platform.claude.com/docs/en/api/messages/create),
[streaming guide](https://platform.claude.com/docs/en/build-with-claude/streaming),
and [tool-call guide](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls).

## Local configuration check

```powershell
$env:ANTHROPIC_API_KEY = "..."
pnpm --filter ctvodejs start -- provider-check anthropic
```

The command validates the key and a minimal request locally. It does not make a
network request or print the credential. Direct HTTP requests use `x-api-key`,
`anthropic-version: 2023-06-01`, and `content-type: application/json`, as
documented in Anthropic's [authentication guide](https://platform.claude.com/docs/en/manage-claude/authentication).

## Adding coverage safely

Use captured fixtures and an injected `fetch`; tests must remain offline. Name
new tests after the boundary they protect. If a feature requires an Anthropic
wire shape, add it inside `packages/llm/src/anthropic/`. Change shared types only
when at least one other provider or the agent runtime genuinely needs the same
concept.
