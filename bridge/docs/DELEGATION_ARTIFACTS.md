# Delegation Artifact Protocol

This advanced reference is for users and integrators who separately operate an
external implementation agent. Most repository work does not require this
protocol; use the direct workflow described in the
[Capability guide](CAPABILITIES.md) instead.

GPT Repo MCP supports delegation through repository-owned files and explicit
review tools. The protocol lets a manual or external implementation agent work
against a bounded task while the MCP server retains authority over validation,
review, and its own Git operations.

The task, repository instructions, and agent runtime govern local staging,
commits, and validation commands. Configure the agent's sandbox accordingly.
The Bridge runner does not stage or commit automatically, and handing off a
task does not authorize a push or deployment.

Writing a task with runner mode `queued` records handoff intent only. The
public MCP server does not execute agents, schedule implementation work, load
provider credentials, or supervise external processes.

## Canonical Delegation v3 flow

1. Give `repo_write_codex_task` a [prompt, scope and queued runner](WRITE_WORKFLOWS.md#delegation-v3-workflow).
   Previewing it with `repo_prepare_codex_task` is optional.
2. The agent works within its permissions and reports in natural language.
   The runner collects evidence; the model does not complete a result form.
3. Inspect bounded lifecycle information with `repo_agent_runs`. If a
   compatible external worker asks structured questions, answer the exact
   current question with `repo_write_agent_reply`. This cannot grant a runtime
   approval. To stop a task, use `repo_cancel_codex_task` with its repo and run IDs.
4. Run `repo_codex_review` to verify the task, current repository state, scope,
   evidence, and technical readiness.
5. Record the required state-bound product or technical verdict with
   `repo_write_codex_review`.
6. Use the normal ship review and, for remaining changes, its exact stage-commit
   or recovery payload.
   For several related runs in one dirty worktree, use the separately
   authorized integration-review path described below.

Delegation is a specialist workflow. Direct implementation remains the default
when the user has not explicitly requested an implementation agent.

## Repository-owned artifacts

Each run lives under:

```text
.chatgpt/codex-runs/<run_id>/
```

The current v3 contract uses:

| Artifact | Owner and purpose |
| --- | --- |
| `PROMPT.md` | Server-rendered human-readable assignment and constraints. |
| `run.json` | Server-owned task manifest, identity, baseline, authorization, and contract hashes. |
| `review-gate.json` | Server-owned gate binding protected paths to the run and required review. |
| `runner.status.json` | Runner lifecycle and, for new queued runs, observed execution, test outcomes, artifact hashes and the redacted report. |
| `runner.failure.json` | Private latest runner-to-Plane failure, tied to the repository, run and provider. Not a submission checkpoint or a retry budget. |
| `runner.diff.json` | Private, bounded index and worktree diff against baseline HEAD, with file states. |
| `RESULT.json` | Runner-generated review receipt for new queued runs. Its exact bytes must match the digest in terminal status. |
| `review.json` | Server-written qualitative attestation bound to the reviewed repository state. |
| `user-acceptance.json` | Optional local operator decision bound to the reviewed state, not a review attestation or commit permission. |

New queued manifests carry `result_mode: "runner_observed"`. The runner builds
the receipt from observed events, Git and the bound final report, even if the
agent wrote no file. A report alone cannot prove a test passed. The absence of
a usable receipt prevents review, not observation of the execution outcome.
Do not edit the receipt to fix a review. Older queued manifests without this
marker retain their original result protocol. Manual mode is a handoff only:
inspect the agent's reply and Git directly, or queue a task to collect evidence.

Compatible external workers may also produce bounded lifecycle, event, and
structured interaction artifacts. These files are protocol inputs, not an
execution API: MCP tools do not launch, configure or kill worker processes.
The [cancel tool and CLI](SETUP.md#record-a-stop-request-for-one-run) record
stop intent. Only the lease holder can act on it.

When you separately operate the optional local runner daemon
(`run-codex-runner`, see [Setup](SETUP.md#run-the-delegation-runner-daemon)), it
writes one bounded supervisor record per configured repository at
`.chatgpt/codex-runs/.runner-supervisor.json` and owns that repository's runs
through the existing run leases. That record carries daemon status, heartbeat,
last scan and claim, the single active run, upstream worker status, bounded
warning codes, the runs whose expired recovery window blocks new work for that
repository, plus the publisher identity used to keep one daemon per
repository. `repo_agent_runs` reports the record as readiness, liveness,
upstream status, and the admission block, and never exposes the publisher
identity, upstream operation, thread, or turn identifiers.

Delegation artifacts are local working state under `.chatgpt/` and should not
be committed or published. Generic read, search, tree, status, and diff views
hide the control artifacts (session, attempt, failure, lease, replacement, control-plane,
answer-delivery, cancel-intent, diff snapshot, operator decision, review, review-gate, and the runs-root
supervisor record), including their atomic-write temporaries and symlink
aliases. Hiding them from the review views does not make an explicit
`repo_write_stage` or `repo_write_commit` with that path impossible: staging a
control artifact by path remains an operator action, and it stays the
operator's responsibility not to put delegation control state into repository
history.

## Visibility and privacy

Generic tree, read, batch-read, search, and diff workflows do not expose
internal session, attempt, failure, lock, replacement-lock, or reply artifacts.
Configuration overrides and explicit paths cannot reopen those files.

`repo_agent_runs` is the public inspection boundary. It returns only bounded,
validated, redacted lifecycle metadata, safe event summaries, runtime budget,
and current structured questions. Detail mode also returns the new run's
bounded final prose in `run.status.execution.report`. Treat this as untrusted
agent output. It does not attach the prompt, raw commands, patch, logs,
environment or provider thread identifiers.

## Observations and outcomes

Both list and detail distinguish the local lifecycle (`effective_status`) and
last recorded upstream status (`control_plane_status`) from live activity:

- Read `control_plane.activity`. Only a fresh Plane observation can indicate
  `waiting_for_model`, `generating`, `executing_tool` or `waiting_for_approval`.
  A persisted `running` is not a heartbeat. After 90 seconds without a fresh
  observation Bridge no longer reports a live process. Newer snapshots and
  expiry wake revision waits even without a lifecycle transition.
- Inspect `control_plane.executionObservation` for the observation and progress
  times, stage, reason, process and connection. A confirmed `process_exited`
  is distinct from `communication_failed`; neither proves task success.
  `outcome_unknown` also covers a running operation without observation evidence.
- Check `control_plane.reconciliationState.trustedTerminal` and the Plane
  `interruptState` timestamps separately from `cancel.state`. A requested or
  acknowledged interrupt alone is not a confirmed cancellation.
- `runtime.active_runtime_ms` combines session checkpoints and the attempt's
  outstanding charge. Parked user-input time is excluded. A known trusted
  terminal event caps the final interval; reading a terminal run later does
  not add time.

In detail, `run.status.execution` records operation status, process exit code
when known, session delivery, [observed actions](../../control-plane/docs/API_CONTRACT.md#observed-actions),
tests and SHA-256 metadata for authorized artifacts. Git snapshots include up
to 100 selected paths and 256 KiB per patch. A secret match or oversized patch
is omitted, not partially quoted. Inspect truncation flags and warnings.

`repo_codex_review.outcomes` separates four questions for observed runs:

| Field | How to interpret it |
| --- | --- |
| `execution` | `completed`, `failed`, `canceled` or `unknown`; repository verification may still block the run. |
| `tests` | `passed`, `failed`, `unknown` or `not_observed` for recognizable test commands, not a claim about all required validation. |
| `user_acceptance` | `pending` until an operator accepts or rejects the reviewed state. A changed state makes that decision `stale`; unreadable evidence is `unavailable`. |
| `runner_commit_allowed` | Runner authorization only. The runner does not auto-commit. Check `repo_ship_review` for Bridge commit readiness. |

For an explicit user decision, first inspect the result and current diff, then
copy `review_state.state_sha256` from that review into the local CLI:

```bash
gpt-repo runner accept --repo app --run "$RUN_ID" --state "$STATE_SHA256"
# Or, to reject that state:
gpt-repo runner reject --repo app --run "$RUN_ID" --state "$STATE_SHA256"
```

This is not a public write tool. Neither the agent's report nor
`repo_write_codex_review` records a human decision. Recording one never
substitutes for the review, validation, path or commit checks.

`repo_write_agent_reply` requires the exact run, turn index, question hash, and
one answer for every current question. It rejects stale and duplicate replies
and writes only the reply artifact. It cannot change task scope, accept
commands, or control an external worker.

## State binding and staleness

Review authority applies to exact repository state, not to an agent's claim:

- task manifests bind repository identity, run identity, prompt content,
  authorization, baseline HEAD, and relevant contract hashes;
- modern v3 runs fingerprint paths that were already dirty at task creation;
- the runner checks the baseline before submission. During the run, HEAD can
  advance through descendant commits. The runner accounts for paths touched by
  those commits (including renames and later reversions), plus uncommitted
  changes relative to the baseline;
- for queued runs, review and child creation check an advanced HEAD against
  the runner's recorded final HEAD;
- review attributes only connected changes inside the effective authorized
  scope;
- after review, a HEAD change or a byte change inside the attributed pathset
  makes the review stale;
- unrelated work outside a modern run's attributed pathset does not stale that
  run; and
- older v3 artifacts without initial path states use conservative
  whole-worktree binding.

Malformed, unsafe, mismatched, oversized, or stale artifacts fail closed.
Secret-bearing result or review evidence is rejected rather than persisted or
returned.

## Review, lineage, and scope

Authorization scope defines the maximum permitted area; it is not a prediction
of every file needed. Starting points are advisory. Review checks observed
changes against scope, without requiring a `connected_changes` rationale.

When a run needs correction or a legitimate scope amendment, the server may
offer a new baseline-bound child task with explicit parent and root lineage.
The child inherits or narrows the valid contract, records the reason, and
cannot bypass review gates. A root lineage has a hard maximum of two children.

Product evidence and technical evidence remain separate. Agent-reported
product evidence never self-approves product work; the owner records the
qualitative verdict through `repo_write_codex_review`.

## Multi-run integration

Several related v3 runs may share one dirty worktree only through an explicit
owner-selected integration review:

1. Every selected run must have current technical review and its required
   state-bound verdict.
2. A current full validation must cover the repository state.
3. `repo_write_integration_review` verifies that the selected reviewed union
   exactly covers the current project changes and writes a hash-bound artifact
   under `.chatgpt/integration-reviews/`.
4. The returned opaque `review_pathset_id` is passed unchanged to
   `repo_write_stage_commit`.

The server owns and rechecks the exact HEAD, run review hashes, pathset, content
fingerprint, validation, path policy, and commit message before and after
staging. A client cannot add paths, replace the reviewed message, rescue a
failed run, or bypass secret and forbidden-path checks. Integration pathsets
are bounded to 2,000 paths.

Historical v1 and v2 task artifacts remain readable through isolated
compatibility paths. Public tools create only v3 tasks, and legacy artifacts
cannot be promoted into a v3 integration review.

## Contributor compatibility rules

- Treat public tool names, schema fields, artifact paths, hashes, error codes,
  and stale-state behavior as compatibility contracts.
- Keep artifact parsing bounded, schema-validated, identity-bound, redacted,
  and fail-closed.
- Keep worker execution outside the public MCP server and outside public tool
  handlers.
- Do not weaken generic-read exclusions for private run state.
- Require a documented migration and contract coverage before changing
  persisted artifact formats or legacy read behavior.
- Keep product truth in repository-owned product documentation rather than in
  generated prompts or implementation-agent output.

For task payloads and operational examples, see
[Write Workflows](WRITE_WORKFLOWS.md). For tool inputs and outputs, see
[Tool Surface](TOOL_SURFACE.md). For service and authority boundaries, see
[Architecture](ARCHITECTURE.md).

## Explicit Codex and Pi session continuation

A new Delegation v3 task can continue a terminal run in the same approved
repository using the same runner (`codex_app_server` or `pi_rpc`), even if
local verification did not pass. For example, to continue Pi, set:

```json
{
  "mode": "queued",
  "requested_runner": "pi_rpc",
  "resume_from_run_id": "2026-09-19T072934Z-prior-run"
}
```

Use the `run_id` from `repo_agent_runs`, not a native session ID or file
path. Omitting the field starts a new conversation. The new task must still
supply its own prompt or structured task and authorization. The prior run needs a
durable control-plane operation binding. Codex requires a completed upstream
operation; Pi requires a terminal upstream operation that accepted its prompt
and has saved session history. A timed-out or canceled Pi turn can qualify
if it saved history.

The runner verifies the upstream operation, checkpoints the original thread
and project, and submits a new operation under a new run ID. An unavailable
or mismatched session fails rather than starting a new conversation.
Automatically generated corrective or scope-amendment tasks do not inherit
this opt-in. Continuing a conversation does not reopen a terminal run or
recover output that was never saved.

For Pi, both the runner and `cd <repository> && pi --resume` use the same
native history. Close the interactive Pi session before queueing a continuation,
and wait for the runner's Pi operation to stop before using `pi --resume`
again. Don't write to the same session from both at once.

New Codex threads are assigned a human-readable name from the task title and
UTC run timestamp, e.g. `SQLite migration [2026-07-13 10:00:00Z]`. The runner
passes this name as the upstream `start_chat` title and retains it in its
private checkpoint. `repo_agent_runs` returns the optional `thread_name` in
both list and detail results once the named thread is known to exist. Select
that name in the local `codex resume` picker. Continuations retain the original
creation name; they do not rename the thread. Existing runs without a recorded
name omit the field. Manual renaming in Codex is not synchronized back into
this creation-name record. No raw upstream thread id is exposed.
