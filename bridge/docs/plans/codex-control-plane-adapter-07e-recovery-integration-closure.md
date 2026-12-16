# Stage 7E — Recovery integration and closure

Status: Implemented

## Goal

Prove runtime, cancellation and recovery as one daemon lifecycle.

## Preconditions

Stage 7D is complete. Inherit the [Stage 7 boundaries](codex-control-plane-adapter-07-timeout-cancel-recovery.md).

## Implementation steps

1. Combine injected-clock and fake-upstream tests across running, queued and awaiting-input states, with process-equivalent restarts at every stop persistence boundary.

2. Verify Stage 3 finalization and Stage 4 terminal immutability for completion racing with stop, and Stage 5 stale-reply handling after cancellation.

3. Run relevant runtime-reader, consumer, interaction and status regression tests plus typecheck, lint and build. Update canonical cancellation and recovery behavior only after implementation.

4. Mark 7A–7E and the parent implemented only when all confirmed and uncertain outcomes are covered.

## Tests and evidence

Include bounded shutdown, upstream outage during timeout, duplicate request suppression and retained evidence for possibly live operations.

## Acceptance gate

Budgets survive restart; timeout, explicit cancel and outages produce the documented lifecycle without duplicate Codex execution.
