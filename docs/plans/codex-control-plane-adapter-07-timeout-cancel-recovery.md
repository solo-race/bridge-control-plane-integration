# Stage 7 — Timeout, cancellation, and degraded recovery

Status: Planned

## Goal

Define deterministic behavior when active execution exceeds its Delegation runtime budget, the user cancels work, the upstream worker becomes unavailable, or the control-plane client encounters recoverable infrastructure failures.

## Implementation scope

Use the existing Delegation runtime-budget helpers and persisted session timing so process restarts cannot reset the requested `max_runtime_ms`. Distinguish active runtime from time spent waiting for human input where the existing contract requires it. When the effective budget is exhausted, issue one bounded upstream interrupt for the bound active turn and converge the GPT Repo run to `timed_out` only after terminal evidence or a bounded uncertainty path.

Add controlled cancellation handling for a locally requested cancel signal if the runner process exposes one; do not add a broad arbitrary control tool merely for this stage. Map user cancellation to `canceled`. Treat stale worker health, SQLite busy, client reconnect, and operation-row staleness according to upstream `nextRecommendedAction` or guidance: poll or retry the same stable request identity; never create replacement work while an operation is active or recoverable.

Infrastructure degradation should normally keep a run claimed, queued, or running with warnings until bounded recovery policy is exhausted. Use `failed` only when execution is terminally failed or identity/recovery confidence is lost.

## Tests

Cover budget exhaustion, restart during budget accounting, timeout while awaiting user input, interrupt success/failure, upstream state-busy retry, stale worker, lost MCP client, orphan/unknown terminal states, and duplicate-retry prevention.

## Acceptance gate

Every timeout, cancel, and degraded-runtime path converges to a documented GPT Repo lifecycle state without duplicate Codex execution or silent scope expansion.

## Non-goals

No upstream database repair, no automatic diagnostic repair actions, no force termination of unrelated Codex turns, and no Windows service installation.
