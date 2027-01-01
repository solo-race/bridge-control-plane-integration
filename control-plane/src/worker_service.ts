import { BUILD } from "./build.js";
import { command_delivery, type CommandDelivery } from "./command_delivery.js";
import {
  bounded_int, canonical_json, isObject, json_loads_dict, optional_string, parse_iso, required_string, stored_resource_keys, type Payload,
} from "./common.js";
import { path_key, type ServerConfig } from "./config.js";
import { redact_payload } from "./diagnostics.js";
import { invalid_argument } from "./errors.js";
import { operation_consumes_turn_slot } from "./lock_planner.js";
import { get_logger } from "./logging_utils.js";
import { operation_row_to_tool } from "./operation_payloads.js";
import {
  ACTIVE_QUEUE_STATUSES, OPERATION_STARTABLE_STATUSES, OPERATION_TERMINAL_STATUSES, queued_reason_action, TURN_ACTIVE_STATUSES,
} from "./statuses.js";
import type { McpStorage } from "./storage.js";
import { INTERACTION_ROWS } from "./storage_diagnostics.js";
import type { ToolService } from "./tools.js";
import { local_process_exited, reconcile_command, worker_command } from "./worker_commands.js";

const log = get_logger("worker_service");
const SLOT_STARTING_STATUSES = [...OPERATION_STARTABLE_STATUSES].filter(status => status !== "queued");

// Internal cancellation is not part of the public JSON contract. A symbol
// cannot be forged by a client or included in persisted request payloads.
export const command_signal = Symbol("worker_command_signal");
export type CommandArgs = Payload & { [command_signal]?: AbortSignal; [command_delivery]?: CommandDelivery };

// The scheduler also counts Pi processes; they don't register a Codex tracked turn.
export function active_turn_operations(storage: McpStorage, { limit = -1 } = {}): Payload[] {
  const rows = storage.all(`
    SELECT ops.*, sched.agent_id, sched.resource_keys_json
      FROM codex_operations AS ops
      LEFT JOIN codex_operation_scheduling AS sched ON sched.operation_id = ops.operation_id
      LEFT JOIN tracked_turns AS turns ON turns.turn_id = ops.turn_id
        AND (ops.app_server_generation IS NULL OR
          (turns.process_generation = ops.app_server_generation AND turns.thread_id = ops.thread_id))
     WHERE ops.status IN (${SLOT_STARTING_STATUSES.map(() => "?")})
        OR turns.status IN (${[...TURN_ACTIVE_STATUSES].map(() => "?")})
        OR (ops.status = 'running' AND (ops.phase = 'recovery_pending' OR ops.request_json ->> 'runner' = 'pi_rpc'))
        OR (ops.status IN (${[...TURN_ACTIVE_STATUSES].map(() => "?")}) AND ops.app_server_generation IS NOT NULL
          AND turns.completed_at IS NULL)
        OR sched.queue_status = 'scheduled'
     ORDER BY ops.updated_at DESC LIMIT ?
  `, [...SLOT_STARTING_STATUSES, ...TURN_ACTIVE_STATUSES, ...TURN_ACTIVE_STATUSES, limit]);
  return rows.filter(row => operation_consumes_turn_slot(row, json_loads_dict(row.request_json)));
}

export class WorkerService {
  constructor(readonly ctx: ToolService) {}

  private recent_commands(limit: number): Payload[] {
    const { config, storage, lifecycle } = this.ctx;
    // Skip inaccessible commands before applying the public page limit.
    const rows = config.bound_projects === null ? storage.list_worker_commands({ limit })
      : storage.connection.prepare("SELECT * FROM codex_worker_commands ORDER BY updated_at DESC").iterate();
    const commands: Payload[] = [];
    for (const row of rows) {
      if (!lifecycle.can_read_worker_command(row)) continue;
      commands.push(worker_command_row_to_tool(row, { include_result: false }));
      if (commands.length === limit) break;
    }
    return commands;
  }

  worker_admission(runner: string, candidates = scheduling_workers(this.ctx.storage)) {
    if (runner !== "codex_app_server" && runner !== "pi_rpc") throw invalid_argument("Unsupported task runner.");
    const reason = runner === "pi_rpc" && !this.ctx.pi_runner ? "runner_unavailable"
      : admission_reason(candidates, this.ctx.config_fingerprint, runner);
    return { ready: reason === "compatible_worker_available", reason };
  }

