import { json_loads_dict, type Payload } from "./common.js";
import { execution_json } from "./execution_observation.js";
import { OPERATION_ACTIVE_STATUSES, OPERATION_STARTABLE_STATUSES, PROMPT_SUBMISSION_CLEANUP_STATUSES } from "./statuses.js";
import type { Limit, StorageConstructor, TurnFilter } from "./storage_database.js";

interface WorkerConfig {
  worker_config_fingerprint?: string | null;
  allow_cross_config_recovery?: boolean;
}
interface Lease { lease_owner: string; now: string; lease_expires_at: string }
interface StaleFilter extends Limit { stale_before: string }
interface StatusFilter extends Limit { status?: string | null }
interface PromptFilter extends TurnFilter, Limit { operation_id?: string | null; workflow_id?: string | null }

const startable = [...OPERATION_STARTABLE_STATUSES].sort();
const active = [...OPERATION_ACTIVE_STATUSES].sort();
const terminal = [...PROMPT_SUBMISSION_CLEANUP_STATUSES].sort();
const placeholders = (values: string[]) => values.map(() => "?").join(",");
const available = "(lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)";
const exhausted = `status IN (${placeholders(startable)}) AND ${available}
  AND COALESCE(attempt_count, 0) >= COALESCE(max_attempts, 3)`;
const canStart = `status IN (${placeholders(startable)})
  AND COALESCE(attempt_count, 0) < COALESCE(max_attempts, 3)
  AND (attempt_count = 0 OR request_json ->> 'runner' IS NOT 'pi_rpc')
  AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`;
const promptLinks = ["chat_id", "thread_id", "turn_id", "workflow_id", "status", "updated_at"];

// A steer carries the existing target from submission onwards. Both the
// legacy and Node writers persist result_json only after turn/steer succeeds.
export function has_turn_receipt(row: Payload): boolean {
  return !!row.turn_id && (row.operation_type !== "steer_turn" || !!row.result_json);
}

// For a steer the generation is written immediately before dispatch. Once
// that point is reached, losing the reply is not permission to send it again.
export function steer_delivery_uncertain(row: Payload): boolean {
  return row.operation_type === "steer_turn" && row.attempt_count > 0 && row.app_server_generation != null && !row.result_json;
}

export const UNKNOWN_STEER = "Worker lost the turn/steer receipt; the steering input was not retried.";

function recovery_ids(rows: Payload[], recover: (row: Payload) => string) {
  const ids = {
    resetOperationIds: [] as string[], runningOperationIds: [] as string[], completedOperationIds: [] as string[],
    failedOperationIds: [] as string[], unknownOperationIds: [] as string[],
  };
  for (const row of rows) {
    switch (recover(row)) {
      case "queued": ids.resetOperationIds.push(row.operation_id); break;
      case "running": ids.runningOperationIds.push(row.operation_id); break;
      case "completed": ids.completedOperationIds.push(row.operation_id); break;
      case "failed": ids.failedOperationIds.push(row.operation_id); break;
      case "unknown_after_app_server_exit": ids.unknownOperationIds.push(row.operation_id); break;
    }
  }
  return ids;
}

