# Read-only tools and bounded continuation

The read-only tool slice crosses the model-to-host boundary without granting write or command
capabilities. `@ctvodejs/tools` registers three built-ins:

- `read_file` reads bounded UTF-8 text.
- `list_directory` returns a sorted, bounded entry list.
- `code_search` recursively finds one literal string in bounded UTF-8 workspace files.

Both canonicalize the workspace root and target before access, rejecting lexical traversal and
symlink or junction escapes. Output and entry limits are enforced by the host even if model-provided
arguments request more. Binary files are rejected rather than silently corrupting their content.

`code_search` uses smart-case matching: an all-lowercase query is case-insensitive, while any
uppercase character makes it case-sensitive. Optional globs support `*`, `**`, and `?` against
workspace-relative slash paths. Results use `path:line:column: snippet`, sorted by path and position.
The host caps query bytes, directory entries, files visited, bytes per file, returned matches, output
bytes, and elapsed time. Metadata reports the active bounds, skipped binary/oversized files, and the
first truncation reason. `.git`, `.vtcode`, `node_modules`, `dist`, `build`, `coverage`, and `target`
directories are not traversed; symbolic links and junctions are never followed.

## Boundary sequence

```text
advertised definition
  -> complete JSON object parsing
  -> registered-name lookup
  -> canonical workspace containment
  -> bounded handler execution
  -> structured result
  -> persisted tool_output lifecycle
  -> tool-role conversation message
  -> next model turn
```

Unknown tools, malformed arguments, containment failures, handler errors, and cancellation are
results—not uncaught exceptions. The bounded loop stops on the first error and never executes later
calls in that batch. Successful calls execute sequentially so tool messages and lifecycle events have
deterministic ordering.

The loop also has a host-controlled maximum tool-round count. Reaching it returns an explicit
`max_tool_rounds` outcome with the unexecuted proposals. The model cannot increase that limit.

## Security scope

“Read-only” does not mean harmless: reads can disclose credentials or enormous files. Workspace
containment limits location, output caps limit volume, and explicit registration limits capability.
This is still not an OS sandbox, and filesystem permissions remain those of the Node process.

No write, patch, shell, approval, MCP, parallel-execution, or retry path is included in these tools.

## Disposable search demonstration

```sh
pnpm --filter ctvodejs start -- agent-search-demo needle
```

The command creates a temporary workspace, searches two TypeScript files through the real agent
continuation path, verifies both result paths in the persisted tool output, and deletes the fixture.

## Review exercise

Trace one successful `read_file` call and one `../` escape through every boundary above. In a review
comment, identify:

1. Where untrusted text becomes a JSON object.
2. Where an advertised name becomes executable capability.
3. Why checking a path string prefix would miss a symlink escape.
4. Why a tool error stops the loop instead of being treated as successful model context.

The key lesson is that schema advertisement is documentation; host-side enforcement is authority.

For `code_search`, make a second review table:

| Resource | Host bound | Regression evidence |
| --- | --- | --- |
| Query | UTF-8 byte limit | oversized and malformed Unicode tests |
| Traversal | entry/file-count limits + ignored directories | `max_entries`, `max_files`, and ignored-path tests |
| File reads | per-file byte limit | oversized-file test |
| Returned data | result and output-byte limits | `max_results` and `max_output_bytes` tests |
| Runtime | timeout and abort signal | timeout and cancellation tests |

This table is a lightweight threat model. In GitHub review, ask for the missing test whenever a
resource has a bound but no evidence row.