  codex_get_worker_status(args: Payload): Payload {
    const limit = bounded_int(args.limit ?? 20, 1, 100);
    const workers = this.ctx.storage.list_workers({ limit }).map(worker_row_to_tool);
    const recentCommands = args.include_recent_commands ? this.recent_commands(limit) : [];
    // The public page can be full of unrelated or stopped workers. Use
    // admission's complete snapshot for this configuration's live identities.
    const candidates = scheduling_workers(this.ctx.storage);
    const admission = this.worker_admission(args.runner === undefined ? "codex_app_server" : args.runner, candidates);
    const liveWorkerBuilds = candidates
      .filter(row => row.effectiveStatus === "running" && row.configFingerprint === this.ctx.config_fingerprint)
      .map(row => row.build);
    return {
      ok: true, serverBuild: BUILD, liveWorkerBuilds, executionMode: this.ctx.config.execution_mode, workerOwner: this.ctx.worker_owner,
      configFingerprint: this.ctx.config_fingerprint, startupRecovery: this.ctx.startup_recovery, workers, recentCommands, admission,
      nextRecommendedAction: admission.ready ? "none" : "inspect_worker_health", recommendedPollAfterSeconds: 10, pollRecommended: !admission.ready,
    };
  }

  codex_get_queue_status(args: Payload): Payload {
    const limit = bounded_int(args.limit ?? 100, 1, 500);
    const status = optional_string(args.status);
    const { storage } = this.ctx;
    const workers = scheduling_workers(storage);
    const operations: Payload[] = [], queuedOperations: Payload[] = [];
    const runningOperations: Payload[] = [], auxiliaryOperations: Payload[] = [];
    const queueReasons: Record<string, number> = Object.create(null);
    for (const row of storage.list_operation_scheduling({ limit })) {
      if (status && row.queue_status !== status) continue;
      const request = json_loads_dict(row.request_json);
      const consumes = operation_consumes_turn_slot(row, request);
      const entry = operation_scheduling_row_to_tool(row, consumes);
      if (!args.include_terminal && !queue_entry_should_be_visible(entry, storage)) continue;
      annotate_worker_compatibility(entry, workers, request.runner);
      operations.push(entry);
      const reason = entry.queuedReason || "none";
      queueReasons[reason] = (queueReasons[reason] ?? 0) + 1;
      if (entry.queueStatus === "queued") queuedOperations.push(entry);
      if (ACTIVE_QUEUE_STATUSES.has(entry.queueStatus)) {
        (consumes ? runningOperations : auxiliaryOperations).push(entry);
      }
    }
    const blockedByLocks = queuedOperations.filter(entry => queued_reason_action(entry.queuedReason) === "wait_for_resource_lock");
    return {
      ok: true, executionMode: this.ctx.config.execution_mode, count: operations.length,
      queueSummary: {
        queued: queuedOperations.length, runningTurnOperations: runningOperations.length,
        auxiliaryOperations: auxiliaryOperations.length, activeTurnSlots: runningOperations.length,
        blockedByLocks: blockedByLocks.length,
      },
      queuedOperations, runningOperations, auxiliaryOperations, blockedByLocks, queueReasons, operations,
      nextRecommendedAction: queue_next_action(queuedOperations),
      recommendedPollAfterSeconds: queuedOperations.length ? 10 : 0, pollRecommended: queuedOperations.length > 0,
    };
  }

