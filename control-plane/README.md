# Codex Control Plane MCP

English | [Русский](README.ru.md)

<!-- mcp-name: io.github.aresyn/codex-control-plane-mcp -->

[![Node.js](https://img.shields.io/badge/Node.js-24.2%2B-green.svg)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-stdio-green.svg)](docs/API_CONTRACT.md)

<p align="center">
  <img src="assets/repo_image.png" alt="Codex Control Plane MCP" width="100%">
</p>

Reliable Codex Desktop automation for long tasks.

In the combined Codex workspace, use `gpt-repo delegate run 'your prompt'`
inside a Git worktree for local execution without MCP registration. The
workspace root README covers setup and the Bridge-bound `gpt-repo plane worker`.
The standalone MCP setup below is still supported.

`codex-control-plane-mcp` turns Codex Desktop and `codex-app-server` into a
durable worker that an MCP client can drive safely. Send a task, get an
`operationId` or `workflowId` right away, poll until the work finishes, approve
Plan Mode when needed, then read the final report.

The server handles the awkward parts that thin wrappers usually leave to the
caller: app-server startup, thread and turn creation, retry safety, duplicate
prompt protection, Plan Mode, approvals, local history, diagnostics, and repair.

The server is useful for local orchestrators that need Codex Desktop to do
long-running work without holding one MCP call open for hours.

## The short version

```text
MCP client / orchestrator
  -> submit a task or start a Plan Mode workflow
  <- receive operationId or workflowId immediately
  -> poll status
  -> answer approvals or approve the plan
  <- read final report, diagnostics, threadId, and turnId
```

That gives you a simple contract:

- no multi-hour MCP calls;
- no duplicate Codex turns after a client retry;
- no blind fire-and-forget task submission;
- a local SQLite record of operations, workflows, turns, hooks, and diagnostics.

## Why not just call Codex directly?

| Capability | Thin Codex wrapper | Codex Control Plane MCP |
|---|---:|---:|
| Multi-hour tasks | blocking / fragile | durable async operation |
| Client timeout recovery | manual | retry-safe `client_request_id` |
| Duplicate turn protection | no | active prompt detection |
| Plan Mode workflow | human / manual | pollable workflow state |
| Approvals and questions | blocking / opaque | pending interactions API |
| Restart recovery | ad hoc | persisted operation state |
| Diagnostics | logs only | health, diagnostics, repair tools |

For a more detailed decision guide, see
[docs/THIN_WRAPPERS.md](docs/THIN_WRAPPERS.md).

## Current support

- Full live target: Windows with Codex Desktop and `codex-app-server`.
- CI runs local fixture tests and protocol checks on Linux and Windows. These
  checks do not exercise live models. macOS is not in the CI matrix.
- Local-first: not intended to be exposed as a public network service.

## Security model

This is a local-first control plane for trusted Codex Desktop environments.

Do not expose it as a network service without authentication.

Recommended first-run posture:

- use `read-only` for untrusted repositories;
- use `on-request` approval when testing new workflows;
- when MCP manages the policy, it raises a Plan Mode `read-only` sandbox to
  `workspace-write` and reports the adjustment. This does not happen in
  [inheritance mode](#native-permission-inheritance);
- keep `state/`, `logs/`, `.env`, and `.codex/` private.

## What it does

- Durable async queue for Codex write operations.
- Retry-safe `client_request_id` handling.
- Active duplicate prompt detection.
- SQLite leases and heartbeats for competing MCP processes.
- Recovery after MCP restart during `thread/start` or `turn/start`.
- Durable `turn/steer` for adding context to an active turn without creating a second turn.
- Durable `thread/fork` for branching an existing thread, with or without an initial message.
- Plan Mode workflows: start plan, poll, approve, execute, read final report.
- Plan Mode runtime floor under MCP-managed policy: `workspace-write`, with
  `runtimePolicyAdjusted` in status when MCP raises a `read-only` request.
- Code review workflows through app-server `review/start`, with polling and final report capture.
- Structured final reports with `output_schema`.
- Thread lifecycle tools for archive, unarchive, and pollable compaction.
- Workflow goal sync with Codex Desktop thread goals.
- Image and local image inputs for turns that start through `turn/start`.
- Pending approvals and questions exposed as pollable MCP state.
- Turn interrupts by `threadId`/`turnId`, `operationId`, or `workflowId`.
- Runtime inventory for models, permission profiles, sandbox readiness, hooks, skills, provider features, account status, usage bands, rate-limit state, and supported app-server methods.
- Health checks, diagnostics, issue analysis, and dry-run repairs.
- MCP-owned hook history in SQLite for search, summaries, and fallback reads.
- Redacted app-server progress journal for deltas, warnings, model reroutes, and token usage.
- Structured MCP errors that automation code can branch on.

Codex write and control actions go through `codex-app-server`. The server does not
mutate Codex internal SQLite databases or transcript files.

## Install

The control plane is written in TypeScript. It uses Node.js **24.2.0 or newer**
(including built-in SQLite), with no runtime npm dependencies. Use a current
Node 24 release with Corepack to build from the workspace root:

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm --dir control-plane run build
cd control-plane
```

The commands below run from `control-plane/`. For the combined CLI, also
build Bridge as described in the [workspace README](../README.md). Running
real tasks requires a separately configured Codex or Pi installation.

### Private package and offline installation

The package is private. [CI](../.github/workflows/ci.yml) builds an npm-format
archive, not a public registry release. To create one yourself after setup:

```powershell
corepack pnpm pack --out ./dist/control-plane.tgz
```

Copy the archive to the destination machine. With Node.js and npm already
available, run this from the directory containing `control-plane.tgz`:

```powershell
npm install --prefix "$HOME\tools\control-plane" --offline --no-audit --no-fund ./control-plane.tgz
```

The five commands are in `$HOME\tools\control-plane\node_modules\.bin`.
You can also invoke Node directly. For the installed package, the files below
are relative to `$HOME\tools\control-plane\node_modules\codex-control-plane-mcp`.

| Installed command | Node entrypoint |
| --- | --- |
| `codex-control-plane-mcp` | `node dist/server.js` |
| `codex-control-plane-mcp-worker` | `node dist/worker.js` |
| `codex-control-plane-mcp-local` | `node dist/local_cli.js` |
| `codex-control-plane-mcp-admin` | `node dist/admin.js` |
| `codex-control-plane-mcp-hooks` | `node dist/hook_installer.js` |

### Migrating an existing installation

1. Finish active work, stop old workers and MCP clients, then back up the
   SQLite state. Do not operate both implementations against a live queue.
2. Keep the same `CODEX_HOME`, absolute `CODEX_MCP_STATE_DB`, project grants
   and permission mode. The Node server opens the existing database directly.
   Put state and logs in a private, writable directory outside the installation.
3. Replace old launcher paths (including `.venv` paths) in clients and service
   definitions. Remove obsolete `CODEX_WORKSPACE_PLANE_BIN` overrides. Reinstall
   journal hooks with the same state DB, then restart Codex and the worker.
4. Check `codex_get_worker_status` and poll existing operation IDs. Do not
   resubmit tasks just because a process restarted.

The first start adds a nullable project path to each hook turn. Older hook
records remain readable in standalone history, but project-bound recovery
cannot use them as proof of completion: a thread's current directory may
have changed since the recorded turn.

## MCP client config

To print a standalone config **without installing hooks**:

```powershell
node dist/admin.js print-config --state-db "$HOME\.codex-control-plane\state.sqlite3" --projects-root "$HOME\Projects"
```

The generated standalone config names `codex-control-plane-mcp` on `PATH`.
If you use a checkout or your client cannot run npm shims, specify Node
and the absolute JavaScript path instead. Replace the example paths:

```json
{
  "mcpServers": {
    "codex-control-plane-mcp": {
      "command": "node",
      "args": ["C:\\tools\\codex-workspace\\control-plane\\dist\\server.js"],
      "env": {
        "CODEX_PROJECTS_ROOT": "C:\\Users\\you\\Projects",
        "CODEX_ALLOWED_ROOTS": "C:\\Users\\you\\Projects",
        "CODEX_MCP_STATE_DB": "C:\\Users\\you\\.codex-control-plane\\state.sqlite3",
        "CODEX_CONTROL_PLANE_MCP_LOG": "C:\\Users\\you\\.codex-control-plane\\server.log"
      }
    }
  }
}
```

See [MCP client examples](examples/mcp-client-configs.md) for Claude Desktop,
Cursor, VS Code-style clients, installed packages and central worker mode.

## Central worker mode

The default `inline` mode is still the simplest setup: one MCP process can submit
and execute operations. For setups with several MCP clients, use a central
worker instead.

Recommended local shape:

- every MCP client uses the same `CODEX_HOME` and `CODEX_MCP_STATE_DB`;
- MCP client entries run with `CODEX_MCP_EXECUTION_MODE=client`;
- one long-running `codex-control-plane-mcp-worker` process owns
  Codex App Server and enabled Pi RPC processes, leases, queue slots, and
  resource locks;
- clients call `codex_submit_task`, then poll status. They do not execute queued
  operations themselves.

Run the worker with the same configuration as the clients (replace the paths):

```powershell
$env:CODEX_MCP_EXECUTION_MODE = "worker"
$env:CODEX_MCP_STATE_DB = "$HOME\.codex-control-plane\state.sqlite3"
$env:CODEX_CONTROL_PLANE_MCP_LOG = "$HOME\.codex-control-plane\worker.log"
$env:CODEX_PROJECTS_ROOT = "$HOME\Projects"
$env:CODEX_ALLOWED_ROOTS = $env:CODEX_PROJECTS_ROOT
node dist/worker.js
```

Safe observation mode, useful before switching a live gateway:

```powershell
node dist/worker.js --observe
```

Concurrency defaults:

```text
CODEX_MCP_MAX_ACTIVE_TURNS_GLOBAL=4
CODEX_MCP_MAX_ACTIVE_TURNS_PER_PROJECT=3
CODEX_MCP_MAX_ACTIVE_TURNS_PER_AGENT=3
CODEX_MCP_MAX_ACTIVE_TURNS_PER_THREAD=1
CODEX_MCP_MAX_ACTIVE_WRITE_TURNS_PER_PROJECT=1
CODEX_MCP_MAX_APP_SERVER_PENDING_REQUESTS=8
```

For write turns in the same project, pass `resource_keys` to
`codex_submit_task`. Without them, `workspace-write` and `danger-full-access`
turns take a broad project write lock. To run concurrent writers, set
`CODEX_MCP_MAX_ACTIVE_WRITE_TURNS_PER_PROJECT` above 1 and use disjoint keys.
Each active writer counts once, regardless of the number of keys.

New status tools:

- `codex_get_worker_status`
- `codex_get_queue_status`
- `codex_get_concurrency_status`
- `codex_get_worker_command_status`

`codex_get_worker_status` accepts `runner` (`codex_app_server` by default,
or `pi_rpc`). Check `admission.ready` and `admission.reason`, not just the
presence of a process. A scheduling Worker must report a usable launcher,
matching configuration and a heartbeat less than 20 seconds old. Readiness
does not reserve capacity or prove that a particular turn is alive. Upgrade
the Worker and client together: older Workers do not report capabilities.
Drain the queue before changing versions or permission settings; non-default
approval and sandbox defaults now participate in the fingerprint.

Bridge requests `worker_admission="require_compatible"` on first submission.
The database transaction rechecks readiness before creating new work.
`"existing_only"` requires a `client_request_id` and never creates a missing
operation. Omitting this flag preserves the low-level offline queue.
`queueState.workerCompatibility` compares the original submitter with the
Workers, whereas `configRecoveryState` compares it with the current reader.

Local SQLite contention is not an MCP timeout. Ordinary writes and transaction
acquisition use 100 ms native waits, at most three retries and a 450 ms total
budget. On contention, check `CODEX_STATE_BUSY` with
`error.details.category="sqlite_busy"`, or JSON-RPC `-32010` during startup.
The diagnostic log reports lock wait and retry count without SQL or arguments.
Irreplaceable runtime receipts can wait asynchronously for up to five seconds
in arrival order, including time in the queue. Only acquiring the write lock
is retried, never the runtime call. Persistent contention can still prevent
heartbeats or receipts from being recorded. Missing evidence is not a
confirmed process exit or a reason to reissue work.

`codex_get_operation_status` also returns `queueState`, `workerState`,
`slotState`, and `resourceLockState`. A running turn has
`slotState.claimed=true` and a `slotClaim` with the worker id, slot type, and
claim time. `codex_get_queue_status` separates queued work from running turn
operations, auxiliary operations, active turn slots, and lock conflicts.

Read `executionObservation` alongside `status`. A worker heartbeat does not
confirm a particular turn. With `phase="recovery_pending"`, the recorded status
may still be `running` even though the current status is unknown. Keep the same
operation ID; do not resubmit or reclaim its slot. See
[execution lifecycle and Runner migration](docs/EXECUTION_LIFECYCLE.md).

When a workflow is waiting for capacity, `codex_get_workflow_status` mirrors the
nested operation queue state in `workflowOperationQueueState`. Use
`nextRecommendedAction="wait_for_worker_slot"` for slot pressure and
`nextRecommendedAction="wait_for_resource_lock"` for write lock conflicts. Do
not create another operation for the same work while either action is returned.

## First setup

The admin helper can generate a fuller client config, install hooks, and run a
protocol smoke:

```powershell
node dist/admin.js init --state-db "$HOME\.codex-control-plane\state.sqlite3" --projects-root "$HOME\Projects"
```

The command prints a JSON block you can copy into an MCP client config. It does
not print secrets or private prompts.

You can also install only the Codex hooks:

```powershell
node dist/hook_installer.js install --state-db "$HOME\.codex-control-plane\state.sqlite3"
node dist/hook_installer.js status
node dist/hook_installer.js doctor
```

The installer backs up `~/.codex/hooks.json`, merges its handlers with your
existing hooks, stores `stateDb` as an absolute path, and writes prompts, visible
agent progress text, final answers, and turn status into the MCP state DB. Tool
calls and command outputs are not recorded by default. Restart Codex after
installing or changing hooks.

Running `install` again upgrades recognized legacy journal handlers in place.
It records absolute paths to this Node executable and hook script. Reinstall
after moving either one, and check for any custom legacy handlers separately.

For turns launched through `codex-app-server`, the server mirrors the accepted
prompt, visible assistant messages, and turn status into the same SQLite
history. That keeps search and status reads useful even when app-server does not
execute user hooks itself.

## Main workflows

Submit a durable task:

```text
codex_submit_task
  -> operationId
codex_get_operation_status(operationId)
  -> queued / running / waiting_for_approval / completed / failed
```

Use the same `client_request_id` when a caller retries after a transport timeout.
The retry returns the existing operation instead of creating another turn.

For settled tasks, inspect [`sessionResult`](docs/API_CONTRACT.md#session-results)
and `status`. A delivered result need not be a JSON report or even a final text
message. A settled task with no output fails with `no_session_result`.

Optionally set `model` and/or `reasoning_effort` on `codex_submit_task` when
starting or continuing a chat. The operation stores the supplied settings and
passes them to Codex; omitted fields use the existing defaults. Use a model
available to your Codex runtime. Invalid settings fail rather than selecting a
substitute model. These overrides do not change Permission Profile inheritance.

Attach screenshots or other image evidence:

```text
codex_submit_task(
  operation_type="start_chat",
  message="Analyze this screen.",
  input_items=[
    {"type": "localImage", "path": ".\\screens\\error.png", "detail": "low"},
    {"type": "image", "url": "https://example.com/screenshot.png", "detail": "high"}
  ]
)
```

Image inputs are accepted only for operation types that start a new turn:
`start_chat`, `send_message`, `execute_plan`, and `fork_thread` with an initial
message. MCP sends the path or URL to `codex-app-server`, but operation status
and diagnostics return only safe metadata such as type, detail, size, extension,
and hashes. Binary image content, raw URLs, and full local image paths are not
stored in public status payloads.

Steer an active turn:

```text
codex_submit_task(operation_type="steer_turn", thread_id=..., expected_turn_id=..., message=...)
  -> operationId
codex_get_operation_status(operationId)
  -> follows the target turn until completed / failed / interrupted
```

Use `steer_turn` only while the target turn is active. For a completed thread,
use `send_message` instead.

Fork a thread:

```text
codex_submit_task(operation_type="fork_thread", source_thread_id=...)
  -> operationId
codex_get_operation_status(operationId)
  -> completed, threadId=<forkedThreadId>
```

Start work in the fork right away:

```text
codex_submit_task(operation_type="fork_thread", source_thread_id=..., message=...)
  -> operationId
codex_get_operation_status(operationId)
  -> follows the first turn in the forked thread
```

Use `client_request_id` for retry-safe fork requests. Without it, each call is
treated as a new fork request. `threadId` in operation status is the forked
thread; the source thread is reported in `forkState.sourceThreadId`.

Manage thread lifecycle:

```text
codex_archive_thread(thread_id)
  -> completed
codex_unarchive_thread(thread_id)
  -> completed
codex_start_thread_compaction(thread_id)
  -> actionId
codex_get_thread_compaction_status(actionId)
  -> running / completed / unknown_after_app_server_exit
```

Archive and unarchive are audit actions around app-server `thread/archive` and
`thread/unarchive`. They refuse to run while the thread has an active turn or a
pending interaction. Compaction uses its own lightweight `actionId` because
`thread/compact/start` is asynchronous. Public `thread/delete` is intentionally
not exposed.

Ask for a structured final report:

```text
codex_submit_task(operation_type="start_chat", message=..., output_schema={...})
codex_approve_plan(workflowId, output_schema={...})
  -> operationId / executionOperationId
codex_get_operation_status(operationId)
codex_get_workflow_status(workflowId)
  -> finalReport.text + finalReport.structured
```

`output_schema` is passed to app-server `turn/start` and is tracked by a schema
hash in status output. Object schemas must use the strict form required by Codex:
set `additionalProperties` to `false`. MCP stores the final assistant message
as readable text, then parses JSON object output into `finalReport.structured`
when Codex returns valid JSON. Plain text still works and stays available in
`finalReport.text`.

MCP does not extract hidden chain-of-thought and does not store raw tool
payloads or command output in final reports.

Drive Plan Mode:

```text
codex_start_plan_workflow
  -> workflowId
codex_get_workflow_status(workflowId)
  -> wait_plan / review_plan / execute_plan
codex_approve_plan(workflowId)
  -> executionOperationId
codex_get_workflow_status(workflowId)
  -> finalReport
```

When MCP manages the policy, Plan Mode has a runtime floor. The default write
policy is `read-only` and `on-request`, but Plan Mode needs a writable workspace
on Windows. If the caller or server default resolves to `read-only`, MCP sends
`workspace-write` to `codex-app-server` and returns `requestedSandbox`,
`effectiveSandbox`, and `runtimePolicyAdjusted` in workflow and operation
status. In inheritance mode, Codex resolves the permissions and MCP does not
raise them.

Mirror a workflow goal into Codex Desktop when the client has one:

```text
codex_start_plan_workflow(goal="Review the migration plan", goal_completion_action="clear")
codex_get_workflow_status(workflowId, refresh_live_goal=true)
  -> threadGoal.syncState + threadGoal.currentGoal
```

MCP writes a thread goal only when the client passes `goal`. Managed goals use
`clear` after completion by default. Use `set_complete` or `leave` when the goal
should remain visible after the workflow ends. Normal workflow polling is
passive; use `refresh_live_goal=true` only when you want MCP to call live
app-server goal methods.

Run a Codex code review:

```text
codex_start_review_workflow(thread_id=..., target_type="base_branch", base_branch="main")
  -> workflowId
codex_get_workflow_status(workflowId)
  -> wait_review / read_review_report
```

Or let MCP create a service thread for a local checkout:

```text
codex_start_review_workflow(cwd=..., target_type="uncommitted_changes")
  -> workflowId
codex_get_workflow_status(workflowId)
  -> reviewThreadId + reviewTurnId + finalReport
```

Review workflows do not write files by themselves. They run inside the selected
Codex sandbox and approval policy. Use `client_request_id` when a caller may
retry the start request after a transport timeout.

Handle approvals and questions:

```text
codex_list_pending_interactions
codex_answer_pending_interaction
```

Only the process holding the live interaction can receive a secret answer.
Client mode and `gpt-repo delegate reply` reject requests marked as secret
before they enter the durable queue. Do not put secrets in ordinary replies.

Start diagnostics with:

```text
codex_get_runtime_capabilities
codex_health_summary
codex_collect_diagnostics
codex_analyze_issue
codex_repair_issue
```

Repair actions default to `dry_run=true`.

Status and diagnostic tools also return `agentGuidance` and
`agentGuidanceText` when MCP sees a blocker, failed state, stale run, pending
interaction, duplicate prompt, auth problem, rate limit, or unsafe recovery
loop. Agents should follow `agentGuidance.instructions` before deciding to
retry or stop. If `agentGuidance.loopGuard.allowed=false`, stop automatic
recovery, collect diagnostics, and ask a human. Do not create a new
`client_request_id` after a timeout unless the guidance explicitly says to start
a replacement workflow.

For a broken Plan Mode workflow with MCP-managed policy, use
`retry_workflow_with_runtime_policy`. It creates a new workflow with the selected
sandbox and approval policy, links it to the old workflow through
`workflowRetryState`, and does not revive the old terminal turn.

`codex_health_summary` is about current readiness by default. Old stale or
orphaned rows are reported in `historicalDebt`, but they do not make fresh
orchestration look broken when the worker, queue, and app-server are currently
healthy. Use targeted cleanup for that debt instead of blocking new work.

Status payloads now separate freshness signals:

- `operationRowAgeSeconds`: age of the durable operation row;
- `turnFreshness.lastObservationAgeSeconds`: age of the last observation,
  including a successful runtime check;
- `turnFreshness.lastProgressAgeSeconds`: age of the last turn progress event;
- `workerFreshness.heartbeatAgeSeconds`: age of the worker heartbeat;
- `stalenessMeaning="operation_row_age"` for the compatibility
  `stalenessSeconds` field.

Public status payloads are agent-safe. Operation and workflow status return
`requestSummary` instead of raw `request`; it contains ids, runtime policy,
scheduling intent, input item state, output schema hash, resource keys, and
text hashes. It does not include the full prompt, full instructions, raw title,
raw image URL/path, exact token counts, raw command output, or private paths.
Use your own stored task text plus `requestSummary.*.sha256` for correlation.

`codex_get_queue_status` only recommends `wait_for_worker_slot` when there is
actual queued work blocked by slots. If there are running turns but
`queueSummary.queued == 0`, the queue action is `none`.

## Native Pi RPC (opt-in)

The Control Plane can run native Pi repository tasks over local subprocess stdin/stdout.
Use one long-lived worker (or a single inline MCP process). Set
`CODEX_MCP_PI_BINARY` to the absolute path of a trusted Pi executable supporting
the Pi 1.8.0 RPC protocol; in central worker mode set it for both the submitting
MCP process and the worker. Without this setting, Pi is disabled. Calls without
`runner` still use Codex.

1. Call `codex_submit_task` with `runner="pi_rpc"`, `operation_type="start_chat"`,
   an allowlisted `project_id` from the project registry, and the prompt text as `message`.
2. Poll `codex_get_operation_status(operation_id=...)` for progress and the
   terminal result. A prompt receipt means Pi accepted the turn, not that the
   answer is ready. A native command can instead finish as `handled` without a
   model reply. Request cancellation with `codex_interrupt_turn(operation_id=...)`.
   Poll the operation for confirmation; an abort acknowledgement is not a
   terminal result.
3. For a follow-up, pass the returned `chatId` as `chat_id` with
   `runner="pi_rpc"` and `operation_type="send_message"`. Pi reuses the live
   process when available and otherwise reopens the saved session. If a
   follow-up cannot reopen its session, it fails rather than starting a new chat.

On either `start_chat` or `send_message`, pass `provider` and `model_id`
together to select a model available in Pi. You can also pass `thinking_level`,
with or without a model selection: `off`, `minimal`, `low`, `medium`, `high`,
`xhigh`, or `max`. The model must support the requested level. Codex's `model`
and `reasoning_effort` fields do not apply to Pi.

The worker applies the model first, then the thinking level, before sending
the prompt. With no overrides, Pi keeps its defaults or the session's saved
selection. A model switch can adjust the thinking level if none was requested.
If Pi rejects a setting or applies a different value (including lowering a
thinking level), the operation fails without sending the prompt, retrying, or
choosing a substitute. Settings change Pi session state: a successful model
change can remain in the session even if the thinking change fails. The worker
does not roll back changes Pi already made.

When observed, status includes `runnerState.prePromptSelection` with any of
`provider`, `modelId`, and `thinkingLevel` that Pi reported before dispatch.
This is session state, not proof that a model ran or produced a response.

Pi runs in the canonical directory of the registered project. The worker
rechecks the registration before dispatch, and only resumes a saved Pi session
with a matching working directory. Use a private state directory for the
saved sessions under `pi-rpc/`. Pi inherits the worker's native environment,
settings, project trust, tools, extensions, context, approvals, model and retry
configuration; the Control Plane does not modify the native configuration or
copy credentials. A session from the earlier text-only setup is not moved to the
repository; start a new Pi chat if its saved working directory is incompatible.

Pi does not use Codex Permission Profiles and rejects per-turn Codex permission,
model and workflow options. The project binding and scheduling locks are not
a sandbox. Use a worker environment and native Pi configuration suitable for
the approved task. Requests that require an interactive response and cannot be
relayed fail with a blocked interaction message; the Control Plane never
answers them. Pi may also skip untrusted project configuration during
noninteractive startup under its native trust rules. The Control Plane does not
replay failed or ambiguous turns.

To use Pi through Bridge, configure `pi_rpc` routing and the permitted repositories separately.

## Runtime capabilities

Use `codex_get_runtime_capabilities` before orchestration or after reconnect. It
starts the MCP-owned app-server if needed, calls short best-effort inventory
methods, and returns a cached snapshot for five minutes.

In `client` mode, the client process does not start its own app-server for live
inventory. It returns a passive worker-managed snapshot when one exists. With
`refresh=true`, it queues a worker command and returns `refreshCommandId`; poll
`codex_get_worker_command_status` to read the refreshed inventory.

The response includes:

- model count, default model, hidden flags, input modalities, reasoning efforts, and service tier count;
- permission profiles by `id` and `description`;
- Windows sandbox readiness;
- provider capabilities for web search, image generation, and namespace tools;
- hook and skill counts without raw hook commands or absolute skill paths;
- redacted account status, coarse usage bands, and operational rate-limit state;
- supported app-server schema methods with a compact source, version, and hash.

Account inventory is safe to show to an orchestrator. It reports whether Codex
is authenticated, the account and plan type, whether an email exists, whether
usage data is available, and whether a rate limit or credits issue is visible.
It does not return raw email, account identifiers, credit balances, spend
limits, exact spend used, daily usage buckets, or exact token counts.

If one inventory method times out or fails, the tool still returns `ok=true`
with `runtimeCapabilities.status="partial"` and a machine-readable warning in
`methodResults`. Set `refresh=true` to bypass the cache. `codex_health_summary`
shows a small `runtimeCapabilities` subset from the last collected snapshot and
does not start app-server on its own. Pass `include_account=false` when a client
does not need account, usage, or rate-limit status.

## Progress journal

`codex_get_turn_status` and `codex_get_operation_status` include a compact
`progressEvents` block by default. It captures app-server-visible progress such
as assistant text deltas, plan deltas, reasoning summary text, token usage,
model reroutes, and warnings.

The journal helps with orchestration and troubleshooting. It does not extract
hidden chain-of-thought. It also does not store raw tool payloads, command
output, or full unified diffs by default. Diff events are reduced to safe
counts, such as changed line count and diff size.

Use `progress_events=0` when a client wants the older, message-only status
shape. Use `progress_max_chars` to cap returned progress text.

Public status returns token usage as coarse bands, not exact token counts. Raw
audit surfaces may keep redacted event payloads for debugging, but orchestrators
should treat `tokenUsage.totalTokensBand` and related band fields as the public
contract.

## Tool surface

Stable orchestration tools:

- `codex_submit_task`
- `codex_get_operation_status`
- `codex_start_plan_workflow`
- `codex_start_review_workflow`
- `codex_get_workflow_status`
- `codex_approve_plan`
- `codex_list_pending_interactions`
- `codex_answer_pending_interaction`
- `codex_interrupt_turn`
- `codex_archive_thread`
- `codex_unarchive_thread`
- `codex_start_thread_compaction`
- `codex_get_thread_compaction_status`
- `codex_get_runtime_capabilities`
- `codex_health_summary`
- `codex_collect_diagnostics`
- `codex_repair_issue`

Compatibility and read tools:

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

New clients should use durable operations and workflows. Low-level write tools
stay available for compatibility.

Read and diagnostic calls are bounded for agent loops. `codex_list_projects`
defaults to compact cached output, `codex_search_chats` can return
`index_status.time_budget_exhausted=true` instead of blocking on a full refresh, and chat reads
prefer tracked turn plus hook history before legacy KB fallback. Diagnostics are
scoped-first: `scopedFindings` drive the next action, while
`backgroundFindings` are historical context.

See [docs/API_CONTRACT.md](docs/API_CONTRACT.md) for schemas, error shape,
stable tool groups, and versioning rules.

## Result contract

Every tool declares an `outputSchema` and returns MCP `structuredContent`.

Success:

```json
{"ok": true}
```

Domain or tool error:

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

Call `codex_health_summary` on startup and reconnect. The `version` block
contains `serverName`, `serverVersion`, `contractVersion`, `toolSurfaceHash`,
`guideHash`, `guideVersion`, recommended startup/write tools, and
stable/compatibility tool lists.

Agents can discover the operating contract without reading this README.
`tools/list` includes:

- `codexMcpGuide`: compact machine-readable guide with capabilities, flows,
  global rules, and runtime limits;
- `toolGroups`: ordered groups of preferred tools;
- `recommendedStartupTool="codex_health_summary"`;
- `recommendedPrimaryWriteTool="codex_submit_task"`.

Every tool also has `annotations.codexMcp` with its role, follow-up tools,
idempotency rule, passive-read flag, and `mayStartTurn` flag. If a client
library hides top-level `tools/list` fields, call
`codex_get_agent_contract(detail="compact")` or
`codex_get_agent_contract(detail="full", include_examples=true)`.

## Configuration

Configuration can come from environment variables or from a JSON file referenced
by `CODEX_CONTROL_PLANE_MCP_CONFIG`.

Common variables:

- `CODEX_HOME`: Codex home directory. Defaults to `%USERPROFILE%\.codex`.
- `CODEX_PROJECTS_ROOT`: project root scanned by catalog and read tools.
- `CODEX_ALLOWED_ROOTS`: semicolon-separated path allowlist.
- `CODEX_PROJECTS_REGISTRY`: optional JSON project registry.
- `CODEX_MCP_STATE_DB`: local MCP state DB.
- `CODEX_CONTROL_PLANE_MCP_LOG`: log file path.
- `CODEX_MCP_HOOK_HISTORY_ENABLED`: enables SQLite hook history. Defaults to `true`.
- `CODEX_MCP_HOOK_HISTORY_MAX_TEXT_CHARS`: per-message hook capture limit.
- `CODEX_KB_HISTORY_PROJECTS_ROOT`: optional legacy normalized KB history root.
- `CODEX_BINARY_PATH`: optional explicit Codex binary path.
- `CODEX_MCP_PERMISSION_MODE=inherit`: opt in to
  [native permission inheritance](#native-permission-inheritance).
- `CODEX_MCP_DEFAULT_SANDBOX`: default write sandbox. Defaults to `read-only`.
- `CODEX_MCP_DEFAULT_APPROVAL_POLICY`: default write approval policy. Defaults to `on-request`.
- `CODEX_MCP_DEFAULT_MODEL`: default Codex model passed to app-server.
- `CODEX_MCP_DEFAULT_EFFORT`: default effort level.
- `CODEX_MCP_MAX_IMAGE_INPUT_ITEMS`: max image attachments per `codex_submit_task`. Defaults to `10`.
- `CODEX_MCP_MAX_IMAGE_INPUT_BYTES`: max bytes for one local image input. Defaults to `20000000`.
- `CODEX_MCP_TURN_STALL_TIMEOUT_SECONDS`: inactivity threshold for stalled-turn reporting. Defaults to `900`.
- Stalls are diagnostic only. Remove the legacy `CODEX_MCP_STALLED_TURN_ACTION=interrupt` setting: it warns at startup and never interrupts a turn.
- `CODEX_MCP_APPROVAL_RESPONSE_TIMEOUT_SECONDS`: pending interaction timeout.
- `CODEX_MCP_INSTRUCTIONS_FILE`: optional UTF-8 text file returned to MCP clients as
  `instructions` in the `initialize` response. Defaults to
  `~/.codex-control-plane/instructions.md`; when the file is missing or empty, no
  `instructions` field is sent. Use it for operator rules that every orchestrating
  agent should follow, such as default sandbox expectations.
- `DEEPSEEK_ENV_PATH`: optional `.env` file for DeepSeek summary settings.
- `DEEPSEEK_SUMMARY_ENABLED`: enables or disables remote summary calls.

When MCP manages the policy (the default), the write policy values are defaults,
not hard limits. A client call can pass `sandbox` or `approval_policy` explicitly
when a trusted workflow needs a different posture.

Plan Mode is the exception to pure pass-through behavior: `read-only` is treated
as too restrictive for Plan Mode on Windows and is raised to `workspace-write`.
More permissive per-call values, such as `workspace-write`, are passed through.

Make a private copy of the example and replace every placeholder with a real
absolute path (JSON values do not expand `%USERPROFILE%`):

```powershell
$env:CODEX_CONTROL_PLANE_MCP_CONFIG = Join-Path $HOME ".codex-control-plane\config.json"
$env:CODEX_MCP_DEFAULT_SANDBOX = "read-only"
$env:CODEX_MCP_DEFAULT_APPROVAL_POLICY = "on-request"
node dist/server.js
```

See [examples/codex-control-plane-mcp.config.json](examples/codex-control-plane-mcp.config.json).

### Native permission inheritance

Set `CODEX_MCP_PERMISSION_MODE=inherit` in the MCP server environment. In
central worker mode, set it for both the submitting MCP server and the worker.
Finish any pending work before switching modes; workers do not claim queued
operations from the other mode by default.

The Control Plane omits `sandbox`, `sandboxPolicy`, `permissions`, and
`approvalPolicy` when starting or resuming a thread or starting a turn.
Codex App Server resolves the effective permissions from the task's working
directory, Codex configuration, and session history. Repositories can use
different profiles without selecting a global profile or maintaining a
repository-to-profile map in MCP. The existing MCP project allowlist still
applies.

MCP sandbox and approval defaults, per-call `sandbox` and `approval_policy`
overrides, and the Plan Mode sandbox floor do not apply in this mode. The
free-form `fork_config` is also not forwarded because it can override Codex
configuration, including permissions. Configure permissions in Codex instead.

## Reliability model

The server is built for common local orchestration failures:

- MCP client timeout after task submission.
- Repeated submit with the same `client_request_id`.
- Repeated submit without an idempotency key but with the same active prompt.
- MCP process restart between app-server `thread/start` and `turn/start`.
- Two MCP processes sharing one SQLite state DB.
- App-server exit while a turn is active.
- Pending approval tied to an old app-server generation.
- App-server or transcript gaps where hook history still captured the prompt,
  visible agent text, final answer, and completion status.

These cases are stored in durable operation, workflow, turn, hook, and pending
interaction state. Terminal statuses are explicit.
`unknown_after_app_server_exit` is not treated as success.

## Safety

- Live smoke prompts must include `MCP LIVE TEST / DO NOT MODIFY FILES`.
- Repairs default to `dry_run=true`.
- Forced app-server restart can mark active turns as unknown or orphaned. Prefer
  `restart_app_server_idle`.

## Checks

From `control-plane/` in the workspace, run the same local checks as CI:

```powershell
corepack pnpm run typecheck
corepack pnpm run lint
corepack pnpm test --maxWorkers=3 --testTimeout=30000
corepack pnpm run build
corepack pnpm run smoke
git diff --check
```

`smoke` runs `node dist/scripts/mcp_live_smoke.js --scenario protocol` in
isolation, without starting a real model. The development scripts under
`dist/scripts/` are built from source and are **not** in the private archive.

### Optional live tests

Only use disposable, explicitly authorized projects. These commands run real
tasks. The full smoke can approve and execute a plan and restart an idle
app-server. The external client's full scenario can change project files.
Replace the example path and project ID with a matching pair from your test
setup. Use the ID returned by `codex_list_projects` rather than relying on
automatic selection.

```powershell
node dist/scripts/mcp_live_smoke.js --scenario safe-operation --cwd "C:\path\to\test-project" --project-id "test-project"
node dist/scripts/mcp_live_smoke.js --scenario full --safe-restart --cwd "C:\path\to\test-project" --project-id "test-project"
```

The [external MCP client](docs/EXTERNAL_MCP_CLIENT.md) runs a separate local
daemon. Rebuild the TypeScript code before restarting its MCP subprocess;
you do not need to restart Codex Desktop. Keep `work/external_mcp_client/`
and the report `corrective_action_plan.md` private. Use `--archive-report` to
keep earlier findings.

```powershell
node dist/scripts/external_mcp_client.js daemon-start --allowed-root "C:\path\to\test-projects"
node dist/scripts/external_mcp_client.js daemon-restart-mcp --reason after_code_change
node dist/scripts/external_mcp_client.js run-live-test --scenario full --archive-report
node dist/scripts/external_mcp_client.js daemon-stop
```

For package and release checks, see the [release checklist](docs/RELEASE_CHECKLIST.md)
and [publication guide](docs/PUBLICATION_GUIDE.md).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) before
opening issues that include diagnostics.

Good GitHub topics for this repo:

`typescript`, `nodejs`, `mcp`, `mcp-server`, `model-context-protocol`, `openai-codex`,
`codex`, `codex-desktop`, `agent-tools`, `ai-agents`, `developer-tools`,
`automation`, `orchestration`, `agentic-workflows`, `long-running-tasks`,
`hermes`, `hermes-agent`.
