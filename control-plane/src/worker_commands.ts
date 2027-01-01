import { hostname } from "node:os";
import { command_target_changed, type CommandDelivery } from "./command_delivery.js";
import { isObject, json_loads_dict, now_iso, optional_string, parse_iso, type Payload } from "./common.js";
import { redact_payload } from "./diagnostics.js";
import { worker_event } from "./logging_utils.js";
import { OPERATION_TERMINAL_STATUSES, TURN_ACTIVE_STATUSES, TURN_TERMINAL_STATUSES } from "./statuses.js";
import type { McpStorage } from "./storage.js";
import { is_sqlite_busy } from "./storage_database.js";
import { has_turn_receipt } from "./storage_operations.js";
import type { ToolService } from "./tools.js";

const localHost = hostname();

export function has_local_pid(row: Payload): boolean {
  return row.hostname === localHost && Number.isInteger(row.pid) && row.pid > 0;
}

// Only positive local evidence: an absent or stale heartbeat is not an exit.
export function local_process_exited(row: Payload): boolean {
  if (!has_local_pid(row)) return false;
  try { process.kill(row.pid, 0); return false; }
  catch (error) { return isObject(error) && error.code === "ESRCH"; }
}

export function worker_command_timeout_seconds(args: Payload): number {
  const raw = args.timeout_seconds;
  const timeout = typeof raw === "number" || (typeof raw === "string" && /^[+-]?\d+$/.test(raw.trim()))
    ? Math.trunc(Number(raw)) : 30;
  return Math.max(1, Math.min(timeout, 7200));
}

export function worker_command(row: Payload) {
  const stored = json_loads_dict(row.request_json);
  const args = isObject(stored.arguments) ? stored.arguments : {};
  const request = { toolName: row.command_type, arguments: args, binding: stored.binding };
  const answer = row.command_type === "codex_answer_pending_interaction";
  const directed = answer || row.command_type === "codex_interrupt_turn";
  const deadline = (parse_iso(row.created_at) ?? 0) + worker_command_timeout_seconds(args) * 1000;
  return { row, request, args, answer, directed, deadline };
}
export type WorkerCommand = ReturnType<typeof worker_command>;

export function command_target(storage: McpStorage, { args, answer }: WorkerCommand) {
  const interaction = answer && args.interaction_id ? storage.get_pending_interaction(args.interaction_id) : null;
  const id = !answer && optional_string(args.operation_id);
  const operation = id ? storage.get_operation(id) : null;
  const pi = !!operation && json_loads_dict(operation.request_json).runner === "pi_rpc";
  const turnId = answer ? interaction?.turn_id : pi ? null
    : optional_string(args.turn_id) ?? (operation && has_turn_receipt(operation) && operation.turn_id);
  const turn = turnId ? storage.get_tracked_turn(turnId) : null;
  const generation = interaction?.process_generation ?? turn?.process_generation ?? operation?.app_server_generation;
  return { interaction, operation, turn, generation, pi };
}
type CommandTarget = ReturnType<typeof command_target>;

function unanswerable({ turn, interaction }: CommandTarget) {
  if (!interaction) return null; // Missing-ID errors are returned by the authorized service.
  if (interaction.status === "orphaned_after_app_server_exit") return "interaction_orphaned";
  if (interaction.status === "expired" && interaction.last_error === "server_request_resolved") return "interaction_resolved";
  if (turn && (turn.process_generation !== interaction.process_generation ||
      (interaction.thread_id && turn.thread_id !== interaction.thread_id))) return "target_changed";
  if (turn && TURN_TERMINAL_STATUSES.has(turn.status)) return "turn_terminal";
  if (interaction.status === "expired") return "interaction_expired";
  if (interaction.status !== "pending") return "interaction_resolved";
  if ((parse_iso(interaction.expires_at) ?? Infinity) <= Date.now()) return "interaction_expired";
  return null;
}

