# Execution lifecycle

Use `codex_get_operation_status(operation_id=...)` to follow one durable
operation. In central worker mode this reads SQLite and can reconcile stored
evidence. It does not start a runtime or send a probe. The worker (or the
executor in `inline` mode) owns the child handles and protocol streams.

## Reading an operation

`status` keeps the [v1 contract](API_CONTRACT.md). It is the **recorded**
operation status, not a new measurement on every poll. Read
`executionObservation` alongside it:

| `state` | `currentStatus` | Meaning |
| --- | --- | --- |
| `not_started` | `null` | Queued or setting up, without an execution observation yet. |
| `current` | Recorded status | Recent evidence for this execution, not necessarily new output. |
| `unknown` | `null` | Insufficient evidence. Check the phase, reason and process state below. |
| `terminal` | Recorded status | The operation settled. Check `reconciliationState.trustedTerminal` for turn evidence and `sessionResult` for delivery. |

The observation also includes:

- `recordedStatus`, `lastObservedAt` and `lastProgressAt`. A successful status
  probe refreshes observation, not progress. `method` identifies the latest
  observation when known. Timestamps are ISO strings or null when unavailable.
- `stage`, for example `waiting_for_model`, `executing_tool`, `background`,
  `waiting_for_user_input`, `waiting_for_approval` or `settled`. While unknown
  this is the last known stage. For a current wait, use `pendingInteractions`;
  an active snapshot does not answer a question or grant approval.
- `process.state` (`running`, `exited`, `unknown`) and `connection` (`connected`,
  `unresponsive`, `disconnected`, `unknown`). These describe the observation,
  not a guarantee that the process is still alive. On observed exit, `process`
  includes `exitedAt`, `exitCode` and `signal`; either code or signal may be null.
- `reason`, `reasonAt` and `recoveryAction` when evidence is missing. Reasons
  such as `observation_stale` can be derived at read time with no `reasonAt`.
  A prior connection error may remain the reason even after cleanup exits.

`workerState.effectiveStatus` concerns the worker, not the turn. A healthy
heartbeat, renewed lease, unchanged transcript or delayed model output cannot
prove that a turn is running or has stopped. `source="storage"` describes the
read path; the stored observation can still be recent.

## What the owner can verify

The owner watches the direct child, separately from pipe EOF and errors. A
tool can exit normally or keep an inherited pipe open after its parent exits.
Neither tool PID nor pipe lifetime identifies the executor. After a disconnect
the owner retires the affected runtime; EOF alone does not confirm exit.
For a Windows batch launcher the owner first closes stdin, then escalates
to the system `taskkill /T /F` on the launcher's PID if it does not exit.
If tree termination fails, the worker warns. Stopping just the launcher
does not release outstanding run claims. Verify the remaining runtime
independently before retrying.

After about 60 seconds without an observation, the owner can issue one bounded
probe per quiet turn at a time (10-second response window). Codex checks on a
10-second interval subject to RPC capacity. These are observation intervals,
not deadlines for the work:

- Codex `thread/read` with `includeTurns=true` checks the exact thread and turn
  under the original process generation and project grant. A matching terminal
  snapshot can recover a lost notification; a missing turn is not completion.
- Pi `get_state` checks the bound session on the same stream. Busy or compacting
  can confirm activity. Idle without `agent_settled` is `pi_settlement_missing`,
  not success. Pi's untagged events rely on an ordered stream and an idle
  session check before the next prompt. A native command with disposition
  `handled` has already received the prompt but can complete without a model
  run. Cancellation during setup, before dispatch, sends no prompt.

An inconclusive probe does not trigger a retry loop. Later matching evidence
can still resolve the operation. Without new evidence, active observations
age out after 90 seconds, even if no worker can update SQLite. No silence
threshold kills a tool or cancels a turn. Pi's configured execution deadline
still applies; after dispatch it can retire that session, but without
settlement it cannot prove the business outcome.

## Recovery decisions

For example, a lost `turn/start` response can produce this partial status:

```json
{
  "status": "running", "phase": "recovery_pending", "turnId": null,
  "executionObservation": {
    "state": "unknown", "currentStatus": null, "reason": "turn_receipt_missing",
    "recoveryAction": "poll_operation_status"
  },
  "slotState": { "claimed": true }, "pollRecommended": true,
  "nextRecommendedAction": "inspect_diagnostics"
}
```

- **Possibly active:** retain the operation, admission and write locks. Follow
  `pollRecommended` and `recommendedPollAfterSeconds` and collect scoped
  diagnostics with `codex_collect_diagnostics(operation_id=...)`. Plane records
  dispatch before sending `turn/start` or `review/start`. It does not replay
  an ambiguous request or retry Pi on lease loss. A replacement worker
  cannot inherit a child handle. It can consume
  persisted terminal evidence, including a matching authorized Codex hook,
  without restarting the turn.
