# Stage 4A — Runner lease store and stale-owner recovery

Status: Implemented

## Goal

Replace the Stage 2 one-shot `runner.lock.json` ownership check with a restart-safe lease abstraction so one live local consumer owns a run, a cleanly exiting consumer can release ownership, and a crashed owner can be replaced only after its lease is provably stale.

## Preconditions

Stages 1–3 are implemented. Stage 2B already writes `AgentRunnerLockSchema` with owner id, lease token, PID/hostname metadata, and timestamps, and `runner.lock.json.replace` is already reserved as a private control artifact.

## Implementation scope

Move lock persistence out of `src/runner/delegation-consumer.ts` into a Delegation control-artifact store, preferably `src/delegation/runner-lock-store.ts`. Preserve `AgentRunnerLockSchema`; do not create a parallel lock schema merely for Stage 4. Lease duration and refresh cadence must be bounded implementation-owned constants rather than arbitrary caller configuration.

Initial acquisition remains exclusive and symlink-safe. Refresh is allowed only to the current repo/run/owner/lease-token holder and updates only bounded ownership metadata. PID and hostname are diagnostic metadata, not proof that another process is dead. Staleness is determined from the validated lease timestamp and the fixed stale threshold.

Stale replacement must be race-safe. Use the reserved `runner.lock.json.replace` path as a private replacement artifact, re-check the observed lock before takeover, and fail closed if its token/timestamp/identity changed while replacement was being prepared. Never steal a non-stale lease. Graceful release must also be token-bound so one process cannot remove another owner's lease; a crash relies on expiry rather than unsafe cleanup.

This slice establishes ownership primitives only. It does not decide whether a `claimed`, `running`, or `awaiting_input` run should resume.

## Tests

Cover first acquisition, live-owner rejection, token-bound refresh, refresh by wrong token, stale determination, safe stale replacement, two contenders racing for one stale lock, original-lock change during replacement, malformed/unsafe/symlink artifacts, ownership-checked release, clean release followed by immediate reacquire, and crash-style non-release followed by reacquire only after the stale threshold. Prove PID/hostname values alone never authorize takeover.

## Acceptance gate

For one run, at most one non-stale lease can be held at a time; the holder can refresh/release only its own lease, and a stale owner can be replaced without a race permitting two valid owners. Existing lock artifacts remain private control data.

## Non-goals

No control-plane binding, no submit/resubmit, no runner status recovery, no polling, no interaction handling, no finalization recovery, and no daemon-wide lease scheduling.
