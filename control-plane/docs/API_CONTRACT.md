# Codex Control Plane MCP API contract

Contract version: `1`.

MCP clients should call `codex_health_summary` on startup or reconnect and
verify:

- `version.serverName == "codex-control-plane-mcp"`
- `version.contractVersion == "1"`
- `version.toolSurfaceHash` is present and stable for the installed build
- `version.guideHash` is present and matches the agent guide returned by
  discovery
- required stable tools are present in `version.stableTools`

For compatibility with v1 startup clients, `configHints.startAppServerForReadTools`
remains `false`: passive reads do not start an app-server. This is not a
configurable option. Use tool annotations to identify passive reads.

Agents do not need a separate client guide to discover the basic workflow.
`tools/list` returns `codexMcpGuide`, `toolGroups`,
`recommendedStartupTool`, and `recommendedPrimaryWriteTool` next to the normal
MCP `tools[]` array. If a client library drops those top-level fields, call
`codex_get_agent_contract(detail="compact")` to read the same guide.

## MCP protocol

The server and its helpers run on Node.js 24.2 or newer. In a built checkout,
run these commands from `control-plane/`. The installed commands use the same
entrypoints.

| Installed command | Built checkout |
| --- | --- |
| `codex-control-plane-mcp` | `node dist/server.js` |
| `codex-control-plane-mcp-hooks` | `node dist/hook_installer.js` |
| `codex-control-plane-mcp-admin` | `node dist/admin.js` |
| `codex-control-plane-mcp-worker` | `node dist/worker.js` |
| `codex-control-plane-mcp-local` | `node dist/local_cli.js` |

Only the server entrypoint speaks MCP:

- Transport: MCP JSON-RPC over stdio
- `stdout`: JSON-RPC frames only
- Diagnostics/logs: file-only, default `logs/server.log`
- Domain/tool errors: returned from `tools/call` with `result.isError=true`
- JSON-RPC errors: reserved for protocol errors such as invalid methods or bad request params

Every tool declares `outputSchema`. Every tool result mirrors the same payload
in:

- `result.structuredContent`
- `result.content[0].text` as formatted JSON

Success:

```json
{"ok": true}
```

Domain/tool error:

```json
{
  "ok": false,
  "error": {
    "code": "CODEX_ERROR_CODE",
    "message": "Human readable message",
    "details": {},
    "retryable": false
  }
}
```

## Stable orchestration tools

These tools are the supported surface for long-running Codex orchestration:

- `codex_submit_task`
- `codex_get_operation_status`
- `codex_start_plan_workflow`
- `codex_start_review_workflow`
- `codex_get_workflow_status`
- `codex_adopt_workflow_plan`
- `codex_approve_plan`
- `codex_list_pending_interactions`
- `codex_answer_pending_interaction`
- `codex_interrupt_turn`
- `codex_archive_thread`
- `codex_unarchive_thread`
- `codex_start_thread_compaction`
- `codex_get_thread_compaction_status`
- `codex_get_worker_status`
- `codex_get_queue_status`
- `codex_get_concurrency_status`
- `codex_get_worker_command_status`
- `codex_get_runtime_capabilities`
- `codex_preflight_project_run`
- `codex_health_summary`
- `codex_get_agent_contract`
- `codex_collect_diagnostics`
- `codex_repair_issue`

Stable tools are asynchronous or pollable when they can trigger long work. New
fields may be added, but existing input fields and machine-readable status/error
fields must not be removed without changing `contractVersion`.

## Public status boundary

All public tool responses are returned in `agent_safe` mode unless the tool is
the explicit raw audit endpoint. Public status payloads do not expose raw
operation requests, full prompts, full review instructions, full thread titles,
private local paths, exact token counts, account identifiers, or raw command
output.

Operation and workflow status use `requestSummary` instead of raw `request`.
`requestSummary` may include:

- operation type, thread/project/workflow refs, runtime policy, scheduling
  intent, input item state, output schema hash, and resource keys;
- text summaries with character count and hash.

`requestSummary` does not include prompt or instruction previews. Clients that
need to correlate a prompt should compare their own stored request with the
hash and operation id. Do not build orchestration logic from raw request text.

Thread titles and lifecycle thread state are returned as `titleSummary` with
count and hash. Runtime and turn token usage is coarse. Raw audit data is only
available through `codex_get_diagnostic_logs(include_payload=true)`, and that
payload is still secret-redacted.

In a project-bound deployment, a turn's recorded project ID and root must
still match the current grant. A newer turn on the same thread does not change
the older turn's ownership. This applies to recovered history, pending
interactions, workflow plans and diagnostic evidence, including raw audits.

## Write policy

### Native permission inheritance

The MCP server and worker inherit omitted permissions from Codex by default.
Set `CODEX_MCP_PERMISSION_MODE` to `inherit` or `configured` on both processes.
Explicit MCP defaults select `configured` unless the mode is set. These are
`CODEX_MCP_DEFAULT_SANDBOX` and `CODEX_MCP_DEFAULT_APPROVAL_POLICY` (JSON
`default_sandbox_policy` and `default_approval_policy`). Configured mode uses
`read-only` and `on-request` for unset defaults. Finish queued operations before
changing mode, defaults, allowlists or worker version.

- `sandbox`: `read-only`, `workspace-write`, or `danger-full-access`.
- `approval_policy`: `on-request`, `on-failure`, `untrusted`, or `never`.
- Omit a field or pass null to use its default. Where supported,
  `respect_existing` leaves the field to Codex even in configured mode;
  `never_auto_approve` maps to `never`. Steering cannot change permissions.
- Optional nonempty JSON arrays `allowed_sandboxes` and
  `allowed_approval_policies` (or comma-separated `CODEX_MCP_ALLOWED_SANDBOXES`
  and `CODEX_MCP_ALLOWED_APPROVAL_POLICIES`) constrain **both** requested and
  inherited values. Without a list, Codex remains the authority for that field.
  These limits do not change the project allowlist or grant host privileges.
- A disallowed override fails before queueing (`CODEX_PERMISSION_DENIED`).
  A replay with changed permission inputs is rejected, not resubmitted.
  App Server rejection, missing required evidence or a policy mismatch fails
  the operation before model input. Inspect `lastError` and `runtimePolicy`.
  For a failed operation with no turn, `reconciliationState.preTurnRejection`
  distinguishes a local or attestation refusal (`CODEX_PERMISSION_DENIED`)
  from a matched thread RPC error (`CODEX_SEND_FAILED`, with its method).
  Only the former establishes a policy refusal. A timeout, malformed reply
  or error text alone is not authoritative. Neither code implies a turn ran.
  Upgrade client and worker together: both permission modes now require a
  matching permission contract in the worker fingerprint.

In Bridge mode (`CODEX_WORKSPACE_BRIDGE_CONFIG`), Codex's sandbox and native
approval policy govern Git and other execution. An authorized Plane operator
reviews command, file and permission requests for the recorded turn; they are
not answerable through Bridge's `repo_write_agent_reply`. To prevent unapproved
worktree changes, protect the checkout's Git metadata (including the common Git
directory) with a bounded host sandbox and require explicit authorization for
expanded access. Full Access and unrestricted inherited policies do not provide
that boundary.

