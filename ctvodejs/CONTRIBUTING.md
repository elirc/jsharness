# Contributing

This repository deliberately makes the GitHub workflow visible. Small issues,
focused commits, and reviewable pull requests are part of the product quality.

## Issue-to-PR workflow

1. Pick or create an issue with testable acceptance criteria.
2. Create a branch named `type/short-description`, such as
   `feat/provider-interface` or `fix/event-parser`.
3. Write the smallest test that demonstrates the intended behavior.
4. Implement only enough scope to satisfy the issue.
5. Run `pnpm check` before committing.
6. Use a Conventional Commit, for example
   `feat(exec-events): add lifecycle event parser`.
7. Open a draft PR early and link it with `Closes #123`.
8. Respond to review in new commits; avoid hiding learning history with a force
   push while a junior engineer is following the PR.

## What good review looks like

Review behavior, boundaries, and tests before style. Ask questions that explain
the risk being considered. Prefer comments such as “What happens when a newer
runtime sends an event type this version does not know?” over unexplained
directives such as “change this.”

## Definition of done

- Acceptance criteria are checked off.
- Public behavior has tests and documentation.
- `pnpm check` passes locally.
- The PR explains what changed, why, impact, and verification.
- Follow-up work is captured in issues instead of hidden in review comments.

## Two Node versions in CI

The workflow contains two independent version choices:

- The major after `uses:`, such as `actions/setup-node@v7`, selects the action implementation. That
  action has its own embedded Node runtime and runner requirements.
- The `node-version: 22` input selects the Node runtime used by this repository's `pnpm` commands.

Updating an action to remove a runtime-deprecation warning should not silently change the
application's tested Node version. In a dependency-update PR, link the upstream action release and
state which of these two versions changed.
