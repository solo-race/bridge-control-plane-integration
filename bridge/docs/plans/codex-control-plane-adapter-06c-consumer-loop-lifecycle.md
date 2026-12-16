# Stage 6C — Consumer loop and shutdown lifecycle

Status: Implemented

## Goal

Compose bounded scan/resume iterations without creating another execution scheduler.

## Preconditions

Stage 6B is complete. Inherit the [Stage 6 boundaries](codex-control-plane-adapter-06-multi-repo-daemon.md).

## Implementation steps

1. Reuse the Stage 4/5 start-or-resume flow for claim, submit reconciliation, polling, answer consumption, and finalization. Add only the bounded return/cancellation points needed by the daemon; do not duplicate those state machines.

2. Before Stage 9 admit one new logical operation at a time per daemon and retain broad upstream locking. A parked awaiting-input run retains that admission until reconciled; scanning and heartbeat continue. Existing recoverable bindings are still inspected in bounded passes, without replacement submissions.

3. Separate daemon liveness from an individual poll wait: refresh owned leases and supervisor heartbeat on time, honor bounded upstream polling recommendations, and avoid tight retries for no-work or unavailable upstream.

4. On clean stop cease new admission, reach a bounded persistence point, preserve all bindings and pending interactions, close owned MCP clients, and release only owned leases. Do not interrupt a Codex task or stop the central worker merely because the daemon exits.

## Tests and evidence

Test waiting-input/no-work responsiveness, degraded health, competing consumers for one run, lease loss, stop during submit/poll/projection, and restart.

## Acceptance gate

Start/stop cycles converge on existing operations with no duplicate turns; shutdown and heartbeat remain responsive.
