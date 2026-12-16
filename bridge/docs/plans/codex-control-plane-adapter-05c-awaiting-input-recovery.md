# Stage 5C — Awaiting-input recovery

Status: Implemented

## Goal

Recover interaction projection and waiting state across restart without duplicate questions or unintended execution progress.

## Preconditions

Stage 5B is complete. Reuse the Stage 4 lease, durable operation binding, and terminal-state rules.

## Implementation steps

1. Reconcile a durable projection intent, immutable question artifact, session, status, and lifecycle events after each partial-write window. Reuse persisted local round, question ids, and timestamp. Never overwrite an existing question with changed content.
2. Reobserve the exact upstream operation and pending interaction. Repeated observations preserve the existing question; a different interaction receives a new local round only after the previous interaction has been reconciled.
3. Treat absence from a pending list as insufficient proof of consumption. Distinguish upstream execution progress, terminal completion/failure, expired/withdrawn interaction, and unavailable observation. Use bounded diagnostics when evidence is inconclusive; do not mark a reply consumed or invent an answer.
4. Route authoritative terminal operation evidence through Stage 3/4 finalization even while locally awaiting input. A late reply must not reopen terminal work. Leave unanswered or unsupported interactions recoverable without busy polling.

## Tests

Cover restart after each projection write, repeated scans, disappeared/changed interaction, terminal upstream state while waiting, late reply, and temporary observation failure.

## Acceptance gate

Restart converges to one coherent question/binding/state or an explicit unresolved diagnostic. Terminal verification remains authoritative.

## Non-goals

No answer submission, waiting timeout, cancellation decision, or new upstream interaction.
