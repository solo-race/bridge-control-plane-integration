# Stage 7C — Bounded interruption and reconciliation

Status: Implemented

## Goal

Convert a persisted stop intent into an evidence-based terminal outcome.

## Preconditions

Stage 7B is complete. Inherit the [Stage 7 boundaries](codex-control-plane-adapter-07-timeout-cancel-recovery.md).

## Implementation steps

1. Verify the local upstream interrupt request/response contract, including operation/thread/turn targeting, queued operations, duplicate requests and lost acknowledgement. Extend the adapter only for confirmed upstream capabilities.

2. Persist stop intent before sending and acknowledgement/observation progress afterward. Reconcile the exact bound operation across restart; retry only where the upstream contract proves it safe. Do not claim exactly-once interrupt transport from a local marker.

3. After interrupt acknowledgement poll the same operation for terminal evidence. Map a confirmed stop to `timed_out` or `canceled` according to the persisted reason; acknowledgement alone is not termination.

4. If queued cancellation is unsupported or stop confirmation remains uncertain at the bounded recovery deadline, publish an explicit unresolved diagnostic and use the documented terminal mapping from 7D. Preserve the binding and possible-live-work evidence; prevent automatic replacement work against that repository until operator reconciliation.

5. Handle replies arriving during stop and completion/interrupt ordering through the same lease-owned decision path; do not consume new answers once a stop intent has won.

## Tests and evidence

Test successful/failed interrupt, queued/awaiting-input target, lost ACK, crash after intent/ACK, late reply, completion before stop, and unknown execution state.

## Acceptance gate

No stop path interrupts an unrelated turn or falsely presents uncertain upstream execution as confirmed termination.
