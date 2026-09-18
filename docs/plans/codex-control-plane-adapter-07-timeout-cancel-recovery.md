# Stage 7 — Timeout, cancellation, and degraded recovery

Status: Implemented

## Goal

Make runtime exhaustion, explicit cancellation and infrastructure degradation converge without resetting budgets or duplicating execution.

## Preconditions

Stage 6 is complete; the daemon already resumes Stage 4/5 bindings.

## Architectural boundary

GPT Repo owns its lifecycle decisions; upstream owns execution state. A local timeout or cancellation request is not proof that upstream work has stopped. Do not run upstream repair guidance as commands or mutate its database.

## Stage sequence

1. [Stage 7A — Durable runtime accounting](codex-control-plane-adapter-07a-runtime-accounting.md).
2. [Stage 7B — Explicit cancel intent and stop reason](codex-control-plane-adapter-07b-cancel-intent-contract.md).
3. [Stage 7C — Bounded interruption and reconciliation](codex-control-plane-adapter-07c-interrupt-reconciliation.md).
4. [Stage 7D — Bounded degraded recovery policy](codex-control-plane-adapter-07d-degraded-recovery-policy.md).
5. [Stage 7E — Recovery integration and closure](codex-control-plane-adapter-07e-recovery-integration-closure.md).

Implement slices in order; each slice must meet its acceptance gate before the next begins. Each slice inherits this parent’s boundaries. The closure slice runs the relevant test, typecheck, lint and build gates and alone may mark the parent implemented. Planning changes are not implementation evidence.

## Stage-level acceptance gate

Budgets survive restart; timeout, explicit cancel and outages produce the documented lifecycle without duplicate Codex execution.

## Non-goals

No upstream database repair, process killing of unrelated turns, automatic diagnostic repair, or Windows service installation.
