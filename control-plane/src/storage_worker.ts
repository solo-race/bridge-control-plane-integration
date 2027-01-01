import { canonical_json, type Payload } from "./common.js";
import { OPERATION_TERMINAL_STATUSES } from "./statuses.js";
import type { Limit, StorageConstructor } from "./storage_database.js";

interface Worker {
  status: string;
  last_heartbeat_at: string;
  active_operation_count?: number;
  active_turn_count?: number;
  app_server_generation?: number | null;
  last_error?: string | null;
  worker_id: string;
  role: string;
  pid: number;
  hostname: string;
  config_fingerprint: string;
  runners?: { codex_app_server: boolean; pi_rpc: boolean | null };
  started_at: string;
}
interface Queue {
  queue_status: string;
  queued_reason: string | null;
  updated_at: string;
}
interface Schedule extends Queue {
  operation_id: string;
  agent_id: string | null;
  priority: string;
  estimated_cost_class: string;
  resource_keys: string[];
  created_at: string;
}
interface Claim extends Queue {
  worker_id?: string | null;
  slot_claim?: Payload | null;
  scheduled_at?: string | null;
}
interface ThreadLock {
  thread_id: string | null;
  project_id: string | null;
  worker_id: string | null;
  expires_at: string;
  created_at: string;
}
interface Command {
  command_id: string;
  command_type: string;
  status: string;
  request: Payload;
  created_at: string;
  updated_at: string;
}
interface Snapshot {
  snapshot_key: string;
  snapshot_type: string;
  payload: Payload;
  created_at: string;
  expires_at?: string | null;
}

