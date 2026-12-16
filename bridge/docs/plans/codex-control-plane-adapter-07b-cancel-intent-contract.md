# Stage 7B — Explicit cancel intent and stop reason

Status: Implemented

## Goal

Provide a concrete local cancellation input and durable stop intent.

## Preconditions

Stage 7A is complete. Inherit the [Stage 7 boundaries](codex-control-plane-adapter-07-timeout-cancel-recovery.md).

## Implementation steps

1. Add a narrowly scoped local runner CLI cancellation action identifying an approved repo/run. It records intent only; the consumer holding the run lease performs upstream interruption. Do not repurpose Ctrl+C/daemon shutdown as cancellation or add a public arbitrary runtime-control tool.

2. Define the smallest bounded run-scoped cancel artifact/store and private durable stop metadata needed for reason, request time, operation binding and delivery progress. Reuse repository policy/path rules and make repeated requests idempotent; publish only a bounded cancellation-pending diagnostic.

3. Handle unsubmitted queued work locally as canceled without submitting it. For bound queued work, determine the actual upstream cancellation capability in 7C rather than assuming an active-turn interrupt removes queue entries.

4. Define precedence: preserve already terminal local decisions; authoritative completion observed before a stop action uses existing finalization; otherwise persist the first timeout/cancel reason before sending. Once settled, late replies or repeated requests cannot reopen the run.

## Tests and evidence

Test queued cancel, repeated request, invalid repo/run, no binding, timeout/cancel ordering, terminal no-op, and cancel during awaiting input.

## Acceptance gate

A local operator can request cancellation of one authorized run; the request survives restart and does not affect another task.
