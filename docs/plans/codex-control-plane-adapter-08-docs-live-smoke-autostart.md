# Stage 8 — Documentation, live smoke, and Windows operation

Status: Planned

## Goal

Make the proven adapter operable on Windows with a real disposable-repository smoke and accurate setup/recovery instructions.

## Preconditions

Stages 1–7 have passed their gates. This stage validates actual runtime integration; missing external prerequisites leave live acceptance unproven.

## Architectural boundary

The operator runs the upstream worker and GPT Repo runner independently. Startup recipes must not give the runner worker-supervision authority. Runner completion is not the final qualitative product verdict.

## Stage sequence

1. [Stage 8A — Operator setup and prerequisites](codex-control-plane-adapter-08a-operator-setup-contract.md).
2. [Stage 8B — Disposable live-smoke harness](codex-control-plane-adapter-08b-disposable-live-smoke.md).
3. [Stage 8C — Live execution and restart evidence](codex-control-plane-adapter-08c-live-restart-evidence.md).
4. [Stage 8D — Inspectable Windows startup recipe](codex-control-plane-adapter-08d-windows-startup-recipe.md).
5. [Stage 8E — Documentation and operational closure](codex-control-plane-adapter-08e-documentation-closure.md).

Implement slices in order; each slice must meet its acceptance gate before the next begins. Each slice inherits this parent’s boundaries. The closure slice runs the relevant test, typecheck, lint and build gates and alone may mark the parent implemented. Planning changes are not implementation evidence.

## Stage-level acceptance gate

A fresh Windows operator can configure, start, inspect, stop and recover the system using the shipped documentation.

## Non-goals

No hosted service, automatic updater, upstream fork maintenance, automatic worker supervision, or Stage 9 concurrency.
