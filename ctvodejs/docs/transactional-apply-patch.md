# Transactional `apply_patch`

The `apply_patch` tool applies a bounded, multi-file VT patch after one exact approval. Parsing,
matching, path resolution, and preview construction have no filesystem side effects. The tool stages
every output before it starts committing changes.

## Patch format

Pass the patch in either the `input` or `patch` JSON field. `input` is preferred when both fields
contain VT patches; otherwise the field that contains a VT patch is selected. Prefix the value with
`base64:` when a transport cannot safely carry patch text. Decoded input is capped at 1 MiB and must
be valid UTF-8 without NUL bytes.

```text
*** Begin Patch
*** Add File: src/added.ts
+export const added = true;
*** Update File: src/old.ts
*** Move to: src/new.ts
@@ export function answer
-    return 41;
+    return 42;
*** Delete File: src/unused.ts
*** End Patch
```

This is not standard unified diff syntax. Headers such as `--- a/file` and `+++ b/file` are rejected
with a conversion hint. An update hunk contains context lines prefixed by one space, removals prefixed
by `-`, and additions prefixed by `+`. The optional text after `@@` is a semantic anchor: it must occur
on exactly one file line, and exact old/context lines must then occur exactly once at or after it.

## Safety and transaction sequence

```text
decode + parse all operations
  -> sort and deduplicate every source and destination path
  -> reject absolute paths, traversal, links, collisions, and invalid operation states
  -> read exact UTF-8 snapshots and render every after-state in memory
  -> present sorted before/after content, byte counts, and SHA-256 hashes once
  -> persist permission.requested and permission.resolved
  -> re-resolve and re-hash every path
  -> stage and sync every output beside its destination
  -> re-resolve and re-hash every path again
  -> move originals to same-directory backups
  -> publish staged outputs with exclusive hard links
  -> on failure, remove published outputs and restore backups in reverse order
  -> persist one completed or failed file_change item and the linked tool output
```

Each source and destination may appear only once in a patch. This intentionally rejects overlapping
operations and move chains instead of guessing their order. Parent directories must already exist.
Files and rendered outputs are individually capped at 1 MiB.

The transaction rolls back an ordinary later filesystem-step failure in the same process. It is not a
database transaction: an OS crash or power loss can interrupt commit or rollback. Exclusive hard links
prevent an unreviewed concurrent destination from being overwritten. A source-file race in the very
small interval after the final snapshot remains bounded by the guarantees of portable Node filesystem
APIs.

## Disposable demonstration

The demo creates a temporary workspace, runs the real agent/tool/event path, applies add/update/delete
operations, verifies all results plus the single three-file event, and removes the workspace:

```sh
pnpm --filter ctvodejs start -- agent-patch-demo
```

## Junior engineer exercise: review the invariant

1. Open the feature issue and restate one acceptance criterion as an invariant, for example: “a stale
   preview must leave every patch target unchanged.”
2. In the PR, link the test that proves the invariant and comment on why the concurrent mutation occurs
   inside the approval callback.
3. Review `commitTransaction` from top to bottom. Write down the state of the staged file, backup, source,
   and destination before each awaited filesystem operation.
4. Inspect the injected second-step failure test. Explain why checking only the returned error would miss
   a partial-commit bug.
5. Leave a GitHub review comment phrased as a question with evidence, then resolve it only after the code
   or explanation answers the risk.

This workflow teaches a useful review habit: verify safety claims by following state transitions and
their regression tests, not by trusting words such as “transactional” in a function name.
