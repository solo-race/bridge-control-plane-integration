# Stage 4E — Restart-aware single-run integration and closure

Status: Implemented

## Goal

Integrate Stage 4A–4D into the existing explicit single-run entrypoint so invoking the same approved `repo_id`/`run_id` after a clean exit or crash resumes/converges the existing work instead of failing on an old lock or creating another upstream operation.

## Preconditions

Stages 4A–4D are complete and individually tested. Stage 3's uninterrupted happy path is already proven by a real live smoke: one queued run reached upstream completion, wrote authoritative RESULT, passed Git/TAC verification, and became GPT Repo `completed`.

## Implementation scope

Refactor `runSingleDelegation()` to compose a restart-aware start-or-resume flow rather than unconditionally executing `claim -> submit -> poll`. Repository selection remains explicit through `RootRegistry`; the caller still supplies only bounded repo/run/control-plane configuration and gains no arbitrary root, cwd, environment, shell, or worker-management authority.

Acquire/refresh the Stage 4 lease while the process is actively progressing the run. On bounded clean return, release only the owned lease while preserving durable status/binding needed by a later invocation. A crash leaves the lease to expire. `awaiting_input`, `poll_not_recommended`, or other nonterminal bounded stops must preserve enough durable state for later resumption without starting a second operation; Stage 5/7 retain their respective policy responsibilities.

The entrypoint must select the recovery action from durable state: new claim, idempotent submit reconciliation, existing-operation poll, Stage 3 finalization recovery, or terminal no-op/rejection. Do not create a new public MCP execution tool and do not auto-start the upstream worker.

Add an end-to-end restart harness using the fake control plane with durable idempotent client-request behavior. Exercise multiple fresh consumer instances/process-equivalent invocations against one run and verify one logical operation, correct lease handoff, durable binding reuse, bounded event convergence, and the existing Stage 3 terminal result.

After the full gate passes, update Stage 4A–4E and this parent Stage 4 plan to `Implemented`. Do not mark Stage 5 or later plans implemented.

## Tests

Cover the complete crash matrix from Stage 4C/4D plus repeated clean stop/start cycles. At minimum prove: pre-submit `claimed` recovery; lost submit ACK; binding-write interruption; running/poll restart; upstream-completed/finalization restart; terminal-status/event repair; `awaiting_input` preservation; terminal `blocked_verification` preservation; one logical upstream operation; stable client request id; no duplicate lifecycle events; control artifacts excluded from Git/review paths; and unchanged public MCP tool surface. Run the relevant Stage 2/3 regression suites plus typecheck, lint, and build before closure.

## Acceptance gate

For one approved Delegation v3 `codex_app_server` run, repeated invocations across the supported crash windows converge safely using one logical upstream operation and one authoritative GPT Repo terminal outcome. The single-run runner is now restart-safe enough for later Stage 5 interaction handling and Stage 6 daemon scheduling without changing the authority hierarchy.

## Non-goals

No multi-repo daemon, no interaction answers/approvals, no timeout/cancel redesign, no service/autostart installation, no automatic validation/review/commit, no OpenCode runner, and no generalized resource-key concurrency.
