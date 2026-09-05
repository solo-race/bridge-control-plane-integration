# Stage 5B — Question artifact projection

Status: Implemented

## Goal

Project supported observations into the existing public interaction artifacts without confusing upstream execution turns with local question rounds.

## Preconditions

Stage 5A is complete. Start from `src/runner/pending-interaction-observation.ts`, `src/delegation/artifact-contracts.ts`, and `src/delegation/interaction-store.ts`.

## Implementation steps

1. Define the projection of supported user-input observations into `AgentTurnQuestionSchema` inside `AgentInteractionQuestionSchema`. Apply the existing limits of three questions, eight options per question, bounded text, and 32 local interaction rounds. Reject unrepresentable payloads with a bounded diagnostic; do not truncate questions/options or drop required answers. Reject secret-input requests before creating public artifacts.
2. Allocate a stable local interaction round, starting at one. Multiple interactions can occur in one upstream turn: preserve the upstream opaque `turnId` only in the private binding and never treat it as the local numeric `turn_index` used in artifact filenames. Persist the exact operation/thread/turn/interaction identity and local question-id to upstream question-id mapping privately in `runner.control-plane.json`. Define deterministic ordering for multiple pending interactions and expose one supported interaction at a time; do not merge unrelated reply targets.
3. Keep public question/reply schemas unchanged unless a demonstrated requirement needs an explicit contract change. Upstream identifiers and source type belong in the private binding, not new fields in the strict public question schema. Reuse the interaction store's existing question SHA-256 for stale-reply binding; do not add a second question fingerprint or reply hash.
4. Under the Stage 4 run lease, persist the projection intent with a stable creation timestamp, write the question through the store, and then publish session/status/event evidence for `awaiting_input`. Recovery must reuse the same timestamp and content because question writes are exclusive. Advance runtime accounting at the state boundary without implementing Stage 7 timeout policy.

## Tests

Cover repeated projection, two interactions in one upstream turn, multiple questions/options, local round exhaustion, oversized payloads, secret questions, approval exclusion, and crashes between binding, question, session, status, and event writes.

## Acceptance gate

One supported upstream interaction maps to one immutable public question artifact and a private exact answer target. `awaiting_input` never advertises a missing question/binding; repeat projection converges without changing the question hash.

## Non-goals

No answer submission, approval handling, new fingerprint system, or general chat bridge.