export function withOperations<T extends StorageConstructor>(Base: T) {
  return class extends Base {
    create_thread_lifecycle_action(row: Payload): boolean {
      return this.run(`
        INSERT OR IGNORE INTO codex_thread_lifecycle_actions(
          action_id, action_type, thread_id, project_id, status, created_at, updated_at, completed_at,
          request_json, result_json, last_error, app_server_generation, observed_event_id, target_turn_id
        ) VALUES(
          :action_id, :action_type, :thread_id, :project_id, :status, :created_at, :updated_at, :completed_at,
          :request_json, :result_json, :last_error, :app_server_generation, :observed_event_id, :target_turn_id
        )`, row).changes > 0;
    }

    update_thread_lifecycle_action(action_id: string, fields: Payload): void {
      this.update("codex_thread_lifecycle_actions", "action_id", action_id, fields, [
        "status", "project_id", "updated_at", "completed_at", "request_json", "result_json", "last_error",
        "app_server_generation", "observed_event_id", "target_turn_id",
      ]);
    }

    get_thread_lifecycle_action(action_id: string): Payload | null {
      return this.get("SELECT * FROM codex_thread_lifecycle_actions WHERE action_id = ?", [action_id]);
    }

    list_thread_lifecycle_actions({ thread_id, status, limit = 50 }: StatusFilter & { thread_id?: string | null } = {}): Payload[] {
      return this.all(`
        SELECT * FROM codex_thread_lifecycle_actions
        WHERE (:thread_id IS NULL OR thread_id = :thread_id) AND (:status IS NULL OR status = :status)
        ORDER BY updated_at DESC LIMIT :limit`, { thread_id: thread_id || null, status: status || null, limit });
    }

    create_operation(row: Payload): boolean {
      return this.run(`
        INSERT OR IGNORE INTO codex_operations(
          operation_id, client_request_id, operation_type, status, phase,
          project_id, chat_id, thread_id, turn_id, workflow_id, cwd, title,
          request_json, result_json, last_error, attempt_count,
          created_at, updated_at, started_at, completed_at, app_server_generation,
          latest_report_hash, final_report_json,
          lease_owner, lease_expires_at, next_attempt_at, max_attempts, last_heartbeat_at,
          submitter_config_fingerprint, worker_config_fingerprint, worker_config_summary_json
        ) VALUES(
          :operation_id, :client_request_id, :operation_type, :status, :phase,
          :project_id, :chat_id, :thread_id, :turn_id, :workflow_id, :cwd, :title,
          :request_json, :result_json, :last_error, :attempt_count,
          :created_at, :updated_at, :started_at, :completed_at, :app_server_generation,
          :latest_report_hash, :final_report_json,
          :lease_owner, :lease_expires_at, :next_attempt_at, :max_attempts, :last_heartbeat_at,
          :submitter_config_fingerprint, :worker_config_fingerprint, :worker_config_summary_json
        )`, { attempt_count: 0, max_attempts: 3, ...row }).changes > 0;
    }

    update_operation(operation_id: string, fields: Payload): void {
      this.update("codex_operations", "operation_id", operation_id, fields, [
        "status", "phase", "project_id", "chat_id", "thread_id", "turn_id", "workflow_id", "cwd", "title",
        "request_json", "result_json", "last_error", "attempt_count", "updated_at", "started_at", "completed_at",
        "app_server_generation", "latest_report_hash", "final_report_json", "lease_owner", "lease_expires_at",
        "next_attempt_at", "max_attempts", "last_heartbeat_at", "submitter_config_fingerprint",
        "worker_config_fingerprint", "worker_config_summary_json", "execution_json",
      ]);
    }

    // For durable dispatches only: no await may carry ownership across
    // runtime setup or another worker's recovery of a pre-send attempt.
    update_dispatch(operation_id: string, lease_owner: string, fields: Payload): void {
      this.transaction(() => {
        const row = this.get_operation(operation_id);
        if (row?.lease_owner !== lease_owner || !OPERATION_STARTABLE_STATUSES.has(row.status)) {
          throw new Error("Lost the operation lease during dispatch.");
        }
        this.update_operation(operation_id, fields);
      });
    }

    increment_operation_attempt(operation_id: string, { now, lease_owner, attempt_count }: {
      now: string; lease_owner: string; attempt_count: number;
    }): boolean {
      return this.run(`
        UPDATE codex_operations SET attempt_count = attempt_count + 1,
          started_at = COALESCE(started_at, ?), next_attempt_at = NULL, updated_at = ?
        WHERE operation_id = ? AND lease_owner = ? AND attempt_count = ? AND ${canStart}`,
      [now, now, operation_id, lease_owner, attempt_count, ...startable, now]).changes > 0;
    }

    acquire_operation_lease(operation_id: string, {
      lease_owner, now, lease_expires_at, worker_config_fingerprint = null, allow_cross_config_recovery = false,
    }: Lease & WorkerConfig & { config_mismatch_message?: string | null }): Payload | null {
      // Do the eligibility check, claim and read-back in one SQLite statement.
      // Another worker must never see a lease candidate between these steps.
      const check = !allow_cross_config_recovery && worker_config_fingerprint;
      return this.get(`
        UPDATE codex_operations SET lease_owner = ?, lease_expires_at = ?, last_heartbeat_at = ?,
          updated_at = ?, worker_config_fingerprint = ?
        WHERE operation_id = ? AND ${canStart} AND (lease_owner = ? OR ${available})
          ${check ? "AND (NULLIF(submitter_config_fingerprint, '') IS NULL OR submitter_config_fingerprint = ?)" : ""}
        RETURNING *`, [
        lease_owner, lease_expires_at, now, now, worker_config_fingerprint,
        operation_id, ...startable, now, lease_owner, now, ...(check ? [worker_config_fingerprint] : []),
      ]);
    }

    heartbeat_operation_lease(operation_id: string, { lease_owner, now, lease_expires_at }: Lease): boolean {
      return this.run(`
        UPDATE codex_operations SET lease_expires_at = ?, last_heartbeat_at = ?, updated_at = ?
        WHERE operation_id = ? AND lease_owner = ?`, [lease_expires_at, now, now, operation_id, lease_owner]).changes > 0;
    }

    release_operation_lease(operation_id: string, { lease_owner, updated_at }: { lease_owner: string; updated_at: string }): boolean {
      return this.run(`
        UPDATE codex_operations SET lease_owner = NULL, lease_expires_at = NULL, last_heartbeat_at = NULL, updated_at = ?
        WHERE operation_id = ? AND lease_owner = ?`, [updated_at, operation_id, lease_owner]).changes > 0;
    }

    list_startable_operations({
      now, limit = 50, worker_config_fingerprint, allow_cross_config_recovery = false, pi_enabled = true,
    }: WorkerConfig & Limit & { now: string; pi_enabled?: boolean }): Payload[] {
      const check = !allow_cross_config_recovery && worker_config_fingerprint;
      const scope = [
        check ? "AND (submitter_config_fingerprint IS NULL OR submitter_config_fingerprint = ?)" : "",
        pi_enabled ? "" : "AND (request_json ->> 'runner') IS NOT 'pi_rpc'",
      ].join(" ");
      const params = check ? [worker_config_fingerprint] : [];
      if (worker_config_fingerprint) {
        // Scheduler scans must sweep a final attempt whose lease expired
        // *after* startup. Such rows can never pass the lease eligibility
        // test below. Recheck under the write lock before touching them.
        const where = `FROM codex_operations WHERE ${exhausted} ${scope}`;
        const args = [...startable, now, ...params];
        if (this.get(`SELECT 1 ${where} LIMIT 1`, args)) this.transaction(() => {
          for (const row of this.all(`SELECT * ${where}`, args)) this.recover_unleased(row, now);
        });
      }
      return this.all(`
        SELECT * FROM codex_operations
        WHERE ${canStart} AND ${available} ${scope}
        ORDER BY updated_at ASC LIMIT ?`, [...startable, now, now, ...params, limit]);
    }

    private release_terminal_claim(operation_id: string, status: string, now: string): void {
      this.run("DELETE FROM codex_resource_locks WHERE operation_id = ?", [operation_id]);
      this.run(`UPDATE codex_operation_scheduling SET queue_status = ?, queued_reason = NULL,
        slot_claim_json = NULL, updated_at = ? WHERE operation_id = ?`, [status, now, operation_id]);
    }

    recover_expired_pi_operations({ now }: { now: string }): void {
      // A lease is not a process handle. Even an unacknowledged prompt may
      // have run. Keep its slot until that attempt produces actual evidence.
      const eligible = `status IN ('queued', 'starting_turn', 'running')
        AND phase != 'recovery_pending' AND attempt_count > 0 AND ${available} AND request_json ->> 'runner' = 'pi_rpc'`;
      if (!this.get(`SELECT 1 FROM codex_operations WHERE ${eligible} LIMIT 1`, [now])) return;
      this.transaction(() => {
        for (const row of this.all(`SELECT * FROM codex_operations WHERE ${eligible}`, [now])) this.recover_unleased(row, now);
      });
    }

    hold_uncertain_operation(row: Payload, now: string, reason: string, last_error: string): void {
      const { operation_id } = row;
      this.update_operation(operation_id, {
        status: "running", phase: "recovery_pending", last_error, updated_at: now,
        execution_json: execution_json(row, { kind: "unknown", reason }, now),
        lease_owner: null, lease_expires_at: null, last_heartbeat_at: null, next_attempt_at: null,
      });
      this.update_prompt_submission_by_operation(operation_id, { status: "running", updated_at: now });
      this.run(`UPDATE codex_operation_scheduling SET queue_status = 'running', queued_reason = NULL,
        updated_at = ? WHERE operation_id = ?`, [now, operation_id]);
    }

    cancel_queued_operation(operation_id: string, { now }: { now: string }): boolean {
      return this.transaction(() => {
        const { changes } = this.run(`
          UPDATE codex_operations SET status = 'interrupted', phase = 'interrupted', updated_at = ?, completed_at = ?
          WHERE operation_id = ? AND status = 'queued' AND lease_owner IS NULL`, [now, now, operation_id]);
        if (changes) {
          this.update_prompt_submission_by_operation(operation_id, { status: "interrupted", updated_at: now });
          this.release_terminal_claim(operation_id, "interrupted", now);
        }
        return changes > 0;
      });
    }

    mark_operation_failed_if_attempts_exhausted(operation_id: string, { updated_at, message }: {
      updated_at: string; message: string;
    }): boolean {
      return this.transaction(() => {
        const row = this.get(`SELECT * FROM codex_operations WHERE operation_id = ? AND ${exhausted}`,
          [operation_id, ...startable, updated_at]);
        return !!row && this.recover_unleased(row, updated_at, { message }) === "failed";
      });
    }

    // Called inside a transaction after checking the lease. Runtime receipts
    // and ambiguous side effects take precedence over the retry budget.
    private recover_unleased(row: Payload, now: string, { preserve_delay = false,
      message = "Operation exhausted max attempts before receiving a turn receipt." } = {}): string {
      const { operation_id, operation_type, thread_id } = row;
      const request = json_loads_dict(row.request_json);
      const fork = operation_type === "fork_thread";
      const fields: Payload = {
        lease_owner: null, lease_expires_at: null, last_heartbeat_at: null, next_attempt_at: null, updated_at: now,
      };
      let status: string;
      if (request.runner === "pi_rpc" && row.attempt_count > 0) {
        this.hold_uncertain_operation(row, now, "worker_lease_expired",
          "Worker lease expired during Pi execution; the prompt was not retried.");
        return "running";
      } else if (has_turn_receipt(row)) {
        status = "running";
      } else if (steer_delivery_uncertain(row) || (operation_type === "steer_turn" && row.status === "completed")) {
        status = "unknown_after_app_server_exit";
        fields.last_error = UNKNOWN_STEER;
        fields.latest_report_hash = fields.final_report_json = null;
      } else if (fork && thread_id && !String(request.message || "").trim()) {
        status = "completed";
        fields.last_error = null;
      } else if (operation_type === "review_start" && request._review_start_attempted) {
        this.hold_uncertain_operation(row, now, "review_receipt_missing",
          "No confirmed review/start response; review not retried.");
        return "running";
      } else if (fork && request._fork_start_attempted && !thread_id) {
        status = "unknown_after_app_server_exit";
        fields.last_error = row.last_error ?? "MCP server restarted after thread/fork attempt before forked thread id was persisted.";
      } else if (row.attempt_count >= (row.max_attempts ?? 3)) {
        status = "failed";
        fields.last_error = message;
      } else {
        status = "queued";
        if (preserve_delay) delete fields.next_attempt_at;
      }
      if (status !== "running" && status !== "queued") {
        fields.completed_at = now;
        this.release_terminal_claim(operation_id, status, now);
      }
      this.update_operation(operation_id, { ...fields, status, phase: status });
      if (status !== "unknown_after_app_server_exit") {
        this.update_prompt_submission_by_operation(operation_id, { status, updated_at: now });
      }
      return status;
    }

    recover_startup_operations({ now }: { now: string }): Payload {
      return this.transaction(() => {
        this.recover_expired_pi_operations({ now });
        const rows = this.all(`
          SELECT * FROM codex_operations
          WHERE (status IN (${placeholders(startable)}) OR
            (operation_type = 'steer_turn' AND result_json IS NULL AND status IN ('completed', ${placeholders(active)})))
            AND ${available}`, [...startable, ...active, now]);
        const { failedOperationIds, ...ids } = recovery_ids(rows, row => this.recover_unleased(row, now, { preserve_delay: true }));
        return failedOperationIds.length ? { ...ids, failedOperationIds } : ids;
      });
    }

    get_operation(operation_id: string): Payload | null {
      return this.get("SELECT * FROM codex_operations WHERE operation_id = ?", [operation_id]);
    }

    get_operation_by_client_request_id(client_request_id: string): Payload | null {
      return this.get("SELECT * FROM codex_operations WHERE client_request_id = ?", [client_request_id]);
    }

    get_latest_operation_for_thread(thread_id: string): Payload | null {
      return this.get(`
        SELECT * FROM codex_operations WHERE thread_id = ? OR chat_id = ?
        ORDER BY updated_at DESC, created_at DESC LIMIT 1`, [thread_id, thread_id]);
    }

    list_operations({ status, limit = 50 }: StatusFilter = {}): Payload[] {
      return this.all(`SELECT * FROM codex_operations ${status ? "WHERE status = ?" : ""} ORDER BY updated_at DESC LIMIT ?`,
        status ? [status, limit] : [limit]);
    }

    list_operations_for_workflow(workflow_id: string, { limit = 50 }: Limit = {}): Payload[] {
      return this.all("SELECT * FROM codex_operations WHERE workflow_id = ? ORDER BY updated_at DESC LIMIT ?", [workflow_id, limit]);
    }

    list_stale_operations({ stale_before, limit = 50 }: StaleFilter): Payload[] {
      return this.all(`
        SELECT * FROM codex_operations WHERE status IN (${placeholders(active)}) AND updated_at < ?
        ORDER BY updated_at ASC LIMIT ?`, [...active, stale_before, limit]);
    }

    recover_stale_operations({
      stale_before, now, operation_id, dry_run = true, limit = 50,
    }: StaleFilter & { now: string; operation_id?: string | null; dry_run?: boolean }): Payload {
      const recover = () => {
        const rows = this.all(`
          SELECT * FROM codex_operations
          WHERE status IN (${placeholders(startable)}) AND updated_at < ? AND ${available}
            ${operation_id ? "AND operation_id = ?" : ""}
          ORDER BY updated_at ASC LIMIT ?`,
        [...startable, stale_before, now, ...(operation_id ? [operation_id] : []), limit]);
        return {
          matchedOperationIds: rows.map(row => row.operation_id),
          ...recovery_ids(dry_run ? [] : rows, row => this.recover_unleased(row, now)), matchedOperationCount: rows.length,
          dryRun: dry_run, staleBefore: stale_before,
        };
      };
      return dry_run ? recover() : this.transaction(recover);
    }

    create_prompt_submission(row: Payload): boolean {
      return this.run(`
        INSERT OR IGNORE INTO codex_prompt_submissions(
          prompt_submission_id, project_id, project_path_key, operation_type,
          prompt_hash, prompt_normalized, prompt_preview, operation_id,
          chat_id, thread_id, turn_id, workflow_id, status,
          duplicate_of_submission_id, similarity, created_at, updated_at
        ) VALUES(
          :prompt_submission_id, :project_id, :project_path_key, :operation_type,
          :prompt_hash, :prompt_normalized, :prompt_preview, :operation_id,
          :chat_id, :thread_id, :turn_id, :workflow_id, :status,
          :duplicate_of_submission_id, :similarity, :created_at, :updated_at
        )`, row).changes > 0;
    }

    update_prompt_submission(prompt_submission_id: string, fields: Payload): void {
      this.update("codex_prompt_submissions", "prompt_submission_id", prompt_submission_id, fields,
        [...promptLinks, "project_id", "operation_type", "operation_id", "duplicate_of_submission_id", "similarity"]);
    }

    update_prompt_submission_by_operation(operation_id: string, fields: Payload): void {
      this.update("codex_prompt_submissions", "operation_id", operation_id, fields, promptLinks);
    }

    get_prompt_submission(prompt_submission_id: string): Payload | null {
      return this.get("SELECT * FROM codex_prompt_submissions WHERE prompt_submission_id = ?", [prompt_submission_id]);
    }

    get_prompt_submission_by_operation(operation_id: string): Payload | null {
      return this.get("SELECT * FROM codex_prompt_submissions WHERE operation_id = ? ORDER BY created_at DESC LIMIT 1", [operation_id]);
    }

    find_prompt_submissions_by_hash(project_path_key: string, prompt_hash: string, { limit = 50 }: Limit = {}): Payload[] {
      return this.all(`
        SELECT * FROM codex_prompt_submissions WHERE project_path_key = ? AND prompt_hash = ?
        ORDER BY updated_at DESC LIMIT ?`, [project_path_key, prompt_hash, limit]);
    }

    list_prompt_submissions_for_project(project_path_key: string, { limit = 200 }: Limit = {}): Payload[] {
      return this.all("SELECT * FROM codex_prompt_submissions WHERE project_path_key = ? ORDER BY updated_at DESC LIMIT ?",
        [project_path_key, limit]);
    }

    list_prompt_submissions({ operation_id, workflow_id, thread_id, turn_id, limit = 50 }: PromptFilter = {}): Payload[] {
      const filters = Object.entries({ operation_id, workflow_id, thread_id, turn_id }).filter(([, value]) => value);
      const where = filters.map(([key]) => key + " = ?").join(" AND ");
      return this.all(`
        SELECT prompt_submission_id, project_id, project_path_key, operation_type,
            prompt_hash, prompt_preview, operation_id, chat_id, thread_id, turn_id,
            workflow_id, status, duplicate_of_submission_id, similarity, created_at, updated_at
        FROM codex_prompt_submissions ${where ? "WHERE " + where : ""}
        ORDER BY updated_at DESC LIMIT ?`, [...filters.map(([, value]) => value!), limit]);
    }

    cleanup_prompt_submissions({ older_than, dry_run }: { older_than: string; dry_run: boolean }): Payload {
      const where = `WHERE updated_at < ? AND status IN (${placeholders(terminal)})`;
      const params = [older_than, ...terminal];
      const matched = dry_run
        ? Number(this.get(`SELECT COUNT(*) AS n FROM codex_prompt_submissions ${where}`, params)?.n)
        : Number(this.run(`DELETE FROM codex_prompt_submissions ${where}`, params).changes);
      return {
        matchedPromptSubmissions: matched, deletedPromptSubmissions: dry_run ? 0 : matched,
        olderThan: older_than, terminalStatuses: [...terminal],
      };
    }
  };
}