  codex_get_concurrency_status(args: Payload): Payload {
    const limit = bounded_int(args.limit ?? 200, 1, 500);
    const { storage, config } = this.ctx;
    const active = active_turn_operations(storage, { limit });
    const perProject: Record<string, number> = Object.create(null);
    const perAgent: Record<string, number> = Object.create(null);
    const perThread: Record<string, number> = Object.create(null);
    for (const row of active) {
      const project = row.project_id || (row.cwd ? "cwd:" + path_key(row.cwd) : "unknown");
      const agent = row.agent_id || "unknown";
      perProject[project] = (perProject[project] ?? 0) + 1;
      perAgent[agent] = (perAgent[agent] ?? 0) + 1;
      if (row.thread_id && row.thread_id !== "none") perThread[row.thread_id] = (perThread[row.thread_id] ?? 0) + 1;
    }
    const resourceLocks = (args.include_locks ?? true) ? storage.list_resource_locks({ limit }).map(resource_lock_row_to_tool) : [];
    return {
      ok: true, executionMode: config.execution_mode, limits: concurrency_limits_to_tool(config),
      activeTurnCount: active.length, activeOperations: active.map(row => ({ ...operation_summary(row), status: row.status })),
      counts: { global: active.length, perProject, perAgent, perThread }, resourceLocks, resourceLockCount: resourceLocks.length,
      nextRecommendedAction: "none", recommendedPollAfterSeconds: 0, pollRecommended: false,
    };
  }

  codex_get_worker_command_status(args: Payload): Payload {
    const started = performance.now();
    const command_id = required_string(args, "command_id");
    const max_result_chars = bounded_int(args.max_result_chars ?? 12000, 0, 200000);
    const row = this.ctx.storage.get_worker_command(command_id);
    if (!row || !this.ctx.lifecycle.can_read_worker_command(row)) throw invalid_argument("Worker command was not found.", { command_id });
    const current = reconcile_command(this.ctx, worker_command(row));
    if (current !== row && !this.ctx.lifecycle.can_read_worker_command(current)) throw invalid_argument("Worker command was not found.", { command_id });
    const payload = worker_command_row_to_tool(current, { include_result: Boolean(args.include_result ?? true), max_result_chars });
    const pollRecommended = ["queued", "running"].includes(payload.status);
    const elapsedMs = Math.trunc(performance.now() - started);
    if (elapsedMs > 2000) {
      payload.slowStatusEndpoint = { code: "slow_status_endpoint", elapsedMs, toolName: "codex_get_worker_command_status" };
      log.warning("slow status endpoint name=codex_get_worker_command_status elapsed_ms=%d command_id=%s", elapsedMs, command_id);
    }
    return {
      ...payload, ok: true, elapsedMs, pollRecommended, recommendedPollAfterSeconds: pollRecommended ? 2 : 0,
      nextRecommendedAction: pollRecommended ? "poll_worker_command" : ["timed_out", "unknown"].includes(payload.status) ? "inspect_worker_command" : "none",
    };
  }

