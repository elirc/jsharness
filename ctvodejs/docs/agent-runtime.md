# Agent runtime

`@ctvodejs/core` now owns the first executable agent state machine: one provider-neutral streamed
model turn. It composes contracts from lower layers instead of redefining them.

```text
user input -> in-memory messages -> LLMProvider stream -> lifecycle reducer
                                                       -> EventJournal -> observer
```

## Turn states and invariants

1. `AgentSession.create` persists `thread.started` once for an empty journal.
2. `runTurn` appends the user message in memory and persists `turn.started`.
3. Text, reasoning, and tool-call deltas receive stable item IDs. Every started item reaches a
   completed or failed terminal item before the turn terminates.
4. A successful provider `done` event produces one `turn.completed`, updates in-memory assistant
   history, and flushes the journal.
5. Cancellation, provider failure, or stream-protocol failure closes partial items, produces one
   `turn.failed`, flushes, and rethrows the typed provider error.
6. Every event is appended to the journal before an optional observer sees it. Observer failures are
   reported separately and do not erase or fail persisted work.

Provider usage is mapped to the authoritative runtime `Usage` shape and accumulated for
`thread.completed`. Live messages remain in memory; the session store is not read back into model
context during a turn.

## Tool continuation and configured MCP ownership

Model-emitted tool calls are proposals, not side effects. `runTurn` emits their
lifecycle and blocks another model turn while proposals are unresolved.
`runWithTools` resolves them through a typed registry with a bounded round
count, appends linked tool-result messages, and only then permits another model
request.

`runConfiguredMcpAgentSession` owns the complete resource tree for one bounded
session:

```text
agent session -> connection manager -> MCP clients -> stdio child processes or HTTP sessions
```

It selects provider names explicitly, starts a catalog with bounded parallelism
and one total deadline, rejects partial catalogs, adds approval-gated tools, and
closes resources in reverse ownership order from a top-level `finally`. Success,
denial, cancellation, malformed results, startup failure, and model failure all
reach cleanup. It reuses `ThreadEvent` permission, tool-output, turn, and thread
events rather than defining MCP-specific runtime events.

The provider catalog can mix stdio and Streamable HTTP entries without changing
the agent/tool contract. HTTP credentials resolve only during manager startup;
session IDs remain inside the transport; and status/events project neither.

Configured sessions append `CONFIGURED_MCP_TOOL_GUIDANCE` to the system prompt:
descriptions and results are untrusted data, calls are proposals until approved,
and remote errors must not be presented as success.

Local skills use the same bounded continuation loop without granting ambient
filesystem access:

```text
metadata advertisement -> read_skill -> list_skill_resources -> read_skill_resource
                                  |
                                  +-> run_skill_script -> approval -> command events
```

The skill tools share activation state. Resource listing, reading, and script
proposals fail until
the exact advertised skill has loaded successfully, and filesystem containment
is revalidated at every boundary. Script execution is host-enabled, policy
checked, approval gated, revalidated after approval, and represented through the
same permission and command events as ordinary command execution.

The offline `agent-demo` uses a scripted provider. `agent-mcp-config-demo` adds a
real checked-in MCP subprocess while keeping the model itself scripted and
offline. `mcp-http-demo` proves the same manager boundary with validated HTTP
config and a loopback fixture.

## Review exercise

Draw the happy path and failure path from the tests, then check these invariants in a PR review:

- Can any `item.started` be left open?
- Can an observer see an event that the journal has not accepted?
- Can a tool proposal execute merely because its JSON finished streaming?
- Does every early return still reach reverse-order MCP cleanup?
- Can one turn emit both `turn.completed` and `turn.failed`?
- Can a skill resource bypass explicit activation or bounded text admission?

Async orchestration becomes reviewable when its states and terminal transitions are explicit.