- **Executor exited, outcome unknown:** a confirmed exit without settlement
  releases the execution claim and can produce `unknown_after_app_server_exit`
  with `state="unknown"` and `trustedTerminal=false`. This is terminal for
  scheduling, not proof of success, failure or cancellation. Check
  `process.state="exited"` for actual exit evidence: legacy ambiguous fork or
  steer delivery and manual orphan repair can also use that status. A later
  read can reconcile a matching Codex terminal record if one becomes available.
- **Still unresolved:** escalate rather than submit a replacement. For Codex
  only, preview `codex_repair_issue` with `action="mark_orphaned_after_exit"`,
  `operation_id` and `dry_run=true`. Verify the original executor has stopped
  independently before any forced repair. A replacement's stopped app-server
  is not proof. There is no equivalent Pi orphan repair.

Consume results idempotently by operation ID and its bound attempt. Repeated
polls are not new deliveries. Late evidence from that attempt can fill an
empty result or correct generic completion to failure; late text does not
override an explicit runtime failure or interruption.

SQLite contention can delay a recorded outcome. If the five-second receipt
window expires, the live owner keeps an observed Pi outcome or a redacted
Codex answer for a later local write. It rechecks the original attempt or
interaction before updating storage, without repeating the runtime call.
If the owner dies before that write, a replacement cannot recover evidence
that existed only in memory. A stale `starting_turn` or `pending` row is
not permission to resend.

## Interrupts and budgets

Use `codex_interrupt_turn` with `operation_id`. If supplying Codex `thread_id`
and `turn_id`, both must match that operation. An unclaimed queued operation can
be stopped locally. For dispatched work, Plane targets the owning executor,
never a newer turn on the same thread.

In client mode, poll `codex_get_worker_command_status` with the returned
`commandId` as `command_id`. The command can be `completed` in either case:

| Example `result` | `requestAccepted` | `terminalConfirmed` | `interrupted` |
| --- | --- | --- | --- |
| Runtime ACK only | true | false | false |
| Confirmed interruption, ACK lost | false | true | true |

Read the operation again. `interruptState` can record `requestedAt`,
`acknowledgedAt`, `rejectedAt`, `unconfirmedAt` or `confirmedAt` as applicable.
At the deadline of a running interrupt command, Plane checks for a recorded
request and matching settlement. A `timed_out` command does not settle the
operation. An ordinary completion or an exit without settlement racing a stop
request is not an interruption.

### Command delivery evidence

Each Worker runs at most four commands concurrently. Interrupts and answers
for the same turn are serialized, including operation and interaction aliases.
They target the original attempt and process generation; a newer process
cannot take over an older process's live interaction. Time in the queue and
time waiting for evidence about the target count against the command deadline.
A command does not wait for unrelated turns to finish recording their events.

`codex_get_worker_command_status` separates command status from `delivery`:

- `claimedAt`: a Worker took the command. `dispatchingAt` records its
  reservation **before** writing; a crash here leaves delivery uncertain.
- `sentAt`: the frame was handed off, not necessarily applied.
  `acknowledgedAt` or `rejectedAt` records a matching RPC response. An
  interaction answer is itself a response and has no separate RPC ACK.
- `reason` explains outcomes such as `worker_exited`, `target_changed`,
  `interaction_resolved`, `already_requested` or `deadline_elapsed`.
  A successful local cancellation of unclaimed work needs no RPC.

Poll `queued` and `running`. For `unknown` or `timed_out`, inspect the
original operation and its exact turn/interaction. Do not send a replacement
because a receipt is missing. Even `failed` or `cancelled` describes the
**command**, not a failed or cancelled turn. A stale heartbeat alone is not
exit evidence. Late evidence can update the operation independently.
For answers, a resolved server request alone does not identify the reply;
Bridge checks the recorded answer against the intended response.

## Runner and Bridge

Runner preserves `executionObservation`, `reconciliationState` and
`interruptState` even when the recorded operation status has not changed.
For direct local delegation, `gpt-repo delegate status <operation_id>` and
`wait` return those fields and the bounded `executionEvidence` when recorded.
In Bridge's `repo_agent_runs`, inspect `control_plane.activity` for current
activity, not the recorded `control_plane_status` or local lifecycle.
Missing or expired observations do not establish live execution. A failed
Plane call describes a communication gap, not a process exit.

`repo_cancel_codex_task` and the unified CLI record the same run-bound intent.
Only the runner holding the lease delivers it. Observe the actual settlement
before treating an interrupt as successful. Bridge access and OAuth renewal
do not own or end a local execution. See the
[Bridge status and review fields](../../bridge/docs/DELEGATION_ARTIFACTS.md#observations-and-outcomes)
and [observed actions](API_CONTRACT.md#observed-actions).
