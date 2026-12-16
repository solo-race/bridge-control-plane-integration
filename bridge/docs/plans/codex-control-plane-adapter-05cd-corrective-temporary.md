# Stage 5C/5D corrective — temporary implementation plan

Status: Completed

## Purpose

Apply only the semantic corrections found in the post-implementation review of Stage 5C awaiting-input recovery and Stage 5D answer consumption. This file is the hard scope boundary for the corrective pass; no Stage 5E/5F work, daemon work, package/lockfile cleanup, or unrelated refactor is authorized.

Baseline: `feature-plane-runner` at `8c8a0a6abc10fe339072a79c1ecea804c569fdcf`. The pre-existing unstaged `package-lock.json` change is unrelated and must remain untouched.

## Authorized corrections

### C1 — Bind answered evidence to the exact local reply

A resolved upstream interaction with `status=answered` is not sufficient proof that the current local reply caused that answer. For supported `user_input`, canonicalize the expected upstream response from the already validated local reply mapping and accept answered evidence only when the upstream response is visible, unredacted, and exactly matches the expected answers. A different answer is a bounded conflicting-answer error; redacted/missing/unverifiable response remains unresolved and must not set the local consumed marker.

The direct `codex_answer_pending_interaction` acknowledgement must be checked by the same exact-response rule before delivery is acknowledged.

### C2 — Match the real upstream answer acknowledgement contract

`codex_answer_pending_interaction` in the local upstream implementation returns the answer acknowledgement object (`ok`, `answered`, `interaction`, `response`, `responseRedacted`), not the generic worker command acknowledgement. Remove the command-ack fallback from the adapter answer path and update its fake/contract test to model the real response. Do not alter interrupt/other command acknowledgement handling.

### C3 — Do not treat operation regressions as execution resume

While the local run is `awaiting_input`, only execution statuses that constitute actual post-wait execution evidence may restore local `running`: `started`, `running`, `first_message_received`. `queued`, `starting_*`, and `accepted` are not authoritative resume evidence after an established wait and must fail closed with a bounded recovery diagnostic without rewriting waiting state.

### C4 — Close the resume-evidence crash window

Recovery of the next interaction must not depend on an unnecessary conjunction of `thread_resumed` plus a separately persisted `last_external_status`. If local durable state already proves the prior wait was authoritatively reconciled (`running` plus the prior round's `thread_resumed` evidence), a crash before the observation cache write must still allow later next-round reconciliation. Preserve exact binding/round checks and do not use a local reply alone as resume evidence.

### C5 — Classify authoritative resolved-interaction states

When the exact projected interaction disappears from the pending list while the operation still reports `waiting_for_user_input`, do not infer consumption. Query only the bounded upstream statuses needed to determine whether that exact interaction is authoritatively `answered`, `expired`, `auto_declined`, `failed`, or `orphaned_after_app_server_exit`. `answered` is usable only through C1 exact-response verification. Other resolved states produce explicit bounded diagnostics and do not mark the reply consumed or advance a round. If no authoritative resolved evidence exists, preserve the existing `projection_binding_missing`/unresolved behavior.

### C6 — Reconcile unfinished local answer delivery before 5C projection recovery

On restart, an `awaiting_input` run that still has current-round reply/delivery work must enter Stage 5D answer reconciliation before Stage 5C attempts to interpret a missing/replaced pending interaction. This ordering is required when an upstream answer was applied but its acknowledgement was lost: the exact answered response must be compared with the local reply and the durable delivery/session evidence repaired before projecting a next interaction. A consumed prior round that is already reflected in the current session must not force this pre-pass.

### C7 — Remove obsolete command-ack semantics from the answer-response compatibility name

The adapter now accepts only the real `ControlPlaneAnswerAcknowledgement` contract. `ControlPlaneAnswerResponse` must not continue advertising the removed command-ack fallback. Because it is an exported name, retain it only as an exact alias of `ControlPlaneAnswerAcknowledgement`; do not retain or reintroduce any command-ack union semantics.

## Hard scope

Only these files may be modified by this corrective pass:

- `docs/plans/codex-control-plane-adapter-05cd-corrective-temporary.md`
- `src/runner/control-plane-contracts.ts`
- `src/runner/codex-control-plane-adapter.ts`
- `src/runner/delegation-consumer.ts`
- `tests/codex-control-plane-adapter.test.ts`
- `tests/delegation-consumer-answer-consumption.test.ts`
- `tests/delegation-consumer-question-projection.test.ts`
- `tests/fixtures/fake-control-plane-server.mjs`

Everything else is forbidden for this pass. In particular, do not modify `package.json`, `package-lock.json`, Stage 5E/5F plans, public MCP schemas/tools, `AnswerDeliveryStore`, session/artifact schemas, or unrelated documentation.

## Preserve

- `repo_write_agent_reply` remains the only public answer entrypoint.
- No automatic approval/permission/secret handling.
- No answer text is copied into durable runner control metadata.
- A local reply alone never proves upstream consumption or resume.
- Empty pending results alone never prove consumption.
- Lease ownership gates all durable recovery/delivery writes.
- Existing immutable question/reply and projection identity contracts remain unchanged.
- Ambiguous answer delivery remains non-retryable unless authoritative upstream evidence proves the exact answer already applied.
- Terminal operation evidence remains authoritative and continues through the existing Stage 3/4 finalization path.

## Required regression tests

1. An upstream `answered` record with a different user-input response must not consume the local reply.
2. An answered record with missing/redacted response must remain unresolved and unconsumed.
3. Direct answer acknowledgement with mismatched response must not be accepted as consumption evidence.
4. Adapter contract test expects the real answer acknowledgement shape, not `ControlPlaneCommandAck`.
5. `awaiting_input -> queued/starting_*/accepted` does not become `running` and does not create `thread_resumed`.
6. Crash-equivalent state `running + thread_resumed` with stale `last_external_status=waiting_for_user_input` can still reconcile a subsequent different pending interaction to the next local round.
7. Exact interaction `expired/auto_declined/failed/orphaned_after_app_server_exit` produces an explicit resolved-interaction diagnostic and never advances or consumes.
8. Existing 5C/5D valid answer, lost-ACK, next-question, terminal, partial-write, and lease-loss tests remain green.

## Validation

Run the focused tests for adapter, 5C projection/recovery, 5D answer consumption, submission recovery and single-run entrypoint, then `typecheck`, `lint`, and `build`. Review final Git diff and confirm only the authorized files plus the pre-existing untouched `package-lock.json` modification are present.

## Acceptance gate

The corrective is complete only when exact answered-content provenance is enforced, waiting-state regressions fail closed, the resume crash window converges, resolved interaction states are explicitly classified, the adapter matches the real upstream acknowledgement contract, and no file outside the hard scope changed. Do not commit or push in this pass.
