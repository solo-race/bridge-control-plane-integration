# Stage 6 — Multi-repository runner daemon

Status: Implemented

## Goal

Discover and progress approved Delegation v3 runs through a bounded long-running local consumer, preserving the proven single-run ownership and recovery flow.

## Preconditions

Stage 5 has passed its full gate. Stage 4 recovery and Stage 3 verification remain authoritative.

## Architectural boundary

Keep orchestration in `src/runner/*`; public MCP handlers only expose existing bounded lifecycle evidence. The upstream worker owns execution slots and resource arbitration. This stage uses conservative broad project write locks and does not enable Stage 9 concurrent admission. Daemon stop is not task cancellation.

## Stage sequence

1. [Stage 6A — Validated configuration and daemon entrypoint](codex-control-plane-adapter-06a-configuration-entrypoint.md).
2. [Stage 6B — Bounded discovery and recovery selection](codex-control-plane-adapter-06b-discovery-recovery-selection.md).
3. [Stage 6C — Consumer loop and shutdown lifecycle](codex-control-plane-adapter-06c-consumer-loop-lifecycle.md).
4. [Stage 6D — Per-repository supervisor evidence](codex-control-plane-adapter-06d-supervisor-observability.md).
5. [Stage 6E — Daemon integration and closure](codex-control-plane-adapter-06e-daemon-integration-closure.md).

Implement slices in order; each slice must meet its acceptance gate before the next begins. Each slice inherits this parent’s boundaries. The closure slice runs the relevant test, typecheck, lint and build gates and alone may mark the parent implemented. Planning changes are not implementation evidence.

## Stage-level acceptance gate

Starting the configured daemon progresses approved runs across repositories and reports bounded truthful supervisor state.

## Non-goals

No resource-key optimization, OpenCode runner, timeout/cancel redesign, automatic worker startup, or service installation.