export function withWorkers<T extends StorageConstructor>(Base: T) {
  return class extends Base {
    upsert_worker({ runners, ...worker }: Worker): void {
      this.execute_write_with_retry(`
        INSERT INTO codex_workers(
          worker_id, role, status, pid, hostname, config_fingerprint, runners_json,
          started_at, last_heartbeat_at, active_operation_count, active_turn_count, app_server_generation, last_error
        ) VALUES(
          :worker_id, :role, :status, :pid, :hostname, :config_fingerprint, :runners_json,
          :started_at, :last_heartbeat_at, :active_operation_count, :active_turn_count, :app_server_generation, :last_error
        ) ON CONFLICT(worker_id) DO UPDATE SET
          role=excluded.role, status=excluded.status, pid=excluded.pid, hostname=excluded.hostname,
          config_fingerprint=excluded.config_fingerprint, runners_json=excluded.runners_json, last_heartbeat_at=excluded.last_heartbeat_at,
          active_operation_count=excluded.active_operation_count, active_turn_count=excluded.active_turn_count,
          app_server_generation=excluded.app_server_generation, last_error=excluded.last_error
      `, { active_operation_count: 0, active_turn_count: 0, runners_json: runners ? JSON.stringify(runners) : null, ...worker });
    }

    list_workers({ limit = 50 }: Limit = {}): Payload[] {
      return this.all("SELECT * FROM codex_workers ORDER BY last_heartbeat_at DESC LIMIT ?", [limit]);
    }

    get_worker(worker_id: string): Payload | null {
      return this.get("SELECT * FROM codex_workers WHERE worker_id = ?", [worker_id]);
    }

    upsert_operation_scheduling({ resource_keys, ...schedule }: Schedule): void {
      // Re-submitting queue metadata must not undo a worker's existing claim.
      this.execute_write_with_retry(`
        INSERT INTO codex_operation_scheduling(
          operation_id, agent_id, queue_status, queued_reason, priority,
          estimated_cost_class, resource_keys_json, created_at, updated_at
        ) VALUES(
          :operation_id, :agent_id, :queue_status, :queued_reason, :priority,
          :estimated_cost_class, :resource_keys_json, :created_at, :updated_at
        ) ON CONFLICT(operation_id) DO UPDATE SET
          agent_id=excluded.agent_id, priority=excluded.priority,
          estimated_cost_class=excluded.estimated_cost_class, resource_keys_json=excluded.resource_keys_json,
          updated_at=excluded.updated_at
      `, { ...schedule, resource_keys_json: canonical_json(resource_keys, true) });
    }

    get_operation_scheduling(operation_id: string): Payload | null {
      return this.get("SELECT * FROM codex_operation_scheduling WHERE operation_id = ?", [operation_id]);
    }

    update_operation_scheduling(operation_id: string, { slot_claim, ...fields }: Claim): void {
      this.execute_write_with_retry(`
        UPDATE codex_operation_scheduling SET
          queue_status=:queue_status, queued_reason=:queued_reason, updated_at=:updated_at,
          worker_id=COALESCE(:worker_id, worker_id), slot_claim_json=:slot_claim_json,
          scheduled_at=COALESCE(:scheduled_at, scheduled_at)
        WHERE operation_id=:operation_id
      `, { ...fields, operation_id, slot_claim_json: slot_claim == null ? null : JSON.stringify(slot_claim) });
    }

    list_operation_scheduling({ limit = 100 }: Limit = {}): Payload[] {
      return this.all(`
        SELECT sched.*, ops.status AS operation_status, ops.phase, ops.thread_id, ops.turn_id,
               ops.project_id, ops.cwd, ops.operation_type, ops.request_json,
               ops.submitter_config_fingerprint, ops.updated_at AS operation_updated_at
        FROM codex_operation_scheduling AS sched
        LEFT JOIN codex_operations AS ops ON ops.operation_id = sched.operation_id
        ORDER BY sched.updated_at DESC LIMIT ?`, [limit]);
    }

    cleanup_resource_locks({ now }: { now: string }): number {
      // A long tool or an unreachable owner can outlive the lock TTL.
      const expired = `FROM codex_resource_locks WHERE expires_at <= ? AND NOT EXISTS (
          SELECT 1 FROM codex_operations AS op WHERE op.operation_id = codex_resource_locks.operation_id
          AND op.status IN ('starting_app_server','starting_thread','starting_turn','starting_review',
            'running','first_message_received','waiting_for_user_input','waiting_for_approval')
        )`;
      // Polling an idle queue must not compete with heartbeat writes. Repeat
      // the entire eligibility check in DELETE in case the owner changed.
      if (!this.get(`SELECT 1 ${expired} LIMIT 1`, [now])) return 0;
      return Number(this.execute_write_with_retry(`DELETE ${expired}`, [now]).changes);
    }

    list_resource_locks({ operation_id, limit = 200 }: Limit & { operation_id?: string | null } = {}): Payload[] {
      return operation_id
        ? this.all("SELECT * FROM codex_resource_locks WHERE operation_id = ? ORDER BY created_at DESC LIMIT ?", [operation_id, limit])
        : this.all("SELECT * FROM codex_resource_locks ORDER BY created_at DESC LIMIT ?", [limit]);
    }

    replace_resource_locks_for_operation({ operation_id, locks }: { operation_id: string; locks: Payload[] }): void {
      // A single conflicting resource must leave the whole old lock set intact.
      this.transaction(() => {
        this.run("DELETE FROM codex_resource_locks WHERE operation_id = ?", [operation_id]);
        for (const lock of locks) {
          this.run(`
            INSERT INTO codex_resource_locks(
              lock_key, operation_id, thread_id, project_id, lock_mode, worker_id, expires_at, created_at
            ) VALUES(
              :lock_key, :operation_id, :thread_id, :project_id, :lock_mode, :worker_id, :expires_at, :created_at
            )`, { ...lock, operation_id, lock_mode: lock.lock_mode || "exclusive" });
        }
      });
    }

    release_resource_locks_for_operation(operation_id: string): void {
      this.execute_write_with_retry("DELETE FROM codex_resource_locks WHERE operation_id = ?", [operation_id]);
    }

    backfill_resource_lock_thread(
      operation_id: string, { thread_id, project_id = null }: { thread_id: string | null; project_id?: string | null },
    ): void {
      if (!thread_id) return;
      if (!this.get(`SELECT 1 FROM codex_resource_locks WHERE operation_id = ?
        AND (thread_id IS NULL OR (project_id IS NULL AND ? IS NOT NULL)) LIMIT 1`, [operation_id, project_id])) return;
      this.execute_write_with_retry(`
        UPDATE codex_resource_locks
        SET thread_id = COALESCE(thread_id, ?), project_id = COALESCE(project_id, ?)
        WHERE operation_id = ?`, [thread_id, project_id, operation_id]);
    }

    ensure_thread_active_lock_for_operation(operation_id: string, lock: ThreadLock): boolean {
      if (!lock.thread_id) return false;
      const key = `thread:${lock.thread_id}:active-turn`;
      const owner = this.get("SELECT operation_id FROM codex_resource_locks WHERE lock_key = ?", [key]);
      if (owner) return owner.operation_id === operation_id;
      // A status reader may have started before another connection settled
      // the operation. Never recreate that released lock from a stale read.
      return this.execute_write_with_retry(`
        INSERT OR IGNORE INTO codex_resource_locks(
          lock_key, operation_id, thread_id, project_id, lock_mode, worker_id, expires_at, created_at
        ) SELECT ?, ?, ?, ?, 'exclusive', ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM codex_operations WHERE operation_id = ?
            AND (phase = 'receipt_pending' OR status IN (${[...OPERATION_TERMINAL_STATUSES].map(() => "?")})))`, [
        key, operation_id, lock.thread_id, lock.project_id,
        lock.worker_id || "unknown", lock.expires_at, lock.created_at, operation_id, ...OPERATION_TERMINAL_STATUSES,
      ]).changes > 0;
    }

    create_worker_command({ request, ...command }: Command): boolean {
      return this.execute_write_with_retry(`
        INSERT OR IGNORE INTO codex_worker_commands(
          command_id, command_type, status, request_json, created_at, updated_at
        ) VALUES (:command_id, :command_type, :status, :request_json, :created_at, :updated_at)
      `, { ...command, request_json: canonical_json(request, true) }).changes > 0;
    }

    get_worker_command(command_id: string): Payload | null {
      return this.get("SELECT * FROM codex_worker_commands WHERE command_id = ?", [command_id]);
    }

    list_worker_commands({ status, limit = 50 }: Limit & { status?: string | null } = {}): Payload[] {
      return status
        ? this.all("SELECT * FROM codex_worker_commands WHERE status = ? ORDER BY updated_at ASC LIMIT ?", [status, limit])
        : this.all("SELECT * FROM codex_worker_commands ORDER BY updated_at DESC LIMIT ?", [limit]);
    }

    // Delivery order is SQLite insertion order, not the mutable updated_at
    // (nor a wall clock with ties). Check older aliases inside the claim
    // transaction even when the worker is scanning a later page.
    has_prior_control(sequence: number, operation: string | null, turn: string | null, interaction: string | null): boolean {
      return !!this.get(`
        SELECT 1 FROM codex_worker_commands c
         WHERE c.status IN ('queued', 'running') AND c.rowid < :sequence
           AND ((c.command_type = 'codex_interrupt_turn' AND (
             c.request_json ->> '$.arguments.operation_id' = :operation OR
             COALESCE(c.request_json ->> '$.arguments.turn_id',
               (SELECT turn_id FROM codex_operations WHERE operation_id = c.request_json ->> '$.arguments.operation_id')) = :turn))
             OR (c.command_type = 'codex_answer_pending_interaction' AND (
               c.request_json ->> '$.arguments.interaction_id' = :interaction OR
               (SELECT turn_id FROM pending_interactions WHERE interaction_id = c.request_json ->> '$.arguments.interaction_id') = :turn)))
         LIMIT 1`, { sequence, operation, turn, interaction });
    }

    upsert_status_snapshot({ payload, ...snapshot }: Snapshot): void {
      this.execute_write_with_retry(`
        INSERT INTO codex_status_snapshots(snapshot_key, snapshot_type, payload_json, created_at, expires_at)
        VALUES (:snapshot_key, :snapshot_type, :payload_json, :created_at, :expires_at)
        ON CONFLICT(snapshot_key) DO UPDATE SET
          snapshot_type=excluded.snapshot_type,
          payload_json=excluded.payload_json, created_at=excluded.created_at, expires_at=excluded.expires_at
      `, { ...snapshot, payload_json: canonical_json(payload, true) });
    }

    get_latest_status_snapshot(snapshot_type: string): Payload | null {
      return this.get("SELECT * FROM codex_status_snapshots WHERE snapshot_type = ? ORDER BY created_at DESC LIMIT 1", [snapshot_type]);
    }
  };
}
