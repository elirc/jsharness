# Previewed file writes

The `write_file` tool creates or replaces one bounded UTF-8 file. It connects approval to the exact
bytes under review instead of asking for a vague permission to "edit a file."

## Review-to-commit sequence

```text
parse { path, content }
  -> canonicalize workspace and target parent
  -> reject traversal and target symlinks/junctions
  -> read at most 1 MiB of valid UTF-8 text
  -> hash before bytes and proposed after bytes with SHA-256
  -> evaluate file-write policy
  -> persist permission.requested
  -> send exact before/after content, hashes, byte counts, path, and kind to approval resolver
  -> persist permission.resolved
  -> re-canonicalize the target parent after approval
  -> write and sync a same-directory temporary file
  -> re-read and re-hash the target
  -> reject if the target no longer matches the reviewed snapshot
  -> commit create with an exclusive hard link or replace with rename
  -> persist completed or failed file_change
  -> persist the linked tool output
```

The default policy requires approval for both creates and replacements. An automation host may inject
an allow or forbidden policy, but model arguments cannot change the policy result.

## Why the hash precondition matters

Approval and commit happen at different times. Another process can edit or create the target while a
reviewer is deciding. Without a precondition, the tool could overwrite bytes the reviewer never saw.
The second snapshot converts that time-of-check/time-of-use race into a `stale_preview` error and
leaves the concurrent bytes untouched.

The check is performed after the temporary file is fully written and immediately before the commit.
Most operating systems do not expose a portable conditional-rename primitive, so a very small race
window remains for replacements. This boundary reduces risk but is not an OS sandbox or a substitute
for filesystem permissions.

New files use an exclusive hard link from the completed temporary file, so a concurrent create wins
without being overwritten. Existing files use a same-directory rename, which is atomic on supported
local filesystems. Temporary artifacts are removed on rejected preconditions and failed commits.

## Path and content rules

- The parent directory must already exist and resolve inside the workspace.
- The target itself must not be a symbolic link or junction.
- The target must be absent or a regular file.
- Existing and proposed content must round-trip as valid UTF-8 text without NUL bytes.
- Existing and proposed content are each capped at 1 MiB.
- Directory creation remains separate. Delete, move, patch hunks, and multi-file transactions are
  available through [`apply_patch`](transactional-apply-patch.md).

## Disposable demonstrations

Each command creates an OS-temporary workspace, runs the real agent/tool/event path, verifies the
result, and deletes the fixture:

```sh
pnpm --filter ctvodejs start -- agent-write-demo create
pnpm --filter ctvodejs start -- agent-write-demo replace
pnpm --filter ctvodejs start -- agent-write-demo deny
```

## Junior review exercise

Trace the replace-race test. Write down the state at four points: preview, approval callback, temporary
file completion, and commit. Then explain why comparing only the path or byte count would be weaker
than comparing the content hash.

For a GitHub review, use this structure:

1. **Invariant:** the reviewed bytes must match the pre-commit bytes.
2. **Evidence:** identify the first snapshot, second snapshot, and comparison.
3. **Regression test:** link the test that performs a concurrent write inside the approval callback.
4. **Residual risk:** name the narrow replacement race that portable Node APIs cannot fully close.
