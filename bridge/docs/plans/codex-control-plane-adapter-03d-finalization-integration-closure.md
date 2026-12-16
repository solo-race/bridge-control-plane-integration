# Stage 3D — Finalization integration and Stage 3 closure

Status: Implemented

## Goal

Integrate the proven Stage 3A–3C finalization path into the minimal single-run runner so upstream completion becomes a reviewable GPT Repo terminal state only through authoritative RESULT and Git verification.

## Preconditions

Stages 3A–3C are complete and individually tested. Stage 2 single-run execution remains the only supported local execution boundary.

## Implementation scope

Extend the Stage 2E single-run composition only after `pollSubmitted()` returns `completed_observed`. Invoke the Stage 3 finalization path and expose the resulting bounded runner status through the existing local CLI/programmatic result. Do not invoke finalization for waiting, execution failure, cancellation, `poll_not_recommended`, or Stage 2 runtime-budget exhaustion.

Preserve the authority chain: Stage 2 owns operation execution observation; Stage 3 owns RESULT/Git verification and runner terminal state; `repo_codex_review` remains the next review authority. The local CLI may report the final runner status but must not expose raw RESULT contents, control-plane identities, Git command output, or review evidence.

Add end-to-end tests proving an upstream `completed` operation with valid RESULT/Git evidence becomes runner `completed`; missing or invalid evidence becomes `blocked_verification`; a valid blocked RESULT becomes terminal unsuccessful without being confused with verification failure; upstream execution failure remains `failed` and bypasses finalization. Verify `repo_agent_runs` exposes the resulting state and existing `repo_codex_review` can consume a completed v3 result without a compatibility path. Public MCP execution surface must remain unchanged.

After all Stage 3 gates pass, update this plan and the Stage 3 parent plan to `Implemented`.

## Tests

Cover single-run CLI/programmatic end-to-end completion, blocked verification, valid blocked RESULT, upstream failure bypass, `repo_agent_runs` visibility, `repo_codex_review` compatibility, artifact authority, no public MCP tool addition, and Stage 2 regression preservation.

## Acceptance gate

A developer can run one explicit approved Delegation v3 task through Stage 2 execution and Stage 3 verification, then observe a terminal state that existing GPT Repo review tooling understands without special casing.

## Non-goals

No automatic validation, product verdict, review attestation, staging/commit/push, interaction round trip, restart-safe finalization recovery, multi-run daemon, resource concurrency, or upstream worker supervision.
