# Stage 7A — Durable runtime accounting

Status: Implemented

## Goal

Define restart-stable budget accounting using existing session and attempt contracts.

## Preconditions

Stage 6 is complete; the daemon already resumes Stage 4/5 bindings. Inherit the [Stage 7 boundaries](codex-control-plane-adapter-07-timeout-cancel-recovery.md).

## Implementation steps

1. Trace `src/delegation/runtime-budget.ts`, the runtime reader, and session/attempt persistence. Specify which queued, active, waiting-input and disconnected intervals count under the existing Delegation contract; use the same calculation for daemon and public status.

2. Checkpoint accumulated active runtime at running/waiting/terminal transitions and bounded active intervals. Preserve the original `max_runtime_ms`; restarting or retrying must not grant a fresh budget.

3. Reconcile an in-flight attempt after crash without double-counting previously persisted elapsed time. Define conservative treatment of unknown offline elapsed time and clock changes without inventing a second attempt model.

4. Cover zero remaining budget before submission separately from a bound operation already executing. Export the exhausted decision to the stop flow; do not interrupt in the accounting helper.

## Tests and evidence

Use an injected clock for repeated pauses/resumes, in-flight restart, offline interval, clock movement and exhaustion before submit.

## Acceptance gate

Public and daemon remaining runtime agree; restarts never reset or double-charge the persisted budget.
