# Stage 3 — Result verification and terminal state

Status: Implemented

## Goal

Make a successful upstream Codex operation reviewable by GPT Repo MCP only when the authoritative Delegation v3 `RESULT.json` is present, valid, identity-bound, consistent with the run contract, and supported by current repository evidence.

## Architectural rule

An upstream `completed` operation is execution evidence, not GPT Repo completion. The consumer must never synthesize `RESULT.json` from Codex chat text or upstream summaries. Codex remains responsible for writing the result required by `PROMPT.md`; GPT Repo MCP validates that evidence before exposing a completed run.

## Stage sequence

Stage 3 is implemented in four ordered slices:

1. [Stage 3A — Authoritative RESULT.json inspection](codex-control-plane-adapter-03a-authoritative-result-inspection.md): read exactly the run-bound result artifact, reuse the Delegation v3 parser, and prove schema/identity/acceptance alignment without side effects.
2. [Stage 3B — Bounded finalization decision](codex-control-plane-adapter-03b-bounded-finalization-decision.md): add a bounded post-execution wait for missing evidence and derive a pure completion/blocked/verification-failure decision without durable lifecycle writes.
3. [Stage 3C — Git evidence and terminal runner state](codex-control-plane-adapter-03c-git-evidence-terminal-state.md): bind RESULT claims to the manifest baseline and current Git state, then persist `completed`, `failed`, or `blocked_verification` with bounded runner evidence.
4. [Stage 3D — Finalization integration and Stage 3 closure](codex-control-plane-adapter-03d-finalization-integration-closure.md): connect finalization to the single-run entrypoint, prove `repo_agent_runs`/`repo_codex_review` compatibility, and close the stage without expanding the public MCP execution surface.

Each slice must close before the next begins. Stage 3D alone may mark this parent plan `Implemented` after the full acceptance gate passes.

## Stage-level acceptance gate

`repo_agent_runs` can distinguish a genuinely completed, reviewable v3 run from an upstream operation that completed without valid evidence, from an agent-declared blocked result, and from an upstream execution failure. Existing `repo_codex_review` consumes a completed result without a compatibility path. `head_before`, `head_after`, worktree fingerprints, attributed changed paths, `result_found`, terminal timestamps, and bounded events remain consistent with the Delegation v3 manifest and current repository state.

## Non-goals

No automatic GPT Repo validation, no product verdict or review attestation, no staging/commit/push, no interaction bridging, no restart-safe finalization recovery, no daemon-wide scheduling, and no concurrency optimization.
