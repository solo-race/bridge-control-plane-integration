# Stage 2 — Single-run Delegation consumer

Status: Implemented

## Goal

Connect one existing queued Delegation v3 run to the Stage 1 control-plane adapter through a deliberately narrow single-run consumer. Stage 2 proves the end-to-end execution boundary for one explicitly selected run before restart recovery, interaction bridging, result verification, daemon scanning, or concurrency are introduced.

## Architectural boundary

GPT Repo MCP remains authoritative for repository approval, Delegation task identity, authorization, durable artifacts, and later review. The external Codex control plane remains authoritative only for Codex operation and turn execution. Stage 2 must not allow the runner to select an arbitrary repository root, broaden a Delegation authorization scope, replace the authoritative prompt, start or manage the upstream worker, or treat upstream completion as final GPT Repo completion.

The approved repository root must originate from `RootRegistry`; the selected run must be loaded through `DelegationRunStore`; only Delegation v3 queued runs requesting `codex_app_server` are eligible for this deployment.

## Stage sequence

Stage 2 is implemented in five ordered slices:

1. [Stage 2A — Run selection and eligibility](codex-control-plane-adapter-02a-run-selection-eligibility.md): bind `repo_id` to an approved root, load one run, and reject ineligible or already terminal work without side effects.
2. [Stage 2B — Exclusive claim and lifecycle initialization](codex-control-plane-adapter-02b-exclusive-claim-lifecycle.md): add a minimal fail-closed single-run claim and initialize bounded runner lifecycle state without restart recovery semantics.
3. [Stage 2C — Control-plane submission](codex-control-plane-adapter-02c-control-plane-submission.md): connect, health/preflight the approved repository, and submit exactly one claimed run through the Stage 1 adapter with stable request identity.
4. [Stage 2D — Polling and terminal observation](codex-control-plane-adapter-02d-poll-terminal-observation.md): poll the bound upstream operation and record bounded execution progress or failure without performing Stage 3 result verification.
5. [Stage 2E — Minimal single-run entrypoint](codex-control-plane-adapter-02e-single-run-entrypoint.md): expose the proven flow through a bounded local entrypoint for one explicit `repo_id` and `run_id`.

Each slice must close before the next begins. Later slices may extend the Stage 2 consumer but must preserve the boundaries established by earlier slices.

## Stage-level acceptance gate

A developer can invoke the local runner for one explicitly selected, approved Delegation v3 queued `codex_app_server` run and observe eligibility → exclusive claim → preflight → submit → poll → bounded terminal execution observation. The flow preserves the existing public MCP tool surface and authoritative Delegation artifacts. Upstream successful completion is not yet sufficient to mark the GPT Repo run `completed`; Stage 3 remains responsible for strict `RESULT.json` verification and final terminal state.

## Non-goals

No repository-wide daemon, no stale-lock replacement or restart guarantee, no pending-interaction round trip, no `RESULT.json` finalization, no automatic validation, no product review, no staging or commit, no upstream worker lifecycle management, no OpenCode execution, and no concurrency optimization.
