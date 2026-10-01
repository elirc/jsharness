# Command execution security

The command runner is split into policy, containment, and execution layers. Keeping those
responsibilities separate makes each decision testable and prevents a CLI convenience from silently
becoming a security boundary.

## Guarantees in this slice

- Commands are structured as a program and argument array. `shell: false` is always used.
- Every command receives an `allow`, `needs_approval`, or `forbidden` policy decision with a reason.
- Unknown programs and shell interpreters require approval by default.
- Recognizable destructive filesystem, physical-disk, host-control, and registry operations are
  forbidden even when the caller says they were approved.
- Working directories are resolved through the filesystem and must remain under the canonical
  workspace root. This catches `..` traversal and symlink or junction escapes.
- Timeout and cancellation terminate the process tree: process groups on Unix and `taskkill /t` on
  Windows.
- Stdout and stderr remain separate, total captured bytes are capped, and pipes continue to drain so
  a noisy child cannot deadlock on a full buffer.
- Runtime progress uses the authoritative `ThreadEvent` command-execution item contract.

## Non-guarantees

This is a policy gate, **not an operating-system sandbox**. An approved process still has the
permissions of the ctvodejs process and may access network, environment, or files outside the
workspace. Environment scrubbing, Linux namespaces/seccomp, macOS sandbox profiles, and Windows
restricted tokens/job objects have not been ported yet.

Policy matching is defense in depth, not a complete parser for every shell or executable. Callers
should pass structured commands, avoid interpreter `-c` forms, show approval reasons to the user, and
never convert a `forbidden` decision into an override.

## Learning exercise: review the security boundary

When reviewing the pull request, trace one safe command, one approval command, and one forbidden
command from the CLI or test through the policy and executor. Then answer these in a review comment:

1. Why is `git status` auto-allowed while an unknown executable is not?
2. Why does canonicalizing both paths catch a symlink escape that a string-prefix check misses?
3. Why must the runner keep draining output after reaching its capture limit?

That review habit—following data across boundaries instead of reviewing files in isolation—is one of
the most useful skills a junior engineer can build.
