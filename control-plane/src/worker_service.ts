import {
  bounded_int, canonical_json, isObject, json_loads_dict, optional_string, required_string, staleness_seconds, type Payload,
} from "./common.js";
import { path_key, type ServerConfig } from "./config.js";
import { redact_payload } from "./diagnostics.js";
import { invalid_argument } from "./errors.js";
import { operation_consumes_turn_slot } from "./lock_planner.js";
import { get_logger } from "./logging_utils.js";
import {
  ACTIVE_QUEUE_STATUSES, OPERATION_STARTABLE_STATUSES, OPERATION_TERMINAL_STATUSES, TURN_ACTIVE_STATUSES,
} from "./statuses.js";
import type { McpStorage } from "./storage.js";
import type { ToolService } from "./tools.js";

const log = get_logger("worker_service");
const SLOT_STARTING_STATUSES = [...OPERATION_STARTABLE_STATUSES].filter(status => status !== "queued");
const isLiveWorker = (worker: Payload) => worker.role === "worker" && worker.effectiveStatus === "running";
const isBlockedByLock = (reason: string) => reason === "resource_lock_conflict" || reason === "write_project_slot_limit";

// Internal cancellation is not part of the public JSON contract. A symbol
// cannot be forged by a client or included in persisted request payloads.
export const command_signal = Symbol("worker_command_signal");
export type CommandArgs = Payload & { [command_signal]?: AbortSignal };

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

  codex_get_worker_status(args: Payload): Payload {
    const limit = bounded_int(args.limit ?? 20, 1, 100);
    const workers = this.ctx.storage.list_workers({ limit }).map(worker_row_to_tool);
    const recentCommands = args.include_recent_commands ? this.recent_commands(limit) : [];
    const live = workers.some(isLiveWorker);
    return {
      ok: true, executionMode: this.ctx.config.execution_mode, workerOwner: this.ctx.worker_owner,
      configFingerprint: this.ctx.config_fingerprint, startupRecovery: this.ctx.startup_recovery, workers, recentCommands,
      nextRecommendedAction: live ? "none" : "inspect_worker_health", recommendedPollAfterSeconds: 10, pollRecommended: !live,
    };
  }

  codex_get_queue_status(args: Payload): Payload {
    const limit = bounded_int(args.limit ?? 100, 1, 500);
    const status = optional_string(args.status);
    const { storage } = this.ctx;
    const fingerprints = live_worker_fingerprints(storage.list_workers({ limit }).map(worker_row_to_tool));
    const operations = storage.list_operation_scheduling({ limit }).map(operation_scheduling_row_to_tool)
      .filter(entry => (args.include_terminal || queue_entry_should_be_visible(entry, storage)) && (!status || entry.queueStatus === status));
    const queueReasons: Record<string, number> = Object.create(null);
    for (const entry of operations) {
      annotate_worker_compatibility(entry, fingerprints);
      const reason = entry.queuedReason || "none";
      queueReasons[reason] = (queueReasons[reason] ?? 0) + 1;
    }
    const queuedOperations = operations.filter(entry => entry.queueStatus === "queued");
    const running = operations.filter(entry => ACTIVE_QUEUE_STATUSES.has(entry.queueStatus));
    const runningOperations = running.filter(queue_entry_consumes_turn_slot);
    const auxiliaryOperations = running.filter(entry => !queue_entry_consumes_turn_slot(entry));
    const blockedByLocks = queuedOperations.filter(entry => isBlockedByLock(entry.queuedReason));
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
    const payload = worker_command_row_to_tool(row, { include_result: Boolean(args.include_result ?? true), max_result_chars });
    const pollRecommended = !["completed", "failed", "timed_out", "cancelled", "canceled"].includes(payload.status);
    const elapsedMs = Math.trunc(performance.now() - started);
    if (elapsedMs > 2000) {
      payload.slowStatusEndpoint = { code: "slow_status_endpoint", elapsedMs, toolName: "codex_get_worker_command_status" };
      log.warning("slow status endpoint name=codex_get_worker_command_status elapsed_ms=%d command_id=%s", elapsedMs, command_id);
    }
    return {
      ...payload, ok: true, elapsedMs, pollRecommended, recommendedPollAfterSeconds: pollRecommended ? 2 : 0,
      nextRecommendedAction: pollRecommended ? "poll_worker_command" : payload.status === "timed_out" ? "inspect_worker_command" : "none",
    };
  }
}

export function worker_row_to_tool(row: Payload): Payload {
  const stalenessSeconds = staleness_seconds(row.last_heartbeat_at);
  return {
    workerId: row.worker_id, role: row.role, status: row.status,
    effectiveStatus: row.status === "running" && (stalenessSeconds ?? 0) >= 120 ? "stale" : row.status,
    pid: row.pid, hostname: row.hostname, configFingerprint: row.config_fingerprint, startedAt: row.started_at,
    lastHeartbeatAt: row.last_heartbeat_at, activeOperationCount: row.active_operation_count || 0,
    activeTurnCount: row.active_turn_count || 0, appServerGeneration: row.app_server_generation,
    lastError: row.last_error, stalenessSeconds,
  };
}