  // Only for an already-authorized operation. Never infer a target from
  // "latest on this thread", nor expose stored questions or responses.
  operation_controls(operation: Payload, steerId: string | null = null): Payload {
    const { storage, lifecycle } = this.ctx;
    const { operation_id: id, thread_id: thread, turn_id: turn, app_server_generation: generation } = operation;
    const limit = 20;
    const steers = !thread || !turn || generation == null ? [] : storage.all(`
      SELECT o.*, s.scheduled_at FROM codex_operations o
      LEFT JOIN codex_operation_scheduling s USING (operation_id)
      WHERE o.operation_type = 'steer_turn' AND o.operation_id != ?
        AND o.project_id IS ? AND o.cwd IS ? AND o.thread_id = ? AND o.turn_id = ?
        AND COALESCE(o.request_json ->> '_steer_target_generation', o.app_server_generation) = ?
        AND (o.app_server_generation IS NULL OR o.app_server_generation = ?)
        AND (? IS NULL OR o.operation_id = ?)
      ORDER BY o.rowid DESC LIMIT ?`,
    [id, operation.project_id, operation.cwd, thread, turn, generation, generation, steerId, steerId, limit + 1]);
    const rows = steerId ? [] : storage.all(`
      SELECT c.*, i.interaction_id, i.thread_id, i.turn_id, i.process_generation,
        i.status AS interaction_status, i.resolved_at
      FROM codex_worker_commands c
      LEFT JOIN ${INTERACTION_ROWS} i ON c.command_type = 'codex_answer_pending_interaction'
        AND i.interaction_id = c.request_json ->> '$.arguments.interaction_id'
        AND i.turn_id = ? AND i.thread_id = ? AND i.process_generation = ?
      WHERE
        (c.command_type = 'codex_interrupt_turn' AND c.request_json ->> '$.arguments.operation_id' = ?)
        OR i.interaction_id IS NOT NULL
      ORDER BY c.rowid DESC LIMIT ?`, [turn, thread, generation, id, limit + 1]);
    const interactions = new Map(rows.filter(row => row.interaction_id).map(row => [row.interaction_id, {
      interaction_id: row.interaction_id, thread_id: row.thread_id, turn_id: row.turn_id,
      process_generation: row.process_generation, status: row.interaction_status, resolved_at: row.resolved_at,
    }]));
    const lookup = lifecycle.control_receipt_lookup(interactions);
    const commands: Payload[] = [];
    for (const row of rows.slice(0, limit)) {
      const command = worker_command(row);
      const { binding } = command.request;
      if (!binding || (binding.generation != null && binding.generation !== generation)
        || !lifecycle.can_read_worker_command(row, lookup)) continue;
      const result = json_loads_dict(row.result_json), delivery = json_loads_dict(row.delivery_json);
      const interaction = command.answer && interactions.get(command.args.interaction_id);
      if (command.answer) {
        if (!interaction || interaction.turn_id !== turn || interaction.thread_id !== thread || interaction.process_generation !== generation
          || (result.answered && result.interaction?.interactionId !== interaction.interaction_id)) continue;
      } else if ((result.operationId && result.operationId !== id) || (result.turnId && result.turnId !== turn)
        || (result.threadId && result.threadId !== thread)) continue;
      const evidence = command.answer ? ["answered"] : ["requestAccepted", "interrupted", "terminalConfirmed"];
      commands.push({
        operationId: id, commandId: row.command_id, commandType: row.command_type, status: command_status(row),
        createdAt: row.created_at, completedAt: row.completed_at,
        delivery: Object.fromEntries(["claimedAt", "dispatchingAt", "sentAt", "acknowledgedAt", "rejectedAt", "reason"]
          .filter(key => typeof delivery[key] === "string").map(key => [key, delivery[key]])),
        ...(interaction ? { interactionId: interaction.interaction_id, interactionStatus: interaction.status,
          resolvedAt: interaction.resolved_at } : {}),
        result: Object.fromEntries(evidence.filter(key => typeof result[key] === "boolean").map(key => [key, result[key]])),
      });
    }
    return {
      commands, truncated: rows.length > limit || steers.length > limit,
      steers: steers.slice(0, limit).map(row => {
        const { operationId, status, createdAt, startedAt, steerState } = operation_row_to_tool(row);
        return { operationId, status: !steerState.accepted && status === "completed" ? "unknown_after_app_server_exit" : status,
          createdAt, claimedAt: row.scheduled_at, startedAt, steerState };
      }),
    };
  }
}

export function worker_row_to_tool(row: Payload): Payload {
  const heartbeat = parse_iso(row.last_heartbeat_at);
  const age = heartbeat == null ? null : Date.now() - heartbeat;
  // Four missed five-second heartbeats. This is not the operation lease TTL.
  const stale = age === null || age < 0 || age >= 20_000;
  const runners = json_loads_dict(row.runners_json);
  return {
    workerId: row.worker_id, role: row.role, status: row.status, build: runners.build ?? null,
    effectiveStatus: row.status !== "running" ? row.status : stale ? "stale" : local_process_exited(row) ? "exited" : "running",
    runners: typeof runners.codex_app_server === "boolean" ? {
      codex_app_server: runners.codex_app_server, pi_rpc: typeof runners.pi_rpc === "boolean" ? runners.pi_rpc : null,
    } : null,
    pid: row.pid, hostname: row.hostname, configFingerprint: row.config_fingerprint, startedAt: row.started_at,
    lastHeartbeatAt: row.last_heartbeat_at, activeOperationCount: row.active_operation_count || 0,
    activeTurnCount: row.active_turn_count || 0, appServerGeneration: row.app_server_generation,
    lastError: row.last_error, stalenessSeconds: age == null ? null : Math.floor(age / 1000),
  };
}

export function command_status(row: Payload): string {
  const legacyTimeout = row.status === "running" && !row.delivery_json &&
    (json_loads_dict(row.result_json).commandTimedOut === true || String(row.last_error || "").toLowerCase().includes("timed out"));
  return legacyTimeout ? "timed_out" : row.status;
}

