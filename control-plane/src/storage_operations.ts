import { json_loads_dict, type Payload } from "./common.js";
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
const canStart = `status IN (${placeholders(startable)})
  AND COALESCE(attempt_count, 0) < COALESCE(max_attempts, 3)
  AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`;
const promptLinks = ["chat_id", "thread_id", "turn_id", "workflow_id", "status", "updated_at"];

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
        "worker_config_fingerprint", "worker_config_summary_json",
      ]);
    }

    increment_operation_attempt(operation_id: string, { started_at, updated_at }: { started_at: string; updated_at: string }): void {
      this.run(`
        UPDATE codex_operations SET attempt_count = attempt_count + 1,
          started_at = COALESCE(started_at, ?), next_attempt_at = NULL, updated_at = ?
        WHERE operation_id = ?`, [started_at, updated_at, operation_id]);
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
      return this.all(`
        SELECT * FROM codex_operations
        WHERE ${canStart} AND ${available}
          ${check ? "AND (submitter_config_fingerprint IS NULL OR submitter_config_fingerprint = ?)" : ""}
          ${pi_enabled ? "" : "AND (request_json ->> 'runner') IS NOT 'pi_rpc'"}
        ORDER BY updated_at ASC LIMIT ?`, [...startable, now, now, ...(check ? [worker_config_fingerprint] : []), limit]);
    }

    fail_expired_pi_operations({ now }: { now: string }): void {
      // Do not replay attempted Pi prompts, even if the receipt was never persisted.
      const eligible = `status IN ('queued', 'starting_turn', 'running')
        AND attempt_count > 0 AND ${available} AND request_json ->> 'runner' = 'pi_rpc'`;
      if (!this.get(`SELECT 1 FROM codex_operations WHERE ${eligible} LIMIT 1`, [now])) return;
      this.transaction(() => {
        const failed = this.all(`
          UPDATE codex_operations SET status = 'failed', phase = 'failed',
            last_error = 'Worker lease expired during Pi execution; the prompt was not retried.',
            completed_at = ?, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL
          WHERE ${eligible} RETURNING operation_id`, [now, now, now]);
        for (const { operation_id } of failed) {
          this.update_prompt_submission_by_operation(operation_id, { status: "failed", updated_at: now });
        }
      });
    }

    cancel_queued_operation(operation_id: string, { now }: { now: string }): boolean {
      return this.transaction(() => {
        const { changes } = this.run(`
          UPDATE codex_operations SET status = 'interrupted', phase = 'interrupted', updated_at = ?, completed_at = ?
          WHERE operation_id = ? AND status = 'queued' AND lease_owner IS NULL`, [now, now, operation_id]);
        if (changes) this.update_prompt_submission_by_operation(operation_id, { status: "interrupted", updated_at: now });
        return changes > 0;
      });
    }

    mark_operation_failed_if_attempts_exhausted(operation_id: string, { updated_at, message }: {
      updated_at: string; message: string;
    }): boolean {
      return this.transaction(() => {
        const { changes } = this.run(`
          UPDATE codex_operations SET status = 'failed', phase = 'failed', last_error = ?, completed_at = ?,
            lease_owner = NULL, lease_expires_at = NULL, last_heartbeat_at = NULL, updated_at = ?
          WHERE operation_id = ? AND status IN (${placeholders(startable)}) AND turn_id IS NULL
            AND COALESCE(attempt_count, 0) >= COALESCE(max_attempts, 3)`,
        [message, updated_at, updated_at, operation_id, ...startable]);
        if (changes) this.update_prompt_submission_by_operation(operation_id, { status: "failed", updated_at });
        return changes > 0;
      });
    }

    recover_startup_operations({ now }: { now: string }): Payload {
      return this.transaction(() => {
        this.fail_expired_pi_operations({ now });
        const rows = this.all(`
          SELECT operation_id, operation_type, thread_id, turn_id, request_json, last_error FROM codex_operations
          WHERE status IN (${placeholders(startable)}) AND ${available}`, [...startable, now]);
        const resetOperationIds: string[] = [], runningOperationIds: string[] = [];
        const completedOperationIds: string[] = [], unknownOperationIds: string[] = [];
        for (const row of rows) {
          const { operation_id, operation_type, thread_id, turn_id } = row;
          const request = json_loads_dict(row.request_json);
          const fork = operation_type === "fork_thread";
          let status: string;
          const fields: Payload = {
            lease_owner: null, lease_expires_at: null, last_heartbeat_at: null, next_attempt_at: null, updated_at: now,
          };
          if (turn_id) {
            status = "running";
            runningOperationIds.push(operation_id);
          } else if (fork && thread_id && !String(request.message || "").trim()) {
            status = "completed";
            fields.completed_at = now;
            fields.last_error = null;
            completedOperationIds.push(operation_id);
          } else if ((fork && request._fork_start_attempted && !thread_id)
            || (operation_type === "review_start" && request._review_start_attempted)) {
            // The remote action may have succeeded. Never retry an uncertain fork/review.
            status = "unknown_after_app_server_exit";
            fields.completed_at = now;
            fields.last_error = row.last_error ?? (fork
              ? "MCP server restarted after thread/fork attempt before forked thread id was persisted."
              : "MCP server restarted after review/start attempt before review turn id was persisted.");
            unknownOperationIds.push(operation_id);
          } else {
            status = "queued";
            delete fields.next_attempt_at; // Retain a scheduled retry delay after a restart.
            resetOperationIds.push(operation_id);
          }
          this.update_operation(operation_id, { ...fields, status, phase: status });
          if (status !== "unknown_after_app_server_exit") {
            this.update_prompt_submission_by_operation(operation_id, { status, updated_at: now });
          }
        }
        return { resetOperationIds, runningOperationIds, completedOperationIds, unknownOperationIds };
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
          SELECT operation_id, turn_id FROM codex_operations
          WHERE status IN (${placeholders(startable)}) AND updated_at < ? AND ${available}
            ${operation_id ? "AND operation_id = ?" : ""}
          ORDER BY updated_at ASC LIMIT ?`,
        [...startable, stale_before, now, ...(operation_id ? [operation_id] : []), limit]);
        const resetOperationIds: string[] = [], runningOperationIds: string[] = [];
        if (!dry_run) {
          for (const row of rows) {
            const status = row.turn_id ? "running" : "queued";
            (row.turn_id ? runningOperationIds : resetOperationIds).push(row.operation_id);
            this.update_operation(row.operation_id, {
              status, phase: status, lease_owner: null, lease_expires_at: null,
              last_heartbeat_at: null, next_attempt_at: null, updated_at: now,
            });
            this.update_prompt_submission_by_operation(row.operation_id, { status, updated_at: now });
          }
        }
        return {
          matchedOperationIds: rows.map(row => row.operation_id),
          resetOperationIds, runningOperationIds, matchedOperationCount: rows.length,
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