For example, requesting Full Access without an approval override in inheritance
mode may produce this `codex_get_operation_status` block:

```json
{
  "runtimePolicy": {
    "mode": "default", "source": "codex", "runtimePolicyAdjusted": false,
    "requestedSandbox": "danger-full-access", "requestedApprovalPolicy": null,
    "effectiveSandbox": "danger-full-access", "effectiveApprovalPolicy": null,
    "appliedSandbox": "danger-full-access", "appliedApprovalPolicy": "on-request",
    "appliedSource": "thread/start"
  }
}
```

`requested*` is the original request; `effective*` is what Plane resolved to
send (null = omit). `applied*` comes only from the matching `thread/start`,
`thread/resume` or `thread/fork` response's `sandbox.type` and `approvalPolicy`.
Null means unknown, not unrestricted. A requested or locally restricted field
must be confirmed. A turn reuses the confirmed sandbox policy for overrides;
`turn/start` does not itself attest permissions. Neither the profile contents
nor paths from the sandbox are exposed in this block.

## Execution modes and central worker

`CODEX_MCP_EXECUTION_MODE` controls whether an MCP process may execute queued
operations:

- `inline`: default. The stdio server can submit, poll, and execute operations.
- `client`: submit/status/read surface only. It never picks up queued durable
  operations and delegates control actions to the worker command queue.
- `worker`: long-running scheduler. It owns app-server and enabled Pi RPC
  processes, leases, queue slots, and resource locks.
- `observe`: read-only heartbeat process for rollout checks. It never acquires
  leases.

In `client` mode, `codex_submit_task` creates a durable operation and returns a
fast ACK. `codex_get_operation_status` remains passive and does not schedule
recoverable work.

For attended submissions, call `codex_get_worker_status` with the intended
`runner` (`codex_app_server` or `pi_rpc`). The `admission` check uses **all**
scheduling Workers in the selected DB, not just the displayed page:

| `admission.reason` | Interpretation |
| --- | --- |
| `no_live_worker` | No running/degraded worker registration here. Check the DB and launch configuration, not only the service PID. |
| `stale_heartbeat` | No current Worker; the reported heartbeat is missing, in the future or at least 20 seconds old. |
| `worker_unavailable` | Degraded, exited or not reporting capabilities. |
| `config_fingerprint_mismatch` | Live Workers exist but do not match this client. |
| `runner_unavailable` | Requested runtime disabled or unavailable. |
| `compatible_worker_available` | `ready=true`; slot and resource limits still apply. |

Set `worker_admission="require_compatible"` on `codex_submit_task` to recheck
before insertion. Omit it for offline queueing. After an ambiguous submit,
`"existing_only"` looks up the same `client_request_id` without inserting
anything, even if a Worker is available. Use the original request and DB.
For an existing operation, `queueState.workerCompatibility` compares the
**submitter** to Workers; `configRecoveryState.state="mismatch"` compares
the **reader** to the stored operation. Either may occur without the other.

Worker commands persist in SQLite. In `client` mode,
`codex_answer_pending_interaction` rejects sensitive payloads and requests
with secret questions before queueing, including `raw_response`. Only the
process holding the live interaction can take a secret answer directly.
The local `reply` command also uses the queue. Do not put credentials into
ordinary answers or command-line arguments.

The worker uses these limits:

- `CODEX_MCP_MAX_ACTIVE_TURNS_GLOBAL`, default `4`
- `CODEX_MCP_MAX_ACTIVE_TURNS_PER_PROJECT`, default `3`
- `CODEX_MCP_MAX_ACTIVE_TURNS_PER_AGENT`, default `3`
- `CODEX_MCP_MAX_ACTIVE_TURNS_PER_THREAD`, default `1`
- `CODEX_MCP_MAX_ACTIVE_WRITE_TURNS_PER_PROJECT`, default `1`
- `CODEX_MCP_MAX_APP_SERVER_PENDING_REQUESTS`, default `8`

`codex_submit_task` accepts scheduling hints:

- `agent_id`: stable orchestrator id such as `codex-dev`.
- `resource_keys`: write scopes for parallel work in one project.
- `priority`: `low`, `normal`, or `high`.
- `estimated_cost_class`: `light`, `normal`, or `heavy`.

The worker treats `respect_existing` and inherited permission profiles as
potentially writable because the runtime resolves them after scheduling.
If a write turn uses either of those, `workspace-write`, or `danger-full-access` without
`resource_keys`, the worker takes a broad project write lock that conflicts
with all scoped writes in that project. Disjoint `resource_keys` allow parallel
Codex writes only up to `CODEX_MCP_MAX_ACTIVE_WRITE_TURNS_PER_PROJECT` (default 1).
Relative write scopes resolve from the operation's working directory, not the
worker's launch directory. Absolute and relative keys for the same file
conflict. Ambiguous Windows drive-relative or drive-less rooted keys cause a
broad lock rather than guessing a drive. The worker also takes a broad lock
when collapsing whitespace in resource keys would change the working
directory's name (for example, `Acme  Corp`).
Each active writer occupies one slot regardless of how many keys it holds.
A disjoint write at capacity queues with `queuedReason="write_project_slot_limit"`.
Pi writes take a broad lock even when resource keys are supplied.

Operation status adds:

- `queueState`
- `workerState`
- `slotState`
- `resourceLockState`
- `operationRowAgeSeconds`
- `executionObservation`
- `reconciliationState`
- `interruptState` when interruption evidence exists
- [`executionEvidence`](#observed-actions) for terminal operations with observed actions
- `turnFreshness`
- `workerFreshness`
- `stalenessMeaning`

Running turn operations have `slotState.claimed=true` and a `slotClaim` with
the worker id, slot type, count, and claim time. `codex_get_queue_status`
separates `queued`, `runningOperations`, `auxiliaryOperations`,
`activeTurnSlots`, and `blockedByLocks`; lifecycle commands and `steer_turn`
are not counted as active turn slots.

Queued operations use `nextRecommendedAction="wait_for_worker_slot"` when a
slot limit blocks scheduling. Write lock conflicts use
`nextRecommendedAction="wait_for_resource_lock"`. Worker health problems use
`nextRecommendedAction="inspect_worker_health"`.

If there are active running turns but no queued or blocked work,
`codex_get_queue_status.nextRecommendedAction` is `none`. Clients should not
interpret active slots alone as a reason to create a retry or wait for a queue
slot.

`stalenessSeconds` remains a compatibility alias for operation row age.
Read `executionObservation.state` and `executionObservation.currentStatus`
before treating a recorded `status` as current.
`turnFreshness.lastObservationAgeSeconds` is independent of
`turnFreshness.lastProgressAgeSeconds` and `workerFreshness.heartbeatAgeSeconds`.
See [execution lifecycle](EXECUTION_LIFECYCLE.md) for the status fields,
recovery decisions, interrupt examples and Runner/Bridge migration.

Worker control commands run separately from turn scheduling.
`codex_get_worker_command_status` can conditionally close an expired or
undeliverable command even when no Worker is available. It does not dispatch
commands or settle the underlying operation. Pass
`include_result=false` for the command envelope alone. Otherwise the result
is included subject to `max_result_chars`. A completed `codex_interrupt_turn`
command is not proof of interruption. Check `result.requestAccepted`,
`result.terminalConfirmed` and `result.interrupted`, then read the operation.
See [command delivery evidence](EXECUTION_LIFECYCLE.md#command-delivery-evidence).

Pass `include_controls: true` to `codex_get_operation_status` on a task to
inspect its current attempt's most recent 20 steer operations and 20 directed
commands. `controls.truncated` indicates an older page was omitted. To look
up one steer (even outside the page), supply its `steer_operation_id` along
with the task's `operation_id`. This selects only a matching steer; a foreign
ID yields no receipt. The default poll does not collect this history.

- `controls.steers[]` includes the operation ID, recorded status, enqueue,
  claim and start times, and `steerState` below. The task status, not the
  control row, is the current evidence for the targeted turn.
- `controls.commands[]` contains only IDs, command type/status, timestamps,
  `delivery` milestones/reason and boolean `result` evidence. An answer
  also includes its interaction ID, current status and resolution time.
  The server request response travels one way: a successful pipe write
  does not generate a second app-server RPC acknowledgement.
- No instructions, answers, command output or logs are copied into
  `controls`. This history reports persisted command evidence; it neither
  settles nor sends commands. If a command remains queued or running and
  the Worker is unavailable, use `codex_get_worker_command_status` with its
  ID for targeted recovery. A missing milestone is not evidence that a write
  did not occur.

## External live-test client

The [external client](EXTERNAL_MCP_CLIENT.md) is a checkout-only development
helper, not a public MCP tool or part of the runtime package. It talks to the
built server over the standard MCP protocol.

The daemon keeps one MCP stdio subprocess alive. For an authorized live
check with a configured worker and disposable sandbox projects, run from
`control-plane/`:

```powershell
node dist/scripts/external_mcp_client.js daemon-start
corepack pnpm run build
node dist/scripts/external_mcp_client.js daemon-restart-mcp --reason after_code_change
node dist/scripts/external_mcp_client.js run-live-test --scenario baseline --archive-report
node dist/scripts/external_mcp_client.js daemon-stop
```

`daemon-restart-mcp` restarts only the MCP subprocess owned by the external
client. It does not restart Codex Desktop and does not restart the central
worker. If a code change affects worker execution, restart the worker separately
before running live scenarios.

Live scenarios are regular MCP client flows. Some submit real model requests
or change files; `full` runs every scenario:

- `baseline`
- `read`
- `durable-matrix`
- `parallel-stress`
- `steer-interrupt`
- `workflow-review`
- `lifecycle`
- `diagnostics`
- `full`

Findings are written to `corrective_action_plan.md` using redacted evidence:
operation ids, workflow ids, thread ids, action ids, compact status fields, and
short reproduction notes. The report must not include secrets, account ids,
tokens, raw payloads, or private paths outside the configured sandbox projects.

## Durable operation types

`codex_submit_task` supports these operation types:

- `start_chat`: create a Codex thread and start a turn.
- `send_message`: resume an existing thread and start a new turn.
- `execute_plan`: execute an approved Plan Mode workflow or existing chat plan.
- `steer_turn`: send extra text to an active turn through app-server `turn/steer`.
- `fork_thread`: fork an existing thread through app-server `thread/fork`.

Optional `model` and `reasoning_effort` are stored in the durable request.
`model` and `reasoning_effort` are strings. Control Plane does not keep
allowlists for them. Use `codex_get_runtime_capabilities` to see the
`supportedReasoningEfforts` reported for each model.
For `start_chat` and `send_message`, explicit values are sent to
`thread/start` or `thread/resume` and to `turn/start`. Omitted settings keep the
existing behavior. Errors from Codex are reported through the operation
rather than retried with a replacement model.
These settings do not override Permission Profile inheritance.
`steer_turn` cannot change these settings mid-turn. For `fork_thread`,
`reasoning_effort` requires an initial message.

`codex_submit_task` also accepts optional `input_items` for operations that
start a new turn: `start_chat`, `send_message`, `execute_plan`, and
`fork_thread` when `message` is present. Supported v1 items are:

- `{"type": "image", "url": "https://...", "detail": "auto|low|high|original"}`
- `{"type": "localImage", "path": "...", "detail": "auto|low|high|original"}`

Remote image URLs must use `http` or `https`; `data:` and `file:` URLs are
rejected. Local image paths are resolved against the effective `cwd` when
relative, must point to an existing file under `CODEX_ALLOWED_ROOTS`, and must
use `.png`, `.jpg`, `.jpeg`, `.webp`, or `.gif`. Defaults allow 10 image items
and 20,000,000 bytes per local image. Deployments can override these with
`CODEX_MCP_MAX_IMAGE_INPUT_ITEMS` and `CODEX_MCP_MAX_IMAGE_INPUT_BYTES`.

Operation status includes `inputItemState` when image inputs were accepted.
The state contains counts, item types, detail, file extension, size, and hashes.
It does not include raw image bytes, raw URLs, or full local image paths. MCP
passes the raw URL/path only to `codex-app-server` for the live `turn/start`
request.

`steer_turn` requires `thread_id`, `expected_turn_id`, and `message`. It does
not create a new turn and does not participate in prompt duplicate detection.
After app-server accepts the steering input, the operation remains `running`
and follows the target turn until the turn reaches a terminal state.

For strict retry safety, pass `client_request_id`. Reusing the same
`client_request_id` returns the same steering operation and does not send a
second `turn/steer` request. Calls without `client_request_id` are treated as
new steering commands.

Status payloads for `steer_turn` include normal operation fields plus:

- `steerState.accepted`
- `steerState.targetThreadId`
- `steerState.targetTurnId`
- `steerState.clientUserMessageId`
- `steerState.dispatchingAt`, `sentAt`, `acknowledgedAt`, `rejectedAt` when
  recorded (otherwise null). Acceptance means the app-server confirmed
  delivery; neither acceptance nor completion proves the model followed it.

If the target turn is missing, MCP returns `CODEX_TURN_NOT_FOUND`. If the target
turn is terminal or belongs to another thread, MCP returns `INVALID_ARGUMENT`.

`fork_thread` requires `source_thread_id`. `message` is optional only for this
operation type. Without `message`, MCP completes the operation as soon as
app-server returns the forked thread id. With `message`, MCP starts the first
turn in the forked thread and the operation follows that turn to a terminal
state.

`fork_thread` does not participate in prompt duplicate detection because two
similar fork requests may be intentional. Pass `client_request_id` for strict
retry safety. Reusing the same `client_request_id` returns the same operation
and does not call `thread/fork` again. Calls without `client_request_id` create
new fork requests.

Inputs specific to `fork_thread`:

- `source_thread_id`: source thread to fork from.
- `message`: optional first user message for the forked thread.
- `cwd`: optional working directory override, inside `CODEX_ALLOWED_ROOTS`.
- `model`: optional model override.
- `approval_policy`: optional approval policy for the fork and first turn.
- `sandbox`: optional sandbox mode for the fork and first turn.
- `fork_config`: optional string fields `model_reasoning_effort` and
  `model_reasoning_summary` only. Other fields could bypass permission checks.
- `ephemeral`: default `false`.

Status payloads for `fork_thread` include normal operation fields plus:

- `forkState.accepted`
- `forkState.sourceThreadId`
- `forkState.forkedThreadId`
- `forkState.hasInitialMessage`
- `forkState.cwd`
- `forkState.model`
- `forkState.ephemeral`
- `forkState.turnId`

After fork creation, top-level `threadId` means the forked thread id. For a
fork-only operation, `nextRecommendedAction` is `read_forked_thread`. For a
fork with an initial message, running status uses `poll_turn_status`.

## Thread lifecycle management

Lifecycle tools call app-server maintenance methods for known threads. They do
not use `codex_submit_task` and do not create durable Codex turns.

Tools:

- `codex_archive_thread(thread_id, project_id=null, timeout_seconds=30,
  refresh_catalog=true)`
- `codex_unarchive_thread(thread_id, project_id=null, timeout_seconds=30,
  refresh_catalog=true)`
- `codex_start_thread_compaction(thread_id, project_id=null,
  timeout_seconds=30)`
- `codex_get_thread_compaction_status(action_id, include_events=false)`

`thread_id` must be known through the catalog, tracked turns, or hook history.
Unknown threads return `CODEX_THREAD_NOT_FOUND`. If the thread has an active
turn or pending interaction, MCP returns `CODEX_BUSY` and does not call
app-server.

Archive and unarchive return completed lifecycle audit actions after
app-server ACK. A successful call refreshes the catalog by default so read and
search tools see the archived state sooner.

Compaction is pollable. `codex_start_thread_compaction` calls
`thread/compact/start`, stores a lightweight lifecycle action, and returns:

- `actionId`
- `actionType="compact"`
- `threadId`
- `status="running"`
- `threadState`
- `nextRecommendedAction="poll_thread_compaction"`
- `recommendedPollAfterSeconds`
- `pollRecommended=true`

`codex_get_thread_compaction_status` returns `running` until MCP observes a
matching app-server `thread/compacted` event for the same thread. Completed
responses include `observedEventId` and `targetTurnId`. If the MCP-owned
app-server exits before that event is observed, the action becomes
`unknown_after_app_server_exit` with `nextRecommendedAction="inspect_diagnostics"`.

Public `thread/delete` is intentionally not exposed in this contract. It is a
destructive action and needs a separate confirmation and threat model.

## Plan workflows and recovery

`codex_start_plan_workflow` starts a durable Plan Mode workflow. Poll with
`codex_get_workflow_status`. The normal path is:

1. Start planning with `codex_start_plan_workflow`.
2. Poll until the workflow asks for plan review.
3. Approve with `codex_approve_plan` only after the plan is valid for the task.
4. Poll the same workflow until the final report is ready.

In configured mode only, an omitted sandbox uses at least `workspace-write`
for Plan Mode. `runtimePolicyAdjusted` marks a raised default. Explicit
`read-only` is never raised. The workflow reports the current operation's
`runtimePolicy`; use `planOperation` and `executionOperation` for each phase.

New policy receipts omit the legacy Plan-only fields `sandboxFloor`,
`sandboxPolicyAdjusted`, `approvalPolicyAdjusted`, and `adjustmentReason`.
Use `runtimePolicyAdjusted` and the requested, effective, and applied policy
fields instead. Historical receipts can still include the legacy fields; an
older receipt without applied values does not confirm the runtime's policy.

`latestPlan` includes quality fields:

- `planQuality`: `valid_plan`, `blocker`, `question`, `partial`,
  `needs_review`, or `unknown`.
- `quality`: same value for compact clients.
- `valid`: `true` only when MCP has a trusted usable plan artifact.

For Plan Mode, clients must read the plan from `latestPlan`. MCP does not treat
intermediate assistant text as `planOperation.finalReport`. When a compact plan
summary is useful, `planOperation.planArtifactSummary` contains the plan item
id, turn id, hash, quality, and truncated text.

`codex_approve_plan` rejects blocker, question, partial, and unknown plan
artifacts. A fallback assistant message is not treated as a valid plan unless it
contains an explicit plan artifact such as `<proposed_plan>...</proposed_plan>`.

`codex_get_workflow_status` also returns `workflowObservation` for recovery:

- `officialPlanTurnId`: turn currently attached to the workflow.
- `officialPlanQuality`: quality classification for that official plan.
- `expectedExecutionTurnId`: execution turn expected by the workflow, when known.
- `latestThreadTurnId`: latest turn known in the workflow thread.
- `threadAdvancedAfterOfficialTurn`: later turns exist in the same thread.
- `recoverableCandidateFound`: a later valid plan/report candidate was found.
- `candidatePlans`: candidate plans from the same thread with `turnId`,
  `planHash`, `quality`, `planQuality`, and `markdown`.
- `candidateReports`: future report candidates from the same observation pass.
- `importStatus`: transcript import status, when MCP refreshed tracking from a
  local transcript.

`threadAdvancedAfterOfficialTurn` is not set when the latest known turn is the
expected execution turn. It is only a drift warning for manual or untracked work
that happened after the official plan turn.

Workflow status also returns `workflowOperationQueueState` for the current
nested operation. If that operation is queued by a slot limit, top-level
`nextRecommendedAction` is `wait_for_worker_slot`. If it is queued by a resource
lock, the action is `wait_for_resource_lock`.

When `nextRecommendedAction == "adopt_candidate_plan"`, the client should show
the candidate to a human or policy engine, then call:

```json
{
  "tool": "codex_adopt_workflow_plan",
  "arguments": {
    "workflow_id": "WORKFLOW_ID",
    "candidate_turn_id": "CANDIDATE_TURN_ID",
    "candidate_plan_hash": "CANDIDATE_PLAN_HASH",
    "client_request_id": "CLIENT_RETRY_KEY"
  }
}
```

`codex_adopt_workflow_plan` updates the workflow's official plan turn and latest
plan hash without starting execution. It is idempotent for the same workflow and
candidate hash. After adoption, poll `codex_get_workflow_status` again and use
the normal approve path.

When a workflow has already failed or become orphaned
because of a bad runtime policy, use `codex_repair_issue` with
`action="retry_workflow_with_runtime_policy"`. The action defaults to
`dry_run=true`.

Dry run returns the planned request, runtime policy, and source workflow. With
`dry_run=false`, MCP creates a new workflow, links it to the old workflow, and
does not revive the old terminal turn. `codex_get_workflow_status` exposes the
link through `workflowRetryState`:

- `replacesWorkflowId`: source workflow replaced by this workflow.
- `replacedByWorkflowId`: replacement workflow for the current workflow.
- `retryOfWorkflowId`: original workflow id for the retry.
- `retryReason`: optional operator/client reason.
- `retryCreatedAt`: retry creation time.

Diagnostics may report:

- `workflow_thread_drift`: the thread has advanced after the official workflow
  turn.
- `workflow_recoverable_candidate_found`: a later valid candidate can be
  adopted.
- `invalid_plan_artifact`: the official plan is a blocker, question, partial
  artifact, or otherwise unsafe to approve automatically.

## Code review workflows

`codex_start_review_workflow` starts a durable pollable code review through
app-server `review/start`. It is a workflow tool, not a public
`codex_submit_task` operation type. Internally MCP stores a `review_start`
operation so retry, restart recovery, diagnostics, and final report extraction
use the same durable state model as other long-running work.

Inputs:

- `thread_id`: optional existing source thread. When present, default delivery
  is `detached`.
- `project_id` or `cwd`: used when MCP must create a service source thread.
  When no existing thread is passed, default delivery is `inline`.
- `target_type`: `uncommitted_changes`, `base_branch`, `commit`, or `custom`.
- `base_branch`: required for `target_type="base_branch"`.
- `commit_sha`: required for `target_type="commit"`.
- `commit_title`: optional title for commit review.
- `instructions`: required for `target_type="custom"`.
- `delivery`: optional `inline` or `detached`.
- `client_request_id`: strict start idempotency key.
- `model`, `sandbox`, and `approval_policy`: optional per-call overrides.
  Use `delivery="inline"` for permission overrides, configured defaults or
  local allowlists. A detached review cannot report its own thread policy;
  with native inheritance its applied fields remain unknown.

Target mapping to app-server:

- `uncommitted_changes` maps to `{ "type": "uncommittedChanges" }`.
- `base_branch` maps to `{ "type": "baseBranch", "branch": "..." }`.
- `commit` maps to `{ "type": "commit", "sha": "...", "title": "..." }`.
- `custom` maps to `{ "type": "custom", "instructions": "..." }`.

PR URLs and raw diffs are not separate v1 targets. Use a local checkout with
`base_branch`, or use `custom` instructions when the client has already prepared
the context.

Validation and safety:

- The source thread must be known through catalog, tracked turns, or hook
  history, unless MCP creates a service thread from `project_id` or `cwd`.
- `cwd` must be inside `CODEX_ALLOWED_ROOTS`.
- If the source thread has an active turn or pending interaction, MCP returns
  `CODEX_BUSY` and does not call app-server.
- Review workflows do not write files by themselves, but they run inside the
  selected Codex sandbox and approval policy.

`codex_start_review_workflow` returns a fast workflow ack with:

- `workflowId`
- `workflowKind="code_review"`
- `phase`
- `status`
- `reviewOperationId`
- `currentOperationId`
- nullable `reviewSourceThreadId`, `reviewThreadId`, and `reviewTurnId`
- `reviewTarget`
- `reviewDelivery`
- `nextRecommendedAction`

Poll with `codex_get_workflow_status`. Review workflow status includes:

- `reviewOperation`
- `reviewTurn`
- `reviewTarget`
- `reviewDelivery`
- `finalReport`
- `pendingInteractions`
- `currentOperationId`
- `reviewOperationId`
- `reviewSourceThreadId`
- `reviewThreadId`
- `reviewTurnId`

Phases include `queued`, `starting_thread`, `starting_review`, `reviewing`,
`recovery_pending`, `completed`, `failed`, and `orphaned`. Recommended actions
are `wait_review`, `read_review_report`, `answer_pending_interaction`, and
`inspect_diagnostics`.

`codex_get_operation_status` for the internal `review_start` operation includes
`reviewState`:

- `reviewState.accepted`
- `reviewState.sourceThreadId`
- `reviewState.reviewThreadId`
- `reviewState.reviewTurnId`
- `reviewState.target`
- `reviewState.delivery`
- `reviewState.startAttempted`

If the `review/start` receipt is missing or a detached review does not identify
its own thread, a worker restart does not prove the review stopped. Only inline
reviews can fall back to the source thread. The operation stays in
`recovery_pending` with its claim held until evidence resolves it.
The original owner can still bind a matching late receipt. Poll the existing
`reviewOperationId`; do not start a second review.

When the review turn completes, MCP extracts the final assistant message into
`finalReport`. Valid JSON is exposed as structured report data. Plain text is
kept as readable `finalReport.text` with `threadId`, `turnId`, and
`readFullVia`.

## Workflow thread goals

`codex_start_plan_workflow` can mirror an explicit high-level goal into the
Codex thread through app-server `thread/goal/set`.

Inputs:

- `goal`: optional objective text. If omitted, MCP does not write a thread goal.
- `goal_token_budget`: optional positive integer passed as `tokenBudget`.
- `goal_completion_action`: `clear`, `set_complete`, or `leave`. Default
  `clear`.
- `goal_completion_objective`: optional objective used with `set_complete`.

Goal sync starts after the workflow has a `threadId`, but normal workflow polling
is passive. `codex_get_workflow_status` does not call app-server goal methods
unless the caller passes `refresh_live_goal=true`.

When `refresh_live_goal=true`, MCP performs best-effort sync and returns:

- `threadGoal.configured`
- `threadGoal.managed`
- `threadGoal.syncState`
- `threadGoal.completionAction`
- `threadGoal.desiredObjective`
- `threadGoal.tokenBudget`
- `threadGoal.currentGoal`
- `threadGoal.lastSyncedAt`
- `threadGoal.clearedAt`
- `threadGoal.lastError`
- `threadGoal.available`
- `threadGoal.liveRefreshPerformed`

Common `syncState` values:

- `not_configured`: no explicit `goal` was supplied.
- `pending_thread`: goal is stored, but the workflow thread is not known yet.
- `active`: MCP set the app-server thread goal.
- `cleared`: MCP cleared its managed goal after completion.
- `complete`: MCP marked the managed goal complete after completion.
- `left`: MCP left the managed goal unchanged after completion.
- `external_override`: the current app-server goal no longer matches MCP's
  managed goal, so MCP skipped completion cleanup.
- `unsupported`: the local app-server does not support the goal method.
- `error`: app-server goal sync failed without failing the workflow.

MCP does not auto-generate goals from prompt or title. It redacts and truncates
goal text in public status and workflow events.

Clients should keep frequent polling passive. Use `refresh_live_goal=true` only
for an explicit goal sync check or a repair flow.

## Stalled turn supervision

MCP reports stalled turns in `codex_health_summary.stallSupervisor` without
calling app-server:

- `mode`: `diagnose_only` (default) or the deprecated `interrupt` setting
- `timeoutSeconds`: configured inactivity threshold
- `stalledTurnCount`
- `stalledTurns`
- `automaticInterruptEnabled`
- `nextRecommendedAction`

The threshold defaults to `CODEX_MCP_TURN_STALL_TIMEOUT_SECONDS=900`. The
snapshot excludes currently observed turns and pending interactions.
`automaticInterruptEnabled` is always false. For older configurations,
`CODEX_MCP_STALLED_TURN_ACTION=interrupt` and its JSON equivalent produce a
startup warning. Both `mode` and `configHints.stalledTurnAction` echo the
configured value for v1 clients; neither requests an interrupt.
The diagnostic threshold is not a runtime
deadline. Collect diagnostics and preview repairs with `dry_run=true` before
intervening.

## Session results

For a settled Codex or Pi task, `codex_get_operation_status` can return
`sessionResult` independently of `finalReport`, for example:

```json
{"status":"completed","sessionResult":{"produced":true,"source":"artifact"}}
```

Read `status` first. An explicit error or interruption takes precedence over
partial output. A completed task needs output from the same attempt: nonblank
assistant text, a completed plan, tool output or an artifact. The respective
`source` values are `assistant`, `plan`, `tool` and `artifact`. No specific wording
or JSON shape is required. A settled task without output returns
`status="failed"`, `lastError="no_session_result"`, `produced=false` and a null
source. Progress updates, prompt receipts and earlier turns do not qualify.

Delivery is evaluated before truncation and is not a review decision.
Do not require this field while waiting for settlement, or for control
acknowledgements such as a message-free fork or a Pi command handled without
starting a task.

## Observed actions

For a terminal operation with action receipts from the matching Codex turn
or Pi attempt, `codex_get_operation_status` also returns `executionEvidence`.
Missing evidence means no usable observations, not a successful test run.

```json
{
  "executionEvidence": {
    "truncated": false,
    "actions": [{
      "kind": "command", "command": null, "test": "pnpm test",
      "outcome": "succeeded", "exitCode": 0, "durationMs": 560,
      "observedAt": "2026-12-20T12:01:03.123000+00:00"
    }]
  }
}
```

Each entry records a kind, outcome and first observation time. Starts and
exits are joined by item ID; a start alone has an unknown outcome. Command and test
labels are allowlisted; exit code and duration are nullable. This projection
does not include arguments, arbitrary command lines, tool payloads or output.
It retains at most 64 actions; when `truncated` is true, `earlierTests`
summarizes test evidence outside the retained window. Only recognized direct
test commands with observed successful exits count as passed. A session can
produce a report even if tests failed or no tests were observed.

## Structured final reports

`codex_submit_task`, `codex_approve_plan`, and compatibility
`codex_execute_plan` accept optional `output_schema`.

The field must be a JSON object. MCP validates that it is serializable, non
empty, within the size limit, and compatible with Codex strict structured
outputs before it calls app-server. Object schemas must set
`additionalProperties` to `false`. Invalid schemas return `INVALID_ARGUMENT`
and do not start a Codex turn.

Supported operation types:

- `start_chat`, `send_message`, and `execute_plan`: `output_schema` is passed to
  app-server `turn/start` as `outputSchema`.
- `fork_thread`: `output_schema` is accepted only when the fork request also has
  an initial `message`.
- `steer_turn`: `output_schema` is rejected because `turn/steer` does not start
  a final-answer turn.
- `codex_start_plan_workflow`: planning turns do not accept `output_schema`.
  Use `codex_approve_plan(..., output_schema={...})` for execution output.

Status output does not echo the raw schema. It exposes:

- `outputSchemaState.provided`
- `outputSchemaState.applied`
- `outputSchemaState.schemaHash`
- `outputSchemaState.schemaChars`
- `outputSchemaState.parseStatus`
- `outputSchemaState.structuredStatus`

When a turn completes with assistant text, MCP stores the report in the
operation row. Workflow execution also copies it into the workflow row.

`codex_get_operation_status` and `codex_get_workflow_status` may return:

- `finalReport.text`: readable final assistant text, truncated by the requested
  message budget.
- `finalReport.summary`: same compact text for clients that expect a summary
  field.
- `finalReport.structured`: parsed JSON object when the final message is valid
  JSON or contains a fenced `json` block. Otherwise `null`.
- `finalReport.structuredStatus`: `parsed` or `not_available`.
- `finalReport.structuredParseStatus`: `valid_json`, `plain_text`, or `empty`.
- `finalReport.schemaHash`: hash of the requested `output_schema`, when
  provided.
- `finalReport.threadId`, `finalReport.turnId`, and `finalReport.readFullVia`.

Plain text remains a valid final report. MCP does not extract hidden
chain-of-thought, and final reports do not include raw tool payloads or command
output.

## Turn progress journal

`codex_get_turn_status` and `codex_get_operation_status` return compact progress
data for tracked app-server turns by default.

Inputs:

- `progress_events`: number of recent progress events to return. Default `10`,
  max `100`. Use `0` to omit the progress block.
- `progress_max_chars`: max text returned for one progress event. Default
  `2000`.

Status payloads may include:

- `progressEvents`
- `progressEventCount`
- `latestProgressAt`
- `tokenUsage`
- `modelReroutes`
- `warnings`

`tokenUsage` in public status is coarse and redacted. It uses band fields such
as `totalTokensBand`, `inputTokensBand`, and `outputTokensBand` instead of exact
counts. Exact token counters are not part of the public status contract.

Supported progress sources:

- `item/agentMessage/delta`
- `item/plan/delta`
- `item/reasoning/summaryPartAdded`
- `item/reasoning/summaryTextDelta`
- `thread/tokenUsage/updated`
- `model/rerouted`
- `warning`
- `configWarning`
- `guardianWarning`

`turn/diff/updated` is stored as safe metadata only. MCP keeps diff size and
line counts, but not the unified diff text. The progress journal also avoids raw
tool payloads and command output by default. It records only app-server-visible
progress summaries and does not expose hidden chain-of-thought.

`codex_collect_diagnostics` includes the same data in `progressJournal` and adds
progress entries to `timeline` with `source="turn_progress"`.

## Runtime capabilities

`codex_get_runtime_capabilities` is a read-only inventory endpoint for MCP
clients that need to understand the local Codex runtime before starting work.
It may start the MCP-owned app-server if it is not already running.

Input fields:

- `refresh`: default `false`. When `true`, bypasses the in-memory cache.
- `cwd`: optional working directory used for permission profile, hooks, and
  skills resolution. It must be inside `CODEX_ALLOWED_ROOTS`.
- `timeout_seconds`: per-method timeout. Default `2`, max `30`.
- `include_models`: default `true`.
- `include_hooks`: default `true`.
- `include_skills`: default `true`.
- `include_account`: default `true`. When `false`, skips all account, usage,
  and rate-limit inventory calls.

The tool caches one snapshot for five minutes per `cwd` and include-flag set.
Inventory calls are best effort. A timeout or error in one app-server method
does not fail the whole tool. The response stays `ok=true` and reports the
method state in `methodResults`.

In `client` mode, the client process does not start a local app-server for live
inventory. The default response is passive and may include
`runtimeCapabilities.workerRuntimeSnapshot` plus `cacheSource="worker_registry"`
when a worker heartbeat is available. With `refresh=true`, MCP enqueues a
worker command and returns `refreshCommandId`; clients poll
`codex_get_worker_command_status` to read the command result.

Top-level result fields:

- `runtimeCapabilities`
- `cacheState`
- `methodResults`
- `warnings`
- `refreshCommandId`, only when a client-mode refresh command was queued.
- `recommendedPollAfterSeconds=0`
- `pollRecommended=false`

`runtimeCapabilities` includes:

- `status`: `ok`, `partial`, or `unavailable`.
- `cacheSource`: source of the returned snapshot, such as `worker_registry`,
  `worker_command`, or local process cache.
- `workerRuntimeSnapshot`: compact worker registry data in client mode.
- `appServer`: process state plus redacted initialize metadata.
- `schemaMethods`: compact static method manifest with source, version, hash,
  method count, and method names.
- `models`: `id`, `model`, `displayName`, `isDefault`, `hidden`,
  `inputModalities`, reasoning effort fields, and service tier count.
- `permissionProfiles`: `id` and `description`.
- `sandboxReadiness`: Windows sandbox readiness status.
- `hooks`: counts grouped by cwd, event, source, trust, enabled state, and
  handler type. Raw hook commands and source paths are not returned.
- `skills`: counts grouped by cwd, scope, and enabled state. Skill names may be
  returned, but absolute paths are not returned.
- `modelProviderCapabilities`: `webSearch`, `imageGeneration`, and
  `namespaceTools`.
- `accountStatus`: `authenticated`, `requiresOpenaiAuth`, `accountType`,
  `planType`, `emailPresent`, and `identityRedacted=true`.
- `accountUsage`: availability, daily bucket count, and coarse bands for
  lifetime usage, peak daily usage, streaks, and longest turn duration.
- `rateLimits`: credit availability, unlimited flag, rate-limit reached state,
  safe used percentages, reset/window minutes, bucket count, and redacted bucket
  identities.

The account blocks never return raw email, account identifiers, credit balance,
spend-control `limit` or `used`, daily usage dates, daily bucket values, exact
usage counts, or raw rate-limit ids. Public bucket ids such as `codex` may be
shown; other bucket identities are represented by a short hash.

`codex_health_summary.runtimeCapabilities` contains only a compact subset from
the last collected runtime snapshot: status, cache age, model count, default
model, sandbox readiness, provider capabilities, account authentication state,
account and plan type, rate-limit reached state, credits availability, usage
availability, and warning count. Health summary does not collect inventory on
its own and does not include identity fields, balances, or exact usage values.

## Project preflight

`codex_preflight_project_run` is a read-only guard for long-running work. It is
meant for clients that need a quick "can I start this run?" answer before
submitting a plan workflow, review workflow, or durable operation.

Inputs:

- `project_id`: optional project id from `codex_list_projects`.
- `cwd`: optional project root. If both `project_id` and `cwd` are present,
  `cwd` must match the allowed project path.
- `model`: optional model the client plans to use.
- `sandbox`: optional sandbox mode the client plans to use.
- `approval_policy`: optional approval policy the client plans to use.
- `workflow_kind`: optional hint such as `plan_then_execute` or `code_review`.
- `live_probe`: default `false`. When `true`, MCP starts a tiny safe Codex turn
  with marker `MCP PREFLIGHT / DO NOT MODIFY FILES`.
- `timeout_seconds`: short timeout for runtime inventory.

Result fields:

- `status`: `ready`, `degraded`, or `failed`.
- `checks`: machine-readable checks for path, allowed roots, Codex home, auth,
  hooks, runtime inventory, and optional live probe.
- `runtimeCapabilities`: compact runtime subset.
- `probeOperation`: durable operation ack when `live_probe=true`.
- `nextRecommendedAction`: `start_run`, `inspect_warnings`, or `fix_environment`.
- `pollRecommended=false`.

Preflight does not replace `codex_get_runtime_capabilities`; it combines the
checks an MCP client needs before starting a project run.

## Agent guidance

Status, diagnostics, preflight, repair, and selected structured error responses
may include these additive fields:

- `agentGuidance`
- `agentGuidanceText`
- `recoveryAttemptState`

`agentGuidance.schemaVersion` is `agent-guidance/v1`.

`agentGuidance.problemState` is one of:

- `wait`
- `recoverable`
- `needs_input`
- `blocked`
- `fatal`
- `no_action`

`agentGuidance.instructions` is the preferred automation contract for
MCP clients. Each instruction includes a `kind`, optional `toolName`,
redacted `arguments`, `reason`, `expectedOutcome`, `risk`, `dryRunFirst`,
`requiresHuman`, `stopIf`, and `continueIf`.

`agentGuidance.loopGuard` prevents recovery loops. The guard key is stable for
the same problem scope and action. Default limits:

- same repair action on the same scope: two attempts per two hours;
- app-server restart on the same scope: two attempts per 30 minutes;
- workflow runtime retry from the same workflow: two retries per 24 hours;
- forced or destructive actions: one failed forced attempt blocks further
  automatic recovery.

When `loopGuard.allowed=false`, the client must stop automatic recovery for that
scope, collect diagnostics, and ask a human. Status and diagnostic methods never
execute repair by themselves. `codex_repair_issue(dry_run=false)`,
`codex_restart_app_server`, and `codex_interrupt_turn` record guarded attempts.
Dry runs are recorded for audit but do not consume the retry budget.

Known guidance rules:

- active duplicate prompt: poll the existing operation;
- `CODEX_TIMEOUT` with a `client_request_id`: poll first, then retry only with
  the same id if needed;
- failed Plan Mode with sandbox evidence: check the Codex configuration in
  inheritance mode, or run `retry_workflow_with_runtime_policy` as a dry run
  first with MCP-managed policy;
- app-server unavailable while turns are active: collect diagnostics before
  restart;
- pending interaction: answer or expire it, do not restart the turn;
- auth or rate limit problem: wait or ask a human;
- invalid argument, missing project, missing thread, or missing turn: fix the
  payload or configuration before retrying.

## Diagnostics and analysis

`codex_collect_diagnostics` and `codex_analyze_issue` are scoped-first. If the
request includes `operation_id`, `workflow_id`, `thread_id`, or `turn_id`, exact
matches are ranked before same-thread, same-project, recent global, and
historical findings.

Diagnostics responses may include:

- `scopedFindings`: findings that match the requested scope and should drive the
  next action.
- `backgroundFindings`: nearby or historical findings that are useful context
  but should not override scoped evidence.
- `evidenceTruncated`: true when the result hit evidence size or time caps.

Routine analysis does not fetch raw diagnostic payloads. Even with
`include_evidence=true`, `codex_analyze_issue` returns compact evidence refs:
event id, method or category, timestamp, related operation/workflow/thread/turn
ids, and a redacted summary. It does not return raw command output, directory
listings, account data, tokens, full local paths, or full prompts.

Default caps keep analysis suitable for agent loops:

- `event_limit=50`;
- `timeline_limit=50`;
- max evidence text per item is 500 characters;
- soft analysis time budget is 10 seconds.

When `evidenceTruncated=true`, the preferred next action is targeted
diagnostics for the same operation, workflow, thread, or turn. Do not switch to
broad raw logs unless a human explicitly asks for them.

## Compatibility tools

These tools remain available for UI support, direct reads, diagnostics, and old
clients, but new long-running write paths should use durable operations and
workflows:

- `codex_start_chat`
- `codex_send_message`
- `codex_execute_plan`
- `codex_list_projects`
- `codex_list_project_chats`
- `codex_list_active_chats`
- `codex_search_chats`
- `codex_get_chat_status`
- `codex_get_chat`
- `codex_get_turn_status`
- `codex_restart_app_server`
- `codex_get_app_server_status`
- `codex_get_diagnostic_logs`
- `codex_analyze_issue`

Low-level write compatibility tools return after `turn/start`. Prefer
`codex_submit_task` and polling for retry safety.

`codex_list_projects` is compact by default. Inputs:

- `compact`: default `true`.
- `limit`: default `200`, max `1000`.
- `refresh`: default `false`.
- `include_private_details`: default `false`; when `true`, the response includes
  local paths and normalized path keys.
- `roots`: optional root filters.

The response includes `cacheState`, `totalCount`, `returnedCount`, `truncated`,
and `compact`. Compact mode is intended for startup and polling loops.
The five-second threshold in `cacheState` reports slow calls; it does not
interrupt the catalog refresh.

`codex_search_chats` enforces the requested `index_time_budget_seconds` as an
end-to-end refresh budget. When refresh work cannot finish inside that budget,
the response is partial and includes `index_status.time_budget_exhausted=true` with
`nextRecommendedAction="retry_without_refresh_or_increase_budget"`.

`codex_get_chat_status` and `codex_get_chat` prefer fresh tracked turn and hook
history data before legacy `_kb_history`. Fresh threads can therefore return
`source="tracked_turn"`, `source="hook_history"`, or
`source="tracked_turn+hook_history"` instead of `CODEX_THREAD_NOT_FOUND` while
the catalog catches up.

For `codex_get_chat`, select a range and inspect `pagination.range_used`,
`has_more_before` and `has_more_after`. This range response does not have
list cursors. List and search endpoints still return their own `next_cursor`.

## Version block

`codex_health_summary.version` contains:

- `serverName`
- `serverVersion`
- `contractVersion`
- `toolSurfaceHash`
- `guideVersion`
- `guideHash`
- `recommendedStartupFlow`
- `recommendedStartupTool`
- `recommendedPrimaryWriteTool`
- `stableToolCount`
- `compatibilityToolCount`
- `stableTools`
- `compatibilityTools`
- `generatedAt`

`toolSurfaceHash` is a SHA-256 hash over tool names, descriptions, input/output
schemas, contract groups, and `codexMcp` tool annotations. `guideHash` is a
SHA-256 hash over the machine-readable agent guide. Both are compatibility
probes, not security signatures.

## Agent self-description

Every tool has `annotations.codexMcp`:

- `role`: one of `primary_write`, `poll_status`, `workflow`, `diagnostics`,
  `lifecycle`, `compatibility`, or `read_only`.
- `preferred`: whether a new agent should prefer this tool over compatibility
  alternatives.
- `nextTools`: ordered follow-up calls.
- `avoidWhen`: compact warnings.
- `idempotency`: `required`, `recommended`, or `not_applicable`.
- `passiveRead`: whether the tool is expected to be storage/cache only.
- `mayStartTurn`: whether the tool can start or affect a Codex turn.

The guide also exposes `capabilityMap`, `usageFlows`, `globalRules`, and
`runtimeLimits`. Agent guidance instructions include `guideAction` and
`guideFlow`, so clients can connect a problem response to the same usage flow
they saw during discovery.

## Hook history block

`codex_health_summary` and `codex_collect_diagnostics` include a compact
`hookHistory` block:

- `enabled`
- `status`
- `installed`
- `events`
- `hooksJson`
- `configPath`
- `dbWritable`
- `threadCount`
- `turnCount`
- `messageCount`
- `lastHookEventAt`
- `warnings`

Top-level compatibility aliases are also returned: `hookHistoryStatus`,
`lastHookEventAt`, `hookInstalled`, and `hookDbWritable`.

Health summary focuses on current readiness. Historical stale operations,
premature terminal rows, and old orphaned workflows are returned in
`historicalDebt`. They do not change current readiness unless the request is
scoped to that operation, workflow, thread, or turn. Use targeted cleanup or
diagnostics for `historicalDebt.nextRecommendedAction="run_targeted_cleanup"`.

Read/status tools may return these source values in addition to older values:

- `hook_history`
- `app_server+hook_history`
- `transcript+hook_history`
- `mixed`

Legacy `_kb_history` remains a fallback, but public installations should use:

```powershell
codex-control-plane-mcp-hooks install --state-db <PATH>
```

The hook installer stores `stateDb` as an absolute path even when `<PATH>` is
relative.

For write operations launched through `codex-app-server`, MCP mirrors the
accepted prompt, visible assistant messages, and turn status into the same hook
history tables. External Codex hooks remain the independent journal for normal
Codex user turns. The app-server mirror covers orchestrator-managed turns when
app-server does not run user hook commands.

## Stable error codes

Common stable error codes include:

- `INVALID_ARGUMENT`
- `CODEX_DUPLICATE_PROMPT_ACTIVE`
- `CODEX_BUSY`
- `CODEX_TIMEOUT`
- `CODEX_APP_SERVER_UNAVAILABLE`
- `CODEX_PENDING_INTERACTION_NOT_FOUND`
- `CODEX_PENDING_INTERACTION_UNAVAILABLE`
- `CODEX_THREAD_NOT_FOUND`
- `CODEX_TURN_NOT_FOUND`
- `CODEX_PROJECT_NOT_FOUND`
- `CODEX_TRANSCRIPT_NOT_FOUND`
- `CODEX_SEND_FAILED`
- `CODEX_SUMMARY_FAILED`

Clients should branch on `error.code` and treat `error.retryable` as the retry
hint. Human-readable `message` text is not a stable parsing target.

## Operational rules

- Do not mutate Codex internal SQLite or transcript files through MCP.
- Use app-server for write/control operations.
- For strict retry idempotency, pass `client_request_id`.
- Poll durable operations/workflows instead of holding long `tools/call` requests open.
- Do not run risky repairs without explicit `dry_run=false`; forced paths also require `force=true`.
- Prefer `refresh_catalog_and_history`; `refresh_catalog_and_kb` remains a compatibility alias.
