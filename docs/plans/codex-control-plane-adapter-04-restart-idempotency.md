# Stage 4 — Restart recovery and idempotency

Status: Implemented

## Goal

Make consumer crashes, clean process restarts, MCP reconnects, lost submit acknowledgements, and partial local persistence safe for one explicit Delegation v3 run. Restarting the local runner must converge on the same logical upstream Codex operation and the same GPT Repo terminal evidence rather than creating a second turn or silently rewriting a terminal decision.

## Architectural boundary

GPT Repo MCP remains authoritative for repository approval, Delegation identity, runner lifecycle, RESULT/Git verification, and final review. The external control plane remains authoritative for Codex operation identity and execution state. Stage 4 may persist only the minimum private control metadata required to resume that relationship; it must not persist model output, prompts, environment dumps, credentials, or raw upstream logs.

Recovery is conservative. A live lease is never stolen. A terminal GPT Repo status is never resubmitted or re-finalized. `awaiting_input` may retain a recoverable upstream binding, but Stage 4 does not answer or advance the interaction; Stage 5 owns that round trip. Stage 7 continues to own timeout/cancel policy and deterministic runtime-budget recovery.

## Live-smoke evidence shaping this stage

The Stage 1–3 live exercise produced the restart cases Stage 4 must handle. Several pre-submit failures left real runs in `claimed`, proving that an exclusive file created once is not sufficient ownership after process exit. A later run reached a real Codex operation and stopped at `awaiting_input`, proving that upstream operation identity must survive the local process even though interaction handling remains deferred. Another run reached upstream `completed` but correctly ended `blocked_verification` because RESULT was missing; that terminal verification decision must remain terminal after restart. The final smoke completed with a real RESULT and clean Git evidence, confirming the normal recovery target: one bound operation -> upstream completion -> Stage 3 finalization -> GPT Repo terminal state.

## Stage sequence

Stage 4 is implemented in five ordered slices:

1. [Stage 4A — Runner lease store and stale-owner recovery](codex-control-plane-adapter-04a-runner-lease-recovery.md): replace the one-shot Stage 2 lock helper with a token-bound renewable lease that supports safe stale replacement and ownership-checked release.
2. [Stage 4B — Durable control-plane binding](codex-control-plane-adapter-04b-durable-control-plane-binding.md): persist the stable client request identity and bounded upstream operation binding in a private run artifact, while reusing the existing attempt checkpoint rather than inventing a second attempt model.
3. [Stage 4C — Idempotent submission reconciliation](codex-control-plane-adapter-04c-idempotent-submission-reconciliation.md): recover `claimed`/`running` submission windows, resubmit only with the identical stable client request id when acknowledgement is ambiguous, and converge local running state without duplicate `started` evidence.
4. [Stage 4D — Polling and finalization recovery](codex-control-plane-adapter-04d-poll-finalization-recovery.md): resume the exact persisted operation through polling and Stage 3 finalization, repair partial local terminal evidence conservatively, and never reopen an already terminal GPT Repo decision.
5. [Stage 4E — Restart-aware single-run integration and closure](codex-control-plane-adapter-04e-restart-integration-closure.md): integrate lease, binding, reconciliation, polling, and finalization recovery into the existing explicit single-run entrypoint and prove the crash-window matrix end to end.

Each slice must close before the next begins. Stage 4E alone may mark this parent plan `Implemented` after the full acceptance gate passes.

## Stage-level acceptance gate

Repeated start/stop cycles and injected crashes before submit, across an ambiguous submit acknowledgement, after durable operation binding, during polling, after upstream completion, and during terminal persistence converge on one logical upstream operation per Delegation run. Live leases cannot be stolen; stale leases can be replaced only through the bounded lease protocol. Private control artifacts remain inaccessible through generic repository-read/Git-review workflows. Existing `awaiting_input` remains interaction-neutral, and existing terminal `completed`, `failed`, `blocked_verification`, `canceled`, or other terminal states are never resubmitted or retroactively changed by recovery.

## Non-goals

No multi-repo daemon scan, no interaction answer/approval bridge, no timeout/cancel redesign, no upstream worker supervision, no service installation, no automatic validation/review/commit, and no attempt to repair or mutate the upstream SQLite database directly.
