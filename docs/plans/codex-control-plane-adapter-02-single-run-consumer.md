# Stage 2 — Single-run Delegation consumer

Status: Planned

## Goal

Connect one existing queued Delegation v3 run to the Stage 1 adapter so a developer can invoke a runner process for a specific `repo_id` and `run_id` and observe claim → submit → poll → terminal behavior without a repository-wide daemon.

## Preconditions

Stage 1 is complete. The selected run exists under `.chatgpt/codex-runs/<run_id>/`, has schema version 3, `runner.mode=queued`, and `requested_runner=codex_app_server`. The external `codex-control-plane-mcp-worker` is operated separately.

## Implementation scope

Create `src/runner/delegation-consumer.ts` and a minimal `src/runner/main.ts` entry path that accepts a bounded repo/run selection from trusted local configuration or CLI arguments defined by this project, not an arbitrary shell command. Reuse `DelegationRunStore` to load and validate the manifest. Reject manual runs, unsupported runner names, mismatched identities, terminal runs, and unsafe artifacts.

For this stage, process only one selected run at a time. Translate the approved repository root to the upstream project reference accepted by `codex_submit_task`. Submit with the stable Stage 1 `client_request_id`, poll until the upstream operation becomes terminal or the configured local runtime bound is reached, and append bounded runner lifecycle events through existing stores.

Do not yet implement stale-lock replacement or automatic restart recovery. A simple exclusive claim is sufficient for one-run development, but it must fail closed if another active claim is present.

## Tests

Cover unsupported runner rejection, manual-run rejection, repo/run mismatch, one successful fake operation, upstream failure, and terminal-run refusal. Verify that the consumer does not modify task scope or render a replacement prompt.

## Acceptance gate

A manually selected queued v3 run can drive exactly one fake upstream Codex operation from submission to a mapped terminal observation while preserving the existing Delegation artifacts and public tool surface.

## Non-goals

No multi-repo scanning, no restart recovery guarantee, no user interaction bridging, no final RESULT verification, no validation, no commit, and no worker daemon ownership.
