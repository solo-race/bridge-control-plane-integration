# Stage 4C — Idempotent submission reconciliation

Status: Implemented

## Goal

Make the submission boundary restart-safe: after acquiring a valid lease, a process must be able to distinguish or safely reconcile pre-submit, ambiguous-acknowledgement, bound-operation, and locally-running states without creating a second Codex turn.

## Preconditions

Stages 4A and 4B are complete. The selected Delegation v3 run, runner status, lease, control-plane binding, and attempt checkpoint can be loaded through safe identity-bound stores. The upstream control plane's stable `client_request_id` idempotency contract remains authoritative for duplicate `start_chat` submissions.

## Implementation scope

Introduce one bounded recovery/reconciliation path in the single-run consumer rather than adding a second runner implementation. Persist the stable client request identity and an `in_flight` start attempt before the external submit call. On successful acknowledgement, persist the returned exact operation binding before relying on local `running` state; then settle the start attempt. This ordering must make every crash window recoverable.

Recovery after lease acquisition follows the existing runner state conservatively:

- `pending`/no active state may enter the normal claim path;
- `claimed` with no operation id, including a process that died before submit or lost the submit acknowledgement, may repeat preflight and submit only with the identical stable client request id;
- `claimed` with a durable operation id verifies that exact operation and converges to local `running` without another submit;
- `running` resumes from the durable binding; if the operation id is absent because the acknowledgement/binding window was interrupted, recover it by repeating the same idempotent submit identity rather than minting a new client request id;
- `awaiting_input` may recover/validate its existing operation binding but must remain paused for Stage 5;
- terminal GPT Repo states are not eligible for submission recovery.

Every returned/recovered operation must still satisfy the Stage 1 identity checks for client request id, operation type, operation id, and bounded project identity. Do not use chat output as an identity source.

Make the local `claimed -> running` transition restart-convergent. A crash between status/event writes may repair missing bounded `started` evidence, but recovery must not append duplicate `started` events or increment lifecycle revisions merely because the same state was observed again.

## Tests

Inject failure before submit, after the external submit reaches upstream but before local acknowledgement handling, after acknowledgement but before operation binding write, after binding write but before running status, and between running status and `started` event. For every case, restart with a new consumer/lease owner and prove the stable client request id is unchanged and the fake upstream records one logical operation. Cover `claimed`/`running` recovery with legacy pre-Stage-4 missing binding, exact operation identity mismatch, malformed binding/attempt state, `awaiting_input` preservation, terminal-state rejection, and no duplicate `started` evidence.

## Acceptance gate

All submission crash windows converge on one identity-bound upstream `start_chat` operation and one local running transition. A restart never chooses a fresh client request id to escape ambiguity, and terminal or interaction-wait states are not accidentally restarted as new work.

## Non-goals

No long polling recovery, no interaction answer/approval, no RESULT/Git finalization, no timeout/cancel policy, no worker supervision, and no daemon scan.
