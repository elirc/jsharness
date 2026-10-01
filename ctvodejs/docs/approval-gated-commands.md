# Approval-gated command execution

The `execute_command` tool is the first intentionally mutating host capability. It composes three
separate boundaries:

1. The command policy classifies an invocation as `allow`, `needs_approval`, or `forbidden`.
2. The approval resolver records a host decision: `allow`, `deny`, `cancelled`, or `followup`.
3. The command executor runs only when the first two boundaries permit it.

Keeping these boundaries separate matters. Policy is deterministic classification, approval is an
external decision, and execution is the side effect. A failure in either earlier stage fails closed.

## Execution sequence

```text
model tool call
  -> parse a complete JSON object
  -> validate program + argv + limits
  -> evaluate command policy
       forbidden -------> structured error; stop
       allow -----------> execute once
       needs_approval --> permission.requested
                           -> await host decision
                           -> permission.resolved
                                allow -----> execute once
                                otherwise -> structured outcome; stop
  -> persist command lifecycle
  -> persist linked tool output
```

Commands use a program plus an argument array and reach Node's process API with `shell: false`.
There is no model-provided shell string in this slice. Shell interpreters can still be requested as
programs, but the policy requires approval and continues to reject known forbidden patterns.

The host caps time at 10 minutes and captured output at 1 MiB. Working directories must resolve
inside the workspace. The existing executor also supports cancellation and terminates the spawned
process tree. This is policy enforcement, not an OS sandbox; the child retains the Node process's OS
permissions.

## Offline demonstration

The CLI uses `DryRunCommandExecutor`, so these commands exercise approval lifecycle without spawning
the requested program or mutating the workspace:

```sh
pnpm --filter ctvodejs start -- agent-command-demo deny custom-tool run
pnpm --filter ctvodejs start -- agent-command-demo allow custom-tool run
```

`custom-tool` is intentionally outside the allowlist, which guarantees the demo reaches the approval
resolver. An allowlisted read-only command skips the prompt by design.

## Review exercise

Review the denial path first. Prove that the executor is called zero times, then trace
`permission.requested` and `permission.resolved` into the session journal. Repeat for an approved
invocation and prove that execution happens exactly once and only after the resolved event.

When leaving a GitHub review comment, state the invariant, point to the enforcing code, and name the
test that would fail if the invariant regressed. That structure makes feedback actionable.

Interactive terminal prompts, approval caching, permanent policy changes, OS sandboxing, retries, and
parallel execution remain future slices.