function worker_command_row_to_tool(row: Payload, { include_result = true, max_result_chars = 12000 } = {}): Payload {
  const status = command_status(row);
  return {
    commandId: row.command_id, commandType: row.command_type, status, commandTimedOut: status === "timed_out",
    request: compact_worker_payload(json_loads_dict(row.request_json)),
    delivery: compact_worker_payload(json_loads_dict(row.delivery_json)),
    ...bounded_worker_command_result(row.result_json, include_result, max_result_chars),
    workerId: row.worker_id, createdAt: row.created_at, updatedAt: row.updated_at,
    completedAt: row.completed_at, lastError: row.last_error,
  };
}

function operation_summary(row: Payload): Payload {
  return {
    operationId: row.operation_id, operationType: row.operation_type, projectId: row.project_id,
    cwdKey: row.cwd ? path_key(row.cwd) : null, threadId: row.thread_id, turnId: row.turn_id,
    agentId: row.agent_id, resourceKeys: stored_resource_keys(row.resource_keys_json),
  };
}

export function operation_slot_claim(operation: Payload, schedule: Payload, consumes: boolean): Payload {
  if (OPERATION_TERMINAL_STATUSES.has(schedule.queue_status)) return { claimed: false };
  const stored = json_loads_dict(schedule.slot_claim_json);
  if (Object.keys(stored).length || !consumes || !ACTIVE_QUEUE_STATUSES.has(schedule.queue_status)) return stored;
  return {
    claimed: true, workerId: optional_string(schedule.worker_id),
    projectKey: optional_string(operation.project_id) || (operation.cwd ? path_key(operation.cwd) : null),
    threadId: optional_string(operation.thread_id), turnId: optional_string(operation.turn_id),
    claimedAt: schedule.scheduled_at, source: "derived_from_running_operation",
  };
}

function operation_scheduling_row_to_tool(row: Payload, consumes: boolean): Payload {
  return {
    ...operation_summary(row), operationStatus: row.operation_status, queueStatus: row.queue_status,
    queuedReason: row.queued_reason, submitterConfigFingerprint: row.submitter_config_fingerprint,
    priority: row.priority, estimatedCostClass: row.estimated_cost_class, slotClaim: operation_slot_claim(row, row, consumes),
    workerId: row.worker_id, scheduledAt: row.scheduled_at, updatedAt: row.updated_at,
  };
}

function resource_lock_row_to_tool(row: Payload): Payload {
  const planned = !row.worker_id || ["planned", "unknown"].includes(row.worker_id);
  return {
    lockKey: row.lock_key, operationId: row.operation_id, threadId: row.thread_id, projectId: row.project_id,
    lockMode: row.lock_mode, workerId: planned ? null : row.worker_id, planned, expiresAt: row.expires_at, createdAt: row.created_at,
  };
}

// Count Unicode code points without allocating an array for an unbounded
// result we may be about to omit.
function character_count(value: string): number {
  let count = value.length;
  for (const char of value) if (char.length === 2) count--;
  return count;
}

function bounded_worker_command_result(value: unknown, include: boolean, maxResultChars: number): Payload {
  const raw = String(value || "");
  const storedChars = character_count(raw);
  const base: Payload = {
    result: null, resultAvailable: Boolean(raw), resultIncluded: false, resultTruncated: false,
    resultStoredChars: storedChars, resultWarning: null,
  };
  if (!raw) return base;
  if (!include) return { ...base, resultWarning: "result_omitted_by_request" };
  if (!maxResultChars) return { ...base, resultTruncated: true, resultWarning: "max_result_chars_zero" };
  if (storedChars > maxResultChars) return {
    ...base, resultTruncated: true, resultWarning: "stored_result_exceeds_max_result_chars",
    result: { truncated: true, storedChars, maxResultChars },
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ...base, resultIncluded: true, resultWarning: "invalid_result_json",
      result: { available: true, parseError: "invalid_result_json" },
    };
  }
  const result = compact_worker_payload(isObject(parsed) ? parsed : { value: parsed });
  const compactedChars = character_count(canonical_json(result, true));
  if (compactedChars > maxResultChars) return {
    ...base, resultTruncated: true, resultWarning: "compacted_result_exceeds_max_result_chars",
    result: { truncated: true, storedChars, compactedChars, maxResultChars },
  };
  return { ...base, result, resultIncluded: true };
}

