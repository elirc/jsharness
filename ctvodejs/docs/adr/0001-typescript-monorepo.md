# ADR 0001: TypeScript monorepo with contract-first packages

- Status: Accepted
- Date: 2026-07-21

## Context

VTCode is a Rust workspace with independently meaningful crates. A direct
file-by-file translation would preserve incidental implementation details while
losing the boundaries that make the runtime understandable.

## Decision

Use a pnpm workspace on Node.js 22 with strict TypeScript. End-user processes
live under `apps/`; reusable contracts and services live under `packages/`.
Port authoritative boundaries before their consumers, beginning with runtime
events. Prefer discriminated unions and runtime parsers at untrusted JSON
boundaries.

## Consequences

- Packages can be tested and published independently.
- TypeScript types alone are not trusted at I/O boundaries; parsing is required.
- Rust `u64` values are represented as non-negative JavaScript safe integers.
  The parser rejects larger values instead of silently losing precision.
- Some Rust crate boundaries may merge when JavaScript has no equivalent need,
  but contract ownership remains explicit.
