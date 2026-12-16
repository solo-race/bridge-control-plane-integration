# Stage 9 — Resource keys and bounded concurrency

Status: Planned

## Goal

Allow concurrent work only when both upstream lock arbitration and GPT Repo evidence isolation are proven.

## Preconditions

Stages 1–8 are stable in real use. Same-operation recovery, interaction handling, timeout/cancel and real review must already pass.

## Architectural boundary

Resource keys are scheduling metadata, never authorization. Upstream remains the sole runtime scheduler. Disjoint writable paths alone do not prove isolated Git baseline, validation, RESULT or review evidence.

## Stage sequence

1. [Stage 9A — Effective scope and upstream lock contract](codex-control-plane-adapter-09a-scope-lock-contract.md).
2. [Stage 9B — Git and review evidence isolation](codex-control-plane-adapter-09b-git-evidence-isolation.md).
3. [Stage 9C — Resource-key derivation and submission binding](codex-control-plane-adapter-09c-resource-key-submission.md).
4. [Stage 9D — Bounded multi-run consumer and recovery](codex-control-plane-adapter-09d-bounded-multi-run-consumer.md).
5. [Stage 9E — Concurrency proof and closure](codex-control-plane-adapter-09e-concurrency-integration-closure.md).

Implement slices in order; each slice must meet its acceptance gate before the next begins. Each slice inherits this parent’s boundaries. The closure slice runs the relevant test, typecheck, lint and build gates and alone may mark the parent implemented. Planning changes are not implementation evidence.

## Stage-level acceptance gate

Concurrency improves measured throughput for the proven isolated scope while preserving authorization and evidence guarantees.

## Non-goals

No speculative parallelism, second scheduler, model-cost optimizer, OMP orchestration, automatic task decomposition, worktree integration or auto-commit/push.
