# Stage 3B — Bounded finalization decision

Status: Implemented

## Goal

Turn Stage 3A snapshot inspection into a bounded post-execution finalization decision without yet mutating runner lifecycle or collecting Git evidence.

## Preconditions

Stage 3A is complete. Upstream execution has already been observed as `completed` by Stage 2D; upstream failure/cancel/input-wait paths do not enter result finalization.

## Implementation scope

Extend `src/runner/result-finalizer.ts` with a bounded finalization operation and create `src/runner/status-mapper.ts` as a pure decision layer. The finalizer may wait only for a missing authoritative `RESULT.json` within a small internal finalization window; it must not expose caller-controlled unbounded retry or runtime expansion. Once an artifact is present, Stage 3A inspection is authoritative: malformed or contract-invalid evidence is not silently repaired or replaced from chat/control-plane output.

The decision layer must keep evidence state distinct from runner persistence. Required semantic outcomes are:

- valid `completed` RESULT -> eligible for runner `completed`, subject to Stage 3C Git evidence checks;
- valid `blocked` RESULT -> terminal unsuccessful result evidence, not a verification failure and not GPT Repo completion; map toward runner `failed` with `result_found=true` once Stage 3C applies lifecycle state;
- missing evidence after the bounded finalization window -> `blocked_verification`;
- malformed, identity-mismatched, acceptance-misaligned, or otherwise invalid RESULT -> `blocked_verification`.

The pure mapper must never convert upstream execution failure into `blocked_verification`; Stage 2's existing `failed` state remains authoritative for execution failure.

## Tests

Cover immediate valid completion, delayed appearance inside the finalization window, missing evidence through window exhaustion, invalid evidence, valid blocked RESULT, bounded termination, no retry after a detected invalid artifact, and proof that the decision layer performs no status/event/Git writes.

## Acceptance gate

Given an upstream-completed run, the runner can reach one bounded finalization decision that distinguishes completion eligibility, agent-declared blocked work, and verification failure without mutating durable lifecycle state.

## Non-goals

No Git HEAD/worktree/path attribution, no runner status/event persistence, no entrypoint integration, no validation/review/commit, no restart-safe elapsed-time accounting, and no Stage 7 timeout/cancel behavior.
