# Stage 4D — Polling and finalization recovery

Status: Implemented

## Goal

Resume one already-bound Codex operation after process restart and converge Stage 2 polling plus Stage 3 finalization without duplicating upstream work, duplicating lifecycle evidence, or reopening an already terminal GPT Repo decision.

## Preconditions

Stages 4A–4C are complete. One live lease owner can load a durable exact operation binding and reconcile local submission state. Stage 3 finalization remains the sole authority for RESULT/Git verification.

## Implementation scope

For local `running`, reconnect the Stage 1 adapter and query the exact persisted operation id. The persisted last external status is a recovery hint/cache only; current upstream operation state remains authoritative while the GPT Repo run is nonterminal. Continue the existing bounded polling behavior without resetting the run's original start time or inventing a new runtime budget. Stage 7 still owns timeout/cancel policy.

Persist only bounded observation/checkpoint metadata needed for recovery. Make `control_plane_status=completed` observation restart-convergent so a crash does not append the same completion observation repeatedly. When upstream is completed and local runner status is still `running`, re-enter the existing Stage 3 RESULT/Git finalization path rather than synthesizing completion from upstream data.

Close Stage 3's partial-persistence crash window. If the process dies before terminal status is written, recompute/reapply the authoritative Stage 3 decision from the run-bound RESULT/current Git evidence. If a valid terminal status was already written but one or more corresponding bounded terminal events were not appended, recovery may reconcile only the missing events after validating status/run binding; it must not rewrite the terminal decision or duplicate events already present.

Terminal status is a hard boundary. `completed`, `failed`, `blocked_verification`, `canceled`, `timed_out`, `blocked_policy`, and `committed` are never resubmitted, repolled, or re-finalized. In particular, a Stage 3 `blocked_verification` caused by missing/invalid evidence remains terminal even if a RESULT appears later; restart recovery must not retroactively turn it into `completed`.

`awaiting_input` also remains paused. The durable binding may be preserved for Stage 5, but Stage 4 does not answer, approve, or start a new turn.

## Tests

Inject restart during polling, after upstream reaches completed but before the completion observation is persisted, after completion observation but before RESULT finalization, after finalization decision but before terminal status, after terminal status but before the first terminal event, and between terminal events. Prove one completion observation/result-detected/terminal event set after convergence, no duplicate events across repeated restarts, and unchanged terminal status/revision after convergence. Cover completed, valid agent-blocked -> failed, missing/invalid RESULT -> blocked_verification, Git verification failure, upstream execution failure, and `awaiting_input` preservation. Add a regression that a late RESULT cannot heal an already terminal missing-result `blocked_verification` run.

## Acceptance gate

A restart at any polling/finalization persistence boundary converges to the same Stage 3 terminal meaning that uninterrupted execution would have produced, without another Codex turn and without reopening terminal evidence decisions.

## Non-goals

No interaction bridge, no validation/review attestation, no stage/commit, no deterministic timeout/cancel recovery, no multi-repo scheduling, and no upstream database repair.