export function owns_target(ctx: ToolService, { interaction, operation, turn, pi, generation }: CommandTarget): boolean {
  if (operation) {
    // Cancellation of a queued, unleased operation is a guarded local write.
    if (OPERATION_TERMINAL_STATUSES.has(operation.status)) return true;
    if (operation.status === "queued") return !operation.lease_owner;
    if (pi) return (!operation.lease_owner || operation.lease_owner === ctx.worker_owner)
      && ctx.operation_tasks.has(operation.operation_id);
    if (!turn) return false; // Wait for this attempt's receipt, never select the thread's latest turn.
  }
  if (!interaction && (!turn || !TURN_ACTIVE_STATUSES.has(turn.status))) return true;
  return generation != null && generation === ctx.app_server?.process_generation;
}

export function command_lane(command: WorkerCommand, { turn, generation, operation, interaction }: CommandTarget) {
  if (!command.directed) return "maintenance";
  if (turn) return JSON.stringify([generation, turn.thread_id, turn.turn_id]);
  if (operation) return "op:" + operation.operation_id;
  return "interaction:" + (interaction?.interaction_id ?? command.row.command_id);
}

// Only the claiming worker gets these in-process callbacks. Reserve the send
// point durably, then record independent, possibly late evidence in FIFO order.
export function delivery_hooks(ctx: ToolService, command: WorkerCommand, signal: AbortSignal): CommandDelivery {
  const { row, deadline, request, answer } = command;
  const { storage, worker_owner } = ctx;
  const id = row.command_id;
  const check = () => {
    signal.throwIfAborted();
    const current = storage.get_worker_command(id);
    if (current?.status !== "running" || current.worker_id !== worker_owner) throw new Error("Worker command claim lost.");
    if (Date.now() >= deadline) throw new DOMException("Worker command timed out.", "TimeoutError");
    const target = command_target(storage, command);
    if ((ctx.config.local_worktree && !ctx.config.local_worktree.is_current())
        || command_target_changed(storage, request) || !owns_target(ctx, target) || (answer && unanswerable(target))) {
      throw new Error("Worker command target changed.");
    }
  };
  return {
    signal,
    check,
    before_send: () => storage.transaction(() => {
      check();
      if (!ctx.lifecycle.can_read_worker_command(row)) throw new Error("Worker command grant changed.");
      const { turn, operation } = command_target(storage, command);
      if ((turn && !TURN_ACTIVE_STATUSES.has(turn.status)) || OPERATION_TERMINAL_STATUSES.has(operation?.status)) {
        throw new Error("Worker command target is no longer active.");
      }
      const dispatchingAt = now_iso();
      const claim = storage.run(`UPDATE codex_worker_commands SET delivery_json = json_set(delivery_json, '$.dispatchingAt', ?)
        WHERE command_id = ? AND status = 'running' AND worker_id = ? AND delivery_json ->> 'dispatchingAt' IS NULL`,
      [dispatchingAt, id, worker_owner]);
      if (!claim.changes) throw new Error("Worker command cannot be dispatched twice.");
      if (Date.now() >= deadline) throw new DOMException("Worker command timed out.", "TimeoutError");
    }),
    mark: stage => {
      const at = now_iso();
      const field = "$." + stage + "At";
      void storage.persist_receipt(() => storage.run(`
        UPDATE codex_worker_commands SET delivery_json = json_set(delivery_json, :field, :at)
          WHERE command_id = :id AND worker_id = :worker_owner AND delivery_json ->> 'dispatchingAt' IS NOT NULL
            AND json_extract(delivery_json, :field) IS NULL AND (:field = '$.sentAt' OR
              (delivery_json ->> 'acknowledgedAt' IS NULL AND delivery_json ->> 'rejectedAt' IS NULL))`,
      { field, at, id, worker_owner })).catch(error => {
        if (!is_sqlite_busy(error)) worker_event("command_failed", { command_id: id }, error);
      });
    },
  };
}

