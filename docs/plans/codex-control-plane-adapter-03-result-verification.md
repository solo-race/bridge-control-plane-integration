# Stage 3 — Result verification and terminal state

Status: Planned

## Goal

Make a successful upstream Codex operation reviewable by GPT Repo MCP only when the authoritative Delegation v3 `RESULT.json` is present, valid, identity-bound, and consistent with the run contract.

## Architectural rule

An upstream `completed` operation is execution evidence, not GPT Repo completion. The consumer must never synthesize `RESULT.json` from Codex chat text or upstream summaries. Codex remains responsible for writing the result required by `PROMPT.md`; GPT Repo MCP validates that evidence before exposing a completed run.

## Implementation scope

Create `src/runner/result-finalizer.ts` and `src/runner/status-mapper.ts`. Reuse the existing Delegation v3 result parser/normalizer rather than defining a second schema. On upstream success, wait only within a bounded finalization window for the expected result artifact, then validate schema version, `repo_id`, `run_id`, criterion statuses, connected-change coverage, and blocker/status rules.

Record `head_before`, `head_after`, worktree fingerprints, and observed changed paths using existing Git services where they are already part of the runner status contract. Write `runner.status.json` and bounded events through `DelegationRunStore`; do not write review evidence. Map missing, malformed, or identity-mismatched result evidence to `blocked_verification`, not `completed`.

## Tests

Cover valid completion, missing result, malformed JSON, wrong repo/run identity, invalid v3 status combinations, upstream completion with no file change, and changed-path capture. Prove that upstream failure remains `failed` and is not converted into a result-verification failure.

## Acceptance gate

`repo_agent_runs` can distinguish a genuinely completed, reviewable v3 run from a Codex operation that terminated without valid evidence. Existing `repo_codex_review` consumes the completed result without any special compatibility path.

## Non-goals

No automatic GPT Repo validation, no product verdict, no staging/commit, no interaction bridging, and no daemon-wide scheduling.
