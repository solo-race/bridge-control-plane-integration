# Stage 2A — Run selection and eligibility

Status: Implemented

## Goal

Establish the policy boundary for selecting exactly one Delegation run before any runner-side mutation or external process activity occurs. A `repo_id` and `run_id` must resolve to an approved repository and a safe, eligible Delegation v3 queued `codex_app_server` run.

## Implementation scope

Introduce the Stage 2 consumer boundary under `src/runner/` and make repository selection depend on `RootRegistry`, not a caller-supplied root or cwd. Load the selected run through `DelegationRunStore` so existing run-id, manifest, prompt-path, result-path, and safe-artifact validation remain authoritative.

Eligibility must require matching repository and run identities, schema version 3, queued mode, and `requested_runner=codex_app_server`. Existing runner state must be inspected so terminal work is not selected for execution. Unsupported runners, manual runs, legacy runs, identity mismatches, malformed artifacts, and unsafe artifacts must fail closed rather than being rerouted or repaired.

This slice is read-only with respect to runner lifecycle artifacts. It must not create a claim, status, event, lock, replacement prompt, control-plane process, or upstream operation.

## Tests

Cover one eligible run and representative rejection paths for unknown repository, repository/run identity mismatch, manual or legacy runs, unsupported queued runners, terminal existing state, mismatched existing state, and malformed or unsafe artifacts. Verify that selection has no lifecycle-artifact or prompt side effects.

## Acceptance gate

Given only an approved `repo_id` and a valid `run_id`, the consumer can return one eligibility result bound to the canonical `RootRegistry` repository root and the authoritative `DelegationRunStore` record, or fail closed before any runner mutation occurs.

## Non-goals

No claim, no lifecycle mutation, no adapter connection, no preflight, no submit, no polling, no runtime budgeting, and no executable entrypoint.
