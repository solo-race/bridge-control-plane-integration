# Stage 4B — Durable control-plane binding

Status: Implemented

## Goal

Persist the minimum private control-plane identity needed to recover one Delegation run after the local consumer process disappears, without making upstream runtime metadata part of the public Delegation result or Git evidence surface.

## Preconditions

Stage 4A is complete. Stage 1 already provides stable `client_request_id=gpt-repo:<repo_id>:<run_id>` and strict operation identity checks. Stage 2 currently keeps operation binding only in memory. Existing `DelegationAttemptStore` and `runner.attempt.json` already provide a private `start|resume` / `in_flight|settled` checkpoint and should be reused where applicable.

## Implementation scope

Create a private `runner.control-plane.json` store, preferably `src/delegation/control-plane-state-store.ts`, and expose its run-relative path through the existing run-path boundary. Define one bounded schema for the persisted binding. At minimum bind schema version, repo id, run id, provider/runner, stable client request id, `start_chat` operation type, nullable upstream operation id, bounded project identity when available, last observed external status when available, and created/updated timestamps. Optional upstream thread/turn/pending-interaction identifiers may be retained only when they are bounded identifiers needed by later stages.

Do not persist PROMPT contents, RESULT contents, model messages, command output, environment variables, credentials, approval text, or raw logs. All reads/writes must use the safe run-artifact boundary and exact repo/run identity validation.

Add `runner.control-plane.json` and its temporary write forms to internal Delegation control-artifact exclusions so generic repository reading, Git change attribution, review evidence, and user-visible changed-path calculations do not treat it as task output.

Use the existing `DelegationAttemptStore` rather than duplicating attempt semantics. Stage 4 may use turn index 0 to checkpoint initial `start` submission/recovery intent, but this slice does not yet perform submission or recovery decisions.

## Tests

Cover missing/read/write/update binding, exact repo/run/provider/client-request identity, nullable then populated operation id, malformed/oversized/unsafe artifact rejection, atomic safe writes, bounded optional identifiers/status, and proof that secrets/prompt/output fields are not representable in the schema. Extend control-artifact/ignore tests so the new binding and temporary forms are private while `PROMPT.md`, `RESULT.json`, runner status, and public question artifacts keep their existing visibility semantics.

## Acceptance gate

A process can persist and later reload one identity-bound, bounded control-plane binding for a run without exposing runtime-private metadata through normal repository/Git evidence paths. Existing attempt checkpoint semantics remain the only attempt journal.

## Non-goals

No lease takeover decision, no submit/resubmit, no upstream status call, no lifecycle mutation, no polling, no interaction round trip, and no finalization recovery.
