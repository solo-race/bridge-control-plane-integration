# Stage 2D — Polling and terminal observation

Status: Implemented

## Goal

Progress the one bound upstream operation from submission through bounded polling and convert upstream execution state into conservative Stage 2 runner observations without performing Stage 3 result finalization.

## Preconditions

Stages 2A–2C are complete and the consumer owns one run with one identity-bound upstream operation.

## Implementation scope

Poll the exact operation returned by Stage 2C through the Stage 1 adapter. Honor bounded polling guidance and the run's local runtime limit sufficiently to prevent an unbounded development loop, while leaving restart-safe runtime accounting and deterministic timeout/cancel recovery to Stage 7.

Record bounded lifecycle progress through existing status and event stores. Upstream execution failure, abort, interruption, orphaning, or unrecoverable operation state may converge to an appropriate GPT Repo failure observation. Upstream `completed` is only an execution-terminal observation in this slice: it must not by itself establish a reviewable GPT Repo `completed` run, because strict `RESULT.json` verification belongs to Stage 3.

Waiting-for-approval and waiting-for-user-input states may be observed, but this slice must not invent answers or implement the interaction bridge planned for Stage 5. Unsupported interaction-dependent execution should remain conservatively blocked or awaiting later-stage handling.

## Tests

Cover queued/running progress, successful upstream terminal observation, upstream failure, malformed or mismatched status identity, bounded polling termination, and interaction-wait observations. Verify that upstream success alone does not create Stage 3 result-verification evidence or claim final GPT Repo completion.

## Acceptance gate

The consumer can follow exactly one submitted operation to a bounded execution-terminal observation and preserve enough runner lifecycle evidence for later inspection, while keeping successful finalization explicitly deferred to Stage 3.

## Non-goals

No `RESULT.json` parsing, no review evidence, no restart-safe operation recovery, no interaction answers, no automatic validation, no commit, and no multi-run scheduling.
