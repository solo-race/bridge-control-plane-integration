# Delegation Artifact Protocol

This advanced reference is for users and integrators who separately operate an
external implementation agent. Most repository work does not require this
protocol; use the direct workflow described in the
[Capability guide](CAPABILITIES.md) instead.

Bridge records the authorized request and reports execution facts. The control
plane owns the operation, thread and turn. The user or reviewer decides
whether the work is satisfactory.

The task, repository instructions, and agent runtime govern local staging,
commits, and validation commands. Configure the agent's sandbox accordingly.
The Bridge runner does not stage or commit automatically, and handing off a
task does not authorize a push or deployment.

Writing a task with runner mode `queued` records handoff intent only. The
public MCP server does not execute agents, schedule implementation work, load
provider credentials, or supervise external processes.

## Canonical Delegation v3 flow

1. Give `repo_write_codex_task` a [prompt and runner](WRITE_WORKFLOWS.md#delegation-v3-workflow).
   Previewing it with `repo_prepare_codex_task` is optional.
2. The agent works within its permissions and reports in natural language.
   The runner collects evidence; the model does not complete a result form.
3. Inspect bounded lifecycle information with `repo_agent_runs`. If a
   compatible external worker asks structured questions, answer the exact
   current question with `repo_write_agent_reply`. This cannot grant a runtime
   approval. To stop a task, use `repo_cancel_codex_task` with its repo and run IDs.
4. Use `repo_codex_review` to read the frozen evidence. It never reads the
   current checkout to fill a gap.
5. To commit or restore something, separately inspect the current checkout
   with `repo_git_review`, choose explicit paths and supply the expected HEAD.
   A run is not a Git authorization.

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
| `runner.status.json` | Runner lifecycle and, for new queued runs, observed execution, test outcomes, artifact hashes and the redacted report. |
| `runner.failure.json` | Private latest runner-to-Plane failure, tied to the repository, run and provider. Not a submission checkpoint or a retry budget. |
| `runner.diff.json` | Private, bounded index and worktree diff against baseline HEAD, with file states. |

New queued manifests carry `result_mode: "runner_observed"`. A run needs
neither a model-authored result file nor a synthetic receipt. The runner
binds the diff to terminal status by SHA-256. A missing or damaged snapshot
produces a warning, not a new outcome.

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
upstream status, and the admission block. It omits the publisher identity,
thread and turn identifiers. A bound run can separately report its main
`operation_id` for [control receipts](TOOL_SURFACE.md#repo_agent_operation).

Delegation artifacts are local working state under `.chatgpt/` and should not
be committed or published. Generic read, search, tree, status, and diff views
hide the control artifacts (session, attempt, failure, lease, replacement, control-plane,
answer-delivery, cancel-intent, diff snapshot, operator decision, review, review-gate, and the runs-root
supervisor record), including their atomic-write temporaries and symlink
aliases. Do not stage or publish these files.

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
  not add time. New sessions record the absorbed status revision so a restart
  during a pause cannot count the same interval twice. See
  [run diagnostics](TOOL_SURFACE.md#repo_agent_runs) for dispatch, turn
  and permission evidence.

In detail, `run.status.execution` records operation status, process exit code
when known, session delivery, [observed actions](../../control-plane/docs/API_CONTRACT.md#observed-actions),
tests and SHA-256 metadata for authorized artifacts. Git snapshots include up
to 100 selected paths and 256 KiB per patch. A secret match or oversized patch
is omitted, not partially quoted. Inspect truncation flags and warnings.

Read `repo_codex_review.status` for the recorded lifecycle and
`execution.outcome` for the observed terminal. For new submitted operations,
only a bound Plane terminal with `trustedTerminal: true` establishes
`completed`, `failed`, `interrupted` or `timed_out`. A confirmed interrupt
for an exhausted budget is a timeout. Untrusted settlement or an exhausted
reconciliation window yields `unknown`, not success or an invented failure.
An unsubmitted queue entry can be stopped locally without claiming a Plane turn.

`execution.tests` describes observed test commands only: `passed`, `failed`,
`unknown` or `not_observed`. Tests can fail on a completed turn. The report,
`git_diff`, artifact hashes and warnings are evidence, not a score. A healthy
service or a successful log query says nothing about the turn's outcome.
Artifact metadata is not a copy of the files. Run-scoped
[downloads](TOOL_SURFACE.md#repo_download_file) check the recorded SHA-256
and keep delivery receipts outside the checkout, independent of task state.

`repo_write_agent_reply` requires the exact run, turn index, question hash, and
one answer for every current question. It rejects stale and duplicate replies
and writes only the reply artifact. It cannot change task scope, accept
commands, or control an external worker.

## Permissions and history

The prompt never grants access. Bridge checks the handoff targets and
optional `authorization_scope` against local write policy, adds mandatory
exclusions to `forbidden_paths`, and repeats authorization, integrity and
baseline checks before submitting. Omitted scope uses representable repository
grants minus exclusions. Configure the external runtime sandbox separately:
a list of paths in a prompt is not an OS sandbox.

The runner records changes relative to the initial dirty paths and baseline
HEAD, including changes in descendant commits. The stored patches compare
the terminal index and worktree to baseline HEAD; they are observations, not
proof of authorship. If B edits a file after A completes, A still shows A's
recorded state. There is no automatic recovery plan.

Legacy manifests and statuses remain on disk. Older results are exposed as
`legacy_result` when available, not proof of execution. Historical tasks
are not submitted again, rescored, or reinterpreted against today's HEAD.
See [Migration](MIGRATION.md).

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
observed tests did not pass. For example, to continue Pi, set:

```json
{
  "mode": "queued",
  "requested_runner": "pi_rpc",
  "resume_from_run_id": "2026-09-19T072934Z-prior-run"
}
```

Use the `run_id` from `repo_agent_runs`, not a native session ID or file
path. Omitting the field starts a new conversation. The new task must still
supply its own prompt and pass current authorization checks. The prior run needs a
durable control-plane operation binding. Codex requires a completed upstream
operation; Pi requires a terminal upstream operation that accepted its prompt
and has saved session history. A timed-out or canceled Pi turn can qualify
if it saved history.

The runner verifies the upstream operation, checkpoints the original thread
and project, and submits a new operation under a new run ID. An unavailable
or mismatched session fails rather than starting a new conversation.
Continuing a conversation does not reopen a terminal run or
recover output that was never saved.

For Pi, both the runner and `cd <repository> && pi --resume` use the same
native history. Close the interactive Pi session before queueing a continuation,
and wait for the runner's Pi operation to stop before using `pi --resume`
again. Don't write to the same session from both at once.

New Codex threads are named from the run ID and UTC run timestamp.
The runner
passes this name as the upstream `start_chat` title and retains it in its
private checkpoint. `repo_agent_runs` returns the optional `thread_name` in
both list and detail results once the named thread is known to exist. Select
that name in the local `codex resume` picker. Continuations retain the original
creation name; they do not rename the thread. Existing runs without a recorded
name omit the field. Manual renaming in Codex is not synchronized back into
this creation-name record. No raw upstream thread id is exposed.