function owner_exited(storage: McpStorage, row: Payload, { generation, operation, pi }: CommandTarget) {
  const assigned = pi && operation && operation.status !== "queued" && operation.attempt_count > 0;
  const worker = row.worker_id || (assigned && (operation.lease_owner ||
    storage.get_operation_scheduling(operation.operation_id)?.worker_id));
  const owner = worker ? storage.get_worker(worker)
    : generation != null && storage.get("SELECT * FROM codex_workers WHERE app_server_generation = ?", [generation]);
  return owner && (owner.status === "stopped" || local_process_exited(owner));
}

// Both the command runner and an authorized status reader may close an expired
// command. Never replace a different claim, a reply, or newer dispatch evidence.
export function finish_command(storage: McpStorage, row: Payload, status: string, result: Payload,
  error: string | null, reason: string | null = null): void {
  const at = now_iso();
  storage.execute_write_with_retry(`UPDATE codex_worker_commands SET status = ?, result_json = ?,
    updated_at = ?, completed_at = ?, last_error = ?, delivery_json = CASE WHEN ? IS NULL THEN delivery_json
      ELSE json_set(COALESCE(delivery_json, '{}'), '$.reason', ?) END
    WHERE command_id = ? AND status = ? AND worker_id IS ? AND delivery_json IS ?`,
  [status, JSON.stringify(redact_payload(result)), at, at, error, reason, reason,
    row.command_id, row.status, row.worker_id, row.delivery_json]);
}

export function timeout_result(row: Payload) {
  return {
    ok: true, commandId: row.command_id, commandType: row.command_type, status: "timed_out", commandTimedOut: true,
    nextRecommendedAction: "inspect_worker_command", recommendedPollAfterSeconds: 0, pollRecommended: false,
  };
}

// Only settle the command. An unobservable runtime still owns the turn/slot;
// there is deliberately no retry or release path here.
export function reconcile_command(ctx: ToolService, command: WorkerCommand): Payload {
  const { row, directed, deadline, request, args, answer } = command;
  if (!directed || (row.status !== "queued" && row.status !== "running")) return row;
  const { storage } = ctx;
  const delivery = json_loads_dict(row.delivery_json);
  const running = row.status === "running";
  // Legacy claims had no pre-write reservation, so their delivery is unknown.
  const possible = running && (!delivery.claimedAt || delivery.dispatchingAt);
  const target = command_target(storage, command);
  const changed = command_target_changed(storage, request);
  const expired = Date.now() >= deadline;
  const exited = target.turn?.status === "unknown_after_app_server_exit"
    || target.operation?.status === "unknown_after_app_server_exit";
  const resolved = !possible && answer && unanswerable(target);
  const terminal = !answer && OPERATION_TERMINAL_STATUSES.has(target.turn?.status ?? target.operation?.status);
  const reason = expired ? "deadline_elapsed" : changed ? "target_changed" : exited ? "app_server_exited" : resolved ||
    ((running || !terminal) && owner_exited(storage, row, target) ? "worker_exited" : null);
  if (!reason) return row;
  // A real terminal event can precede a lost ACK. Read history before taking
  // the write lock; an unrelated generation is never evidence for this call.
  const settled = possible && !answer && !changed ? ctx.lifecycle.settled_interrupt(args) : null;
  if (delivery.rejectedAt) finish_command(storage, row, "failed", settled ?? { ok: false, reason: "rpc_rejected" },
    "Runtime rejected the worker command.", "rpc_rejected");
  else if (settled) finish_command(storage, row, "completed", settled, null);
  else if (expired) finish_command(storage, row, "timed_out", timeout_result(row),
    "Worker command timed out before completion.", reason);
  else {
    const status = possible ? "unknown" : "failed";
    finish_command(storage, row, status, { ok: false, status, reason }, "Worker command: " + reason, reason);
  }
  return storage.get_worker_command(row.command_id)!;
}