// Keep all candidates independent of the requested public page size.
export function scheduling_workers(storage: McpStorage): Payload[] {
  return storage.all("SELECT * FROM codex_workers WHERE role = 'worker' AND status IN ('running','degraded') ORDER BY last_heartbeat_at DESC")
    .map(worker_row_to_tool);
}

function admission_reason(workers: Payload[], fingerprint: string, runner: string) {
  const live = workers.filter(worker => worker.effectiveStatus === "running");
  if (!live.length) {
    if (!workers.length) return "no_live_worker";
    return workers[0].effectiveStatus === "stale" ? "stale_heartbeat" : "worker_unavailable";
  }
  const matching = live.filter(worker => worker.configFingerprint === fingerprint);
  if (!matching.length) return "config_fingerprint_mismatch";
  if (matching.some(worker => worker.runners?.[runner] === true)) return "compatible_worker_available";
  // Pre-upgrade workers have not attested their runtime capabilities.
  return matching.some(worker => worker.runners) ? "runner_unavailable" : "worker_unavailable";
}

export function annotate_worker_compatibility(entry: Payload, workers: Payload[], runner = "codex_app_server"): void {
  const submitter = optional_string(entry.submitterConfigFingerprint);
  const reason = submitter ? admission_reason(workers, submitter, runner) : "unknown_submitter_config";
  const compatibleWorkerAvailable = reason === "compatible_worker_available";
  entry.workerCompatibility = { compatibleWorkerAvailable, reason };
  if (reason === "config_fingerprint_mismatch") {
    const fingerprints = workers.filter(worker => worker.effectiveStatus === "running").map(worker => worker.configFingerprint);
    entry.workerCompatibility.submitterConfigFingerprint = submitter;
    entry.workerCompatibility.liveWorkerConfigFingerprints = [...new Set(fingerprints)].sort().slice(0, 100);
  }
  // Slot and backpressure hints describe the last scheduling pass. If its
  // worker disappears, project current availability without rewriting the
  // scheduler's decision or hiding independent resource lock conflicts.
  const capacity = queued_reason_action(entry.queuedReason) === "wait_for_worker_slot" || entry.queuedReason === "app_server_backpressure";
  if (submitter && !compatibleWorkerAvailable && entry.queueStatus === "queued" && capacity) {
    entry.queuedReason = reason;
  }
}

function queue_entry_should_be_visible(entry: Payload, storage: McpStorage): boolean {
  if (OPERATION_TERMINAL_STATUSES.has(entry.operationStatus) ||
      (entry.queueStatus !== "queued" && !ACTIVE_QUEUE_STATUSES.has(entry.queueStatus))) return false;
  const turnId = optional_string(entry.turnId);
  const tracked = turnId ? storage.get_tracked_turn(turnId) : null;
  return !tracked || TURN_ACTIVE_STATUSES.has(tracked.status);
}

function queue_next_action(queued: Payload[]): string {
  if (!queued.length) return "none";
  const actions = new Set(queued.map(entry => queued_reason_action(entry.queuedReason)));
  return ["wait_for_resource_lock", "inspect_worker_health", "wait_for_worker_slot"].find(action => actions.has(action)) ?? "poll_queue";
}

function compact_worker_payload(payload: Payload): unknown {
  function strip(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(strip);
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (key === "appServerResult") return [key, { present: true, redacted: true }];
      if (typeof item === "string" && ["path", "transcriptpath", "sessionpath"].includes(key.toLowerCase())) {
        return [key, "[redacted-path]"];
      }
      return [key, strip(item)];
    }));
  }
  return strip(redact_payload(payload));
}

function concurrency_limits_to_tool(config: ServerConfig): Payload {
  return {
    maxActiveTurnsGlobal: config.max_active_turns_global, maxActiveTurnsPerProject: config.max_active_turns_per_project,
    maxActiveTurnsPerAgent: config.max_active_turns_per_agent, maxActiveTurnsPerThread: config.max_active_turns_per_thread,
    maxActiveWriteTurnsPerProject: config.max_active_write_turns_per_project, maxAppServerPendingRequests: config.max_app_server_pending_requests,
  };
}
