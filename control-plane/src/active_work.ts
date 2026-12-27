import { json_loads_dict, optional_string, staleness_seconds, type Payload } from "./common.js";
import { execution_observation } from "./execution_observation.js";
import { OPERATION_ACTIVE_STATUSES, OPERATION_TERMINAL_STATUSES, TURN_ACTIVE_STATUSES } from "./statuses.js";
import type { McpStorage } from "./storage.js";

export const ACTIVE_QUEUE_STATUSES = new Set(["scheduled", "running"]);
export const ACTIVE_TURN_CANDIDATE_STATUSES = new Set(TURN_ACTIVE_STATUSES);

export function worker_active_turns_snapshot(storage: Pick<McpStorage, "all">, { limit = 100 } = {}): Payload {
  const rows = storage.all(`
    SELECT ops.operation_id, ops.operation_type, ops.status AS operation_status,
           ops.thread_id, ops.turn_id, ops.project_id, ops.cwd, ops.request_json,
           ops.updated_at AS operation_updated_at,
           sched.queue_status, sched.agent_id, sched.worker_id,
           turns.status AS turn_status, turns.updated_at AS turn_updated_at,
           turns.process_generation AS process_generation,
           COALESCE(turns.execution_json, ops.execution_json) AS execution_json
      FROM codex_operations AS ops
      LEFT JOIN codex_operation_scheduling AS sched ON sched.operation_id = ops.operation_id
      LEFT JOIN tracked_turns AS turns ON turns.turn_id = ops.turn_id AND turns.thread_id = ops.thread_id
        AND (ops.app_server_generation IS NULL OR ops.app_server_generation = turns.process_generation)
     WHERE sched.queue_status IN ('scheduled', 'running')
        OR ops.status IN (${[...OPERATION_ACTIVE_STATUSES].map(() => "?").join(",")})
        OR turns.status IN (${[...ACTIVE_TURN_CANDIDATE_STATUSES].map(() => "?").join(",")})
     ORDER BY COALESCE(turns.updated_at, ops.updated_at) DESC
     LIMIT ?
  `, [...OPERATION_ACTIVE_STATUSES, ...ACTIVE_TURN_CANDIDATE_STATUSES, limit]);
  const active: Payload[] = [];
  const excluded: Payload[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const item = active_turn_from_candidate(row);
    if (typeof item === "string") {
      excluded.push({
        operationId: row.operation_id, turnId: row.turn_id, operationStatus: row.operation_status,
        turnStatus: row.turn_status, queueStatus: row.queue_status, reason: item,
      });
    } else if (!seen.has(item.turnId)) {
      seen.add(item.turnId);
      active.push(item);
    }
  }
  return {
    activeTurns: active, activeTurnCount: active.length, staleActiveRecordsExcluded: excluded.length,
    excludedRecords: excluded.slice(0, 20),
  };
}

function active_turn_from_candidate(row: Payload): Payload | string {
  const operationStatus = String(row.operation_status || "");
  const turnStatus = String(row.turn_status || "");
  const queueStatus = String(row.queue_status || "");
  const operationType = String(row.operation_type || "");
  const turnId = optional_string(row.turn_id);
  if (OPERATION_TERMINAL_STATUSES.has(operationStatus)) return "terminal_operation";
  if (operationType === "steer_turn") return "auxiliary_operation";
  if (operationType === "fork_thread" && !optional_string(json_loads_dict(row.request_json).message)) return "fork_only_operation";
  if (!turnId) return "no_turn_id";
  if (turnStatus) {
    if (!TURN_ACTIVE_STATUSES.has(turnStatus)) return "non_active_turn_status:" + turnStatus;
  } else if (!ACTIVE_QUEUE_STATUSES.has(queueStatus) && !OPERATION_ACTIVE_STATUSES.has(operationStatus)) {
    return "not_active";
  }
  const status = turnStatus || operationStatus || queueStatus;
  const executionObservation = execution_observation(row, status);
  const updatedAt = row.turn_updated_at || row.operation_updated_at;
  return {
    operationId: row.operation_id, operationType, status, executionObservation,
    operationStatus, queueStatus: queueStatus || null, threadId: row.thread_id, turnId, projectId: row.project_id,
    agentId: row.agent_id, workerId: row.worker_id, updatedAt,
    stalenessSeconds: staleness_seconds(executionObservation.lastObservedAt || updatedAt),
    processGeneration: row.process_generation, source: "worker_state",
  };
}