function worker_command_row_to_tool(row: Payload, { include_result = true, max_result_chars = 12000 } = {}): Payload {
  const timeout = String(row.result_json || "").includes('"commandTimedOut"')
    || String(row.last_error || "").toLowerCase().includes("timed out");
  const status = row.status === "running" && timeout ? "timed_out" : row.status;
  return {
    commandId: row.command_id, commandType: row.command_type, status, commandTimedOut: status === "timed_out" || timeout,
    request: compact_worker_payload(json_loads_dict(row.request_json)),
    ...bounded_worker_command_result(row.result_json, include_result, max_result_chars),
    workerId: row.worker_id, createdAt: row.created_at, updatedAt: row.updated_at,
    completedAt: row.completed_at, lastError: row.last_error,
  };
}

function operation_summary(row: Payload): Payload {
  return {
    operationId: row.operation_id, operationType: row.operation_type, projectId: row.project_id,
    cwdKey: row.cwd ? path_key(row.cwd) : null, threadId: row.thread_id, turnId: row.turn_id,
    agentId: row.agent_id, resourceKeys: json_list(row.resource_keys_json),
  };
}

export function operation_scheduling_row_to_tool(row: Payload): Payload {
  let slotClaim = json_loads_dict(row.slot_claim_json);
  if (!Object.keys(slotClaim).length && ACTIVE_QUEUE_STATUSES.has(row.queue_status) && operation_consumes_turn_slot(row, json_loads_dict(row.request_json))) {
    slotClaim = {
      claimed: true, workerId: row.worker_id, threadId: row.thread_id, turnId: row.turn_id,
      claimedAt: row.scheduled_at, source: "derived_from_running_operation",
    };
  }
  return {
    ...operation_summary(row), operationStatus: row.operation_status, queueStatus: row.queue_status,
    queuedReason: row.queued_reason, submitterConfigFingerprint: row.submitter_config_fingerprint,
    priority: row.priority, estimatedCostClass: row.estimated_cost_class, slotClaim,
    workerId: row.worker_id, scheduledAt: row.scheduled_at, updatedAt: row.updated_at,
  };
}

function queue_entry_consumes_turn_slot(entry: Payload): boolean {
  return entry.operationType !== "steer_turn" && !(entry.operationType === "fork_thread" && !entry.turnId && !entry.slotClaim.claimed);
}

export function resource_lock_row_to_tool(row: Payload): Payload {
  const planned = !row.worker_id || ["planned", "unknown"].includes(row.worker_id);
  return {
    lockKey: row.lock_key, operationId: row.operation_id, threadId: row.thread_id, projectId: row.project_id,
    lockMode: row.lock_mode, workerId: planned ? null : row.worker_id, planned, expiresAt: row.expires_at, createdAt: row.created_at,
  };
}

export function json_list(value: unknown): unknown[] {
  try {
    const parsed: unknown = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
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

export function live_worker_fingerprints(workers: Payload[]): Set<string> {
  return new Set(workers.filter(isLiveWorker).map(worker => worker.configFingerprint).filter(Boolean));
}

export function annotate_worker_compatibility(entry: Payload, fingerprints: Set<string>): void {
  const submitter = optional_string(entry.submitterConfigFingerprint);
  if (!submitter || !fingerprints.size) {
    entry.workerCompatibility = {
      compatibleWorkerAvailable: fingerprints.size > 0, reason: submitter ? "no_live_worker" : "unknown_submitter_config",
    };
  } else if (fingerprints.has(submitter)) {
    entry.workerCompatibility = { compatibleWorkerAvailable: true, reason: "compatible_worker_available" };
  } else {
    entry.workerCompatibility = {
      compatibleWorkerAvailable: false, reason: "config_fingerprint_mismatch",
      submitterConfigFingerprint: submitter, liveWorkerConfigFingerprints: [...fingerprints].sort(),
    };
    if (entry.queueStatus === "queued" && entry.queuedReason === "waiting_for_worker") {
      entry.queuedReason = "config_fingerprint_mismatch";
    }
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
  const reasons = queued.map(entry => entry.queuedReason);
  if (reasons.some(isBlockedByLock)) return "wait_for_resource_lock";
  if (reasons.some(reason => ["worker_health_degraded", "app_server_backpressure", "config_fingerprint_mismatch"].includes(reason))) {
    return "inspect_worker_health";
  }
  if (reasons.some(reason => ["global_slot_limit", "project_slot_limit", "agent_slot_limit", "thread_slot_limit", "waiting_for_worker"].includes(reason))) {
    return "wait_for_worker_slot";
  }
  return "poll_queue";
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

export function concurrency_limits_to_tool(config: ServerConfig): Payload {
  return {
    maxActiveTurnsGlobal: config.max_active_turns_global, maxActiveTurnsPerProject: config.max_active_turns_per_project,
    maxActiveTurnsPerAgent: config.max_active_turns_per_agent, maxActiveTurnsPerThread: config.max_active_turns_per_thread,
    maxActiveWriteTurnsPerProject: config.max_active_write_turns_per_project, maxAppServerPendingRequests: config.max_app_server_pending_requests,
  };
}
