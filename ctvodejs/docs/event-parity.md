# ThreadEvent parity checklist

Source contract: `vtcode-exec-events` schema version `0.8.0`.

## Top-level discriminators

- [x] `thread.started`
- [x] `thread.completed`
- [x] `thread.compact_boundary`
- [x] `turn.started`
- [x] `turn.completed`
- [x] `turn.failed`
- [x] `item.started`
- [x] `item.updated`
- [x] `item.completed`
- [x] `permission.requested`
- [x] `permission.resolved`
- [x] `interjected`
- [x] `plan.delta`
- [x] `error`

## Nested item discriminators

- [x] `agent_message`
- [x] `plan`
- [x] `reasoning`
- [x] `command_execution`
- [x] `tool_invocation`
- [x] `tool_output`
- [x] `file_change`
- [x] `mcp_tool_call`
- [x] `web_search`
- [x] `harness`
- [x] `error`

The fixture test derives both expected lists from the runtime schemas and fails
if a discriminator lacks a representative Rust-shaped JSON fixture.

## Intentional representation differences

- Rust counters are `u64` or `usize`; JavaScript counters are limited to
  `Number.MAX_SAFE_INTEGER` so they never silently lose precision.
- Rust's top-level unknown variant discards unrecognized fields. The TypeScript
  parser preserves them for lossless forwarding.
- Rust currently rejects unknown nested item kinds. TypeScript preserves them
  while still rejecting malformed payloads for known item kinds.
- Rust `String` fields permit empty strings. The TypeScript schemas do too;
  domain-specific non-empty validation belongs in the producer, not this wire
  contract.
