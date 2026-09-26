# Stage 2B — Exclusive claim and lifecycle initialization

Status: Implemented

## Goal

Add the smallest safe single-run ownership boundary so two local consumers cannot intentionally progress the same eligible run at the same time, and initialize the existing bounded runner lifecycle artifacts for the selected run.

## Preconditions

Stage 2A is complete and supplies an eligible run whose repository root and Delegation identity have already been validated.

## Implementation scope

Extend the Stage 2 consumer with a minimal exclusive claim appropriate to single-run development. Claim acquisition must fail closed when ownership is already present or ambiguous. The implementation may use the existing runner lock artifact contract, but Stage 2B must remain intentionally simpler than the restart-safe lease system planned for Stage 4: no stale-owner replacement, lease renewal protocol, crash recovery guarantee, or lock stealing is introduced here.

After a claim is acquired, initialize bounded lifecycle state using the existing Delegation stores and schemas. Runner status and events must preserve repository/run identity, `codex_app_server` runner identity, authoritative prompt/result paths, and review requirement. This slice must not change the Delegation task, render a new prompt, or start the control plane.

## Tests

Cover successful first claim, concurrent or duplicate claim rejection, claim/state identity binding, lifecycle initialization, and refusal to claim an already terminal run. Verify that no external process is started and that failure does not broaden or rewrite task artifacts.

## Acceptance gate

One eligible run can transition into a uniquely owned, bounded local runner state exactly once for the active development process, while a second consumer fails closed. The resulting artifacts remain compatible with existing `repo_agent_runs` inspection and reserve restart-safe lease semantics for Stage 4.

## Non-goals

No stale-lock replacement, no heartbeat lease renewal, no restart recovery, no control-plane submission, no polling, no user interaction, and no final result verification.
