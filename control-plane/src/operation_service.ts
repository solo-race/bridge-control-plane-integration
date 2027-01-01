import { future_iso, now_iso, optional_string, type Payload } from "./common.js";
import { redact_text } from "./diagnostics.js";
import { CodexMcpError, invalid_argument } from "./errors.js";
import { execution_json, type ExecutionEvent } from "./execution_observation.js";
import { get_logger, worker_event } from "./logging_utils.js";
import { operation_request_from_row, operation_review_start_attempted, operation_tool_args, pre_turn_rejection } from "./operation_payloads.js";
import { OperationPrompts } from "./operation_service_prompts.js";
import { OperationStatus } from "./operation_service_status.js";
import { submit_task, type SchedulingOptions } from "./operation_service_submission.js";
import { OperationTargets } from "./operation_service_targets.js";
import { OperationWrites } from "./operation_service_writes.js";
import { PiTransportError } from "./pi_rpc.js";
import { session_result } from "./session_result.js";
import { OPERATION_STARTABLE_STATUSES, OPERATION_TERMINAL_STATUSES } from "./statuses.js";
import { is_sqlite_busy } from "./storage_database.js";
import { has_turn_receipt, steer_delivery_uncertain, UNKNOWN_STEER } from "./storage_operations.js";
import {
  DEFAULT_TOOL_START_TIMEOUT_SECONDS, OPERATION_HEARTBEAT_SECONDS, OPERATION_LEASE_TTL_SECONDS,
  RESOURCE_LOCK_TTL_SECONDS, stored_final_report_json,
} from "./tool_inputs.js";

const log = get_logger("operations");
const retainLocks = new Set(["running", "first_message_received", "waiting_for_approval", "waiting_for_user_input"]);

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class OperationService extends OperationStatus {
  readonly targets = new OperationTargets(this.ctx);
  readonly prompts = new OperationPrompts(this.ctx);
  readonly writes = new OperationWrites(this.ctx);
  private readonly pending_pi_outcomes = new Map<string, () => void>();

  codex_submit_task(args: Payload): Payload { return submit_task(this.ctx, args); }

  ensure_operation_scheduling(operation: Payload, {
    agent_id = null, priority = "normal", estimated_cost_class = "normal", resource_keys = [], queued_reason = null,
  }: SchedulingOptions = {}): void {
    const { storage } = this.ctx;
    const operation_id = optional_string(operation.operation_id);
    if (!operation_id || storage.get_operation_scheduling(operation_id)) return;
    const now = now_iso();
    storage.upsert_operation_scheduling({
      operation_id, agent_id, priority, estimated_cost_class, resource_keys, queued_reason, queue_status: "queued",
      created_at: now, updated_at: now,
    });
  }

  schedule_operation_if_needed(operation: Payload): void {
    const { operation_tasks, pi_runner } = this.ctx;
    const id = optional_string(operation.operation_id);
    if (!id || !this.ctx.can_execute_operations() || operation_tasks.has(id)) return;
    if (!pi_runner && operation_request_from_row(operation).runner === "pi_rpc") return;
    if (!OPERATION_STARTABLE_STATUSES.has(operation.status) || this.operation_config_mismatch(operation)) return;
    if (operation.attempt_count >= (operation.max_attempts ?? 3)) {
      this.fail_if_exhausted(id);
      return;
    }
    void this.run_operation(id).catch(error => worker_event("dispatch_failed", { operation_id: id }, error));
  }

  run_operation(id: string): Promise<void> {
    const { operation_tasks } = this.ctx;
    // A lease can be renewed by the same worker. Coalesce local requests for
    // that lease too, so a workflow refresh racing dispatch cannot start two
    // turns. Publish the shared cancellation token before the first await.
    const existing = operation_tasks.get(id);
    if (existing) return existing.promise;
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => this.execute_operation(id, controller.signal))
      .finally(() => operation_tasks.delete(id));
    operation_tasks.set(id, { controller, promise });
    return promise;
  }

  schedule_recoverable_operations({ limit = 20 } = {}): void {
    if (!this.ctx.can_execute_operations()) return;
    const { storage, pi_runner, config_fingerprint, allow_cross_config_recovery } = this.ctx;
    const now = now_iso();
    if (pi_runner) this.recover_pi_operations(now);
    for (const row of storage.list_startable_operations({
      now, limit, worker_config_fingerprint: config_fingerprint, allow_cross_config_recovery, pi_enabled: !!pi_runner,
    })) this.schedule_operation_if_needed(row);
  }

  recover_pi_operations(now: string): void {
    this.flush_pi_outcomes();
    this.ctx.storage.recover_expired_pi_operations({ now });
  }

  restore_pi_outcomes(): void {
    const { storage } = this.ctx;
    for (const { operation_id, payload_json } of storage.all(`
      SELECT op.operation_id, s.payload_json FROM codex_status_snapshots s
      JOIN codex_operations op ON op.operation_id = s.payload_json ->> 'operation_id'
      WHERE s.snapshot_type = 'pi_receipt' AND op.phase = 'receipt_pending'`)) {
      const { thread_id, attempt_count, status, fields } = JSON.parse(payload_json);
      this.pending_pi_outcomes.set(operation_id, () => storage.transaction(() => {
        const row = storage.get_operation(operation_id);
        if (row?.phase === "receipt_pending" && !row.lease_owner && row.thread_id === thread_id
          && row.attempt_count === attempt_count) this.publish_pi_outcome(row, status, fields);
      }));
    }
  }

  private publish_pi_outcome(row: Payload, status: string, fields: Payload): void {
    const { storage } = this.ctx;
    if (!this.transition(row.operation_id, status, fields, row.lease_owner)) return;
    storage.release_terminal_claim(row.operation_id, status, fields.completed_at);
    if (row.phase === "receipt_pending") {
      storage.run("DELETE FROM codex_status_snapshots WHERE snapshot_key = ?", ["pi_receipt:" + row.operation_id]);
    }
  }

  flush_pi_outcomes(operation_id?: string): void {
    for (const id of operation_id ? [operation_id] : this.pending_pi_outcomes.keys()) {
      const save = this.pending_pi_outcomes.get(id);
      if (!save) continue;
      try {
        save();
        this.pending_pi_outcomes.delete(id);
      } catch (error) {
        // A rejected row must not block recovery of unrelated attempts.
        if (is_sqlite_busy(error)) throw error;
        worker_event("pi_receipt_failed", { operation_id: id }, error);
      }
    }
  }

  private fail_if_exhausted(operation_id: string): void {
    const { storage, config_fingerprint, allow_cross_config_recovery } = this.ctx;
    storage.mark_operation_failed_if_attempts_exhausted(operation_id, {
      updated_at: now_iso(), message: "Operation exhausted max attempts before acquiring a worker lease.",
      worker_config_fingerprint: config_fingerprint, allow_cross_config_recovery,
    });
  }

  private transition(operation_id: string, status: string, fields: Payload = {}, owner: string | null = this.ctx.worker_owner): boolean {
    const { storage } = this.ctx;
    const updated_at = now_iso();
    return storage.transaction(() => {
      const current = storage.get_operation(operation_id);
      if (!current || current.lease_owner !== owner || OPERATION_TERMINAL_STATUSES.has(current.status)) return false;
      storage.update_operation(operation_id, { status, phase: status, updated_at, ...fields });
      storage.update_prompt_submission_by_operation(operation_id, { status, updated_at, ...fields });
      return true;
    });
  }

  private async execute_operation(operation_id: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !this.ctx.can_execute_operations()) return;
    const { storage, worker_owner: lease_owner, config_fingerprint, allow_cross_config_recovery } = this.ctx;
    const lease = () => ({ lease_owner, now: now_iso(), lease_expires_at: future_iso(OPERATION_LEASE_TTL_SECONDS) });
    const operation = storage.acquire_operation_lease(operation_id, {
      ...lease(), worker_config_fingerprint: config_fingerprint, allow_cross_config_recovery,
    });
    if (!operation) {
      this.fail_if_exhausted(operation_id);
      return;
    }
    const payload = operation_request_from_row(operation);
    const is_pi = payload.runner === "pi_rpc";
    let pi_attempt = false;
    const heartbeat = setInterval(() => {
      try {
        if (!storage.heartbeat_operation_lease(operation_id, lease())) clearInterval(heartbeat);
      } catch (error) {
        log.warning("lease heartbeat failed operation_id=%s error=%s", operation_id, message(error));
      }
    }, OPERATION_HEARTBEAT_SECONDS * 1000);
    try {
      if (!is_pi && has_turn_receipt(operation)) {
        this.transition(operation_id, "running", { next_attempt_at: null });
        return;
      }
      if (operation.operation_type === "review_start" && operation_review_start_attempted(operation)) {
        // Legacy attempts could be startable after losing a review receipt.
        storage.transaction(() => {
          const row = storage.get_operation(operation_id);
          if (row?.lease_owner === lease_owner && OPERATION_STARTABLE_STATUSES.has(row.status)) {
            storage.hold_uncertain_operation(row, now_iso(), "review_receipt_missing",
              "No confirmed review/start response; review not retried.");
          }
        });
        return;
      }
      if (steer_delivery_uncertain(operation)) {
        this.transition(operation_id, "unknown_after_app_server_exit", {
          last_error: UNKNOWN_STEER, completed_at: now_iso(), next_attempt_at: null,
        });
        return;
      }
      if (!storage.increment_operation_attempt(operation_id, {
        lease_owner, now: now_iso(), attempt_count: operation.attempt_count,
      })) return;
      if (is_pi) {
        // Pi settles its lease, locks and outcome in one transaction.
        pi_attempt = true;
        await this.run_pi_operation(operation, payload, signal);
        return;
      }
      if (this.ctx.config.bound_projects !== null) {
        try {
          this.targets.check_bound_dispatch(operation, payload);
        } catch (error) {
          if (!(error instanceof CodexMcpError)) throw error;
          this.transition(operation_id, "failed", { last_error: error.message, completed_at: now_iso(), next_attempt_at: null });
          return;
        }
      }
      payload._operation_id = operation_id;
      try {
        await this.run_codex_operation(operation, payload, signal);
      } catch (error) {
        const record = () => this.handle_codex_error(storage.get_operation(operation_id)!, error, signal.aborted);
        if (error instanceof CodexMcpError && (error.details.rpcRejected || error.code === "CODEX_PERMISSION_DENIED")) {
          await storage.persist_receipt(record);
        } else storage.transaction(record);
      }
    } finally {
      clearInterval(heartbeat);
      if (!pi_attempt) {
        try {
          storage.transaction(() => this.finish_scheduling(operation_id));
        } finally {
          storage.release_operation_lease(operation_id, { lease_owner, updated_at: now_iso() });
        }
      }
    }
  }

  private finish_scheduling(operation_id: string): void {
    const { storage, worker_owner: worker_id } = this.ctx;
    const latest = storage.get_operation(operation_id);
    if (!latest || latest.lease_owner !== worker_id) return;
    const { status } = latest;
    if (OPERATION_TERMINAL_STATUSES.has(status)) {
      storage.release_terminal_claim(operation_id, status, now_iso(), worker_id);
      return;
    }
    if (!retainLocks.has(status)) storage.release_resource_locks_for_operation(operation_id);
    let queue_status = "running", queued_reason = null;
    if (OPERATION_STARTABLE_STATUSES.has(status)) {
      queue_status = "queued";
      queued_reason = latest.last_error ? "retry_after_worker_error" : "waiting_for_worker";
    }
    storage.update_operation_scheduling(operation_id, { queue_status, queued_reason, updated_at: now_iso(), worker_id });
  }

  private async run_codex_operation(operation: Payload, payload: Payload, signal: AbortSignal): Promise<void> {
    const { operation_id, thread_id, cwd } = operation;
    let kind = operation.operation_type;
    // If the thread was recorded before a restart, resume it. Do not start
    // a second thread or repeat a fork whose outcome is unknown.
    if (thread_id && (kind === "start_chat" || kind === "fork_thread")) {
      payload.chat_id = payload._resolved_thread_id = thread_id;
      if (cwd) payload._resolved_project_path = cwd;
      if (kind === "start_chat") kind = "send_message";
      else {
        if (cwd) payload.cwd = cwd;
        if (!optional_string(payload.message)) {
          const forkState = {
            accepted: true, sourceThreadId: payload.source_thread_id, forkedThreadId: thread_id,
            hasInitialMessage: false, cwd: cwd || payload.cwd, model: payload.model ?? null, ephemeral: !!payload.ephemeral,
            turnId: null,
          };
          this.transition(operation_id, "completed", {
            result_json: JSON.stringify({ ok: true, operationType: "fork_thread", forkState }),
            last_error: null, completed_at: now_iso(), next_attempt_at: null,
          });
          return;
        }
      }
    }
    if (kind === "fork_thread" && payload._fork_start_attempted && !thread_id) {
      this.writes.mark_fork_start_unknown_after_attempt(operation, payload,
        "MCP server restarted after thread/fork attempt before forked thread id was persisted.");
      return;
    }
    signal.throwIfAborted();
    if (!this.transition(operation_id, "starting_app_server")) return;
    await this.ctx.app();
    signal.throwIfAborted();
    const args = operation_tool_args(payload);
    let result: Payload;
    if (kind === "steer_turn") {
      if (!this.transition(operation_id, "starting_turn")) return;
      worker_event("steer_send", { operation_id });
      result = await this.writes.steer_turn_resolved(args);
      worker_event("steer_receipt", { operation_id });
    } else if (kind === "fork_thread") {
      await this.writes.fork_thread_resolved(args);
      return;
    } else if (kind === "review_start") {
      await this.ctx.reviews.review_start_resolved({ args });
      return;
    } else {
      if (!this.transition(operation_id, "starting_thread")) return;
      if (kind === "start_chat") result = await this.writes.codex_start_chat(args);
      else if (kind === "send_message") result = await this.writes.codex_send_message(args);
      else if (kind === "execute_plan") result = await this.writes.codex_execute_plan(args);
      else throw invalid_argument("Unsupported operation_type", { operation_type: kind });
    }
    await this.ctx.storage.persist_receipt(() => this.record_accepted(operation, kind, payload, result));
  }

  private record_accepted(operation: Payload, kind: string, payload: Payload, result: Payload): void {
    const { storage } = this.ctx;
    const { operation_id } = operation;
    const thread_id = optional_string(result.threadId) || optional_string(result.thread_id);
    const turn_id = optional_string(result.turnId) || optional_string(result.turn_id);
    const workflow_id = optional_string(result.workflowId) || optional_string(result.workflow_id)
      || optional_string(result.workflow?.workflowId) || optional_string(operation.workflow_id);
    const generation = result.appServerGeneration || result.processGeneration || null;
    // A concurrent reader may have settled an immediate completion between
    // receipt registration and this continuation. Keep the dispatch metadata
    // but never move the operation or its prompt back to running.
    const saved = storage.run(`UPDATE codex_operations SET result_json = ?, workflow_id = ?
      WHERE operation_id = ? AND lease_owner = ? AND thread_id = ? AND turn_id = ?`,
    [JSON.stringify(result), workflow_id, operation_id, this.ctx.worker_owner, thread_id, turn_id]);
    if (!saved.changes) return;
    if (!workflow_id || !turn_id) return;
    const workflow = storage.get_workflow(workflow_id);
    if (!workflow) return;
    const fields = { last_error: null, updated_at: now_iso(), app_server_generation: generation };
    if (kind === "start_chat" && thread_id) {
      storage.update_workflow(workflow_id, {
        ...fields, thread_id, plan_turn_id: turn_id, plan_operation_id: workflow.plan_operation_id || operation_id,
        current_operation_id: workflow.current_operation_id || operation_id, phase: "planning", status: "planning",
      });
    } else if (kind === "execute_plan" || (payload.original_operation_type === "execute_plan" && !workflow.execution_turn_id)) {
      storage.update_workflow(workflow_id, {
        ...fields, execution_turn_id: turn_id, execution_operation_id: workflow.execution_operation_id || operation_id,
        current_operation_id: operation_id, phase: "executing", status: "executing",
      });
    }
  }

  private handle_codex_error(current: Payload, error: unknown, cancelled: boolean): void {
    const { operation_id, operation_type } = current;
    const detail = message(error);
    const safe = redact_text(detail, { max_chars: 500 });
    worker_event("operation_error", { operation_id, operation_type }, error);
    if (current.lease_owner !== this.ctx.worker_owner || OPERATION_TERMINAL_STATUSES.has(current.status)) return;
    if (!current.turn_id && current.phase === "recovery_pending") {
      if (error instanceof CodexMcpError && error.details.rpcRejected) {
        this.transition(operation_id, "failed", { last_error: safe, completed_at: now_iso(), execution_json: null });
      } else if (operation_type === "review_start") {
        this.ctx.storage.hold_uncertain_operation(current, now_iso(),
          "review_receipt_missing", "No confirmed review/start response; review not retried. " + safe);
      } else {
        this.ctx.storage.hold_uncertain_operation(current, now_iso(),
          "turn_receipt_missing", "No confirmed turn/start response; prompt not retried. " + safe);
      }
      return;
    }
    if (has_turn_receipt(current)) {
      this.transition(operation_id, "running", {
        last_error: cancelled ? "MCP server shut down after turn/start; poll tracked turn status."
          : "Worker failed after turn/start; poll tracked turn status: " + detail,
        next_attempt_at: null,
      });
    } else if (steer_delivery_uncertain(current) && !(error instanceof CodexMcpError && error.details.rpcRejected)) {
      this.transition(operation_id, "unknown_after_app_server_exit", {
        last_error: UNKNOWN_STEER, completed_at: now_iso(), next_attempt_at: null,
      });
    } else if (error instanceof CodexMcpError && (error.code === "CODEX_PERMISSION_DENIED" || error.details.rpcRejected || error.details.rpcMalformed
      || (operation_type === "steer_turn" && !error.retryable))) {
      const at = now_iso();
      this.transition(operation_id, "failed", { last_error: safe, completed_at: at, next_attempt_at: null,
        ...(!current.turn_id && pre_turn_rejection(error)),
        ...(operation_type === "steer_turn" && error.details.rpcRejected && steer_delivery_uncertain(current)
          ? { request_json: JSON.stringify({ ...operation_request_from_row(current), _steer_rejected_at: at }) } : {}),
      });
    } else if (operation_type === "fork_thread" && operation_request_from_row(current)._fork_start_attempted && !current.thread_id) {
      this.writes.mark_fork_start_unknown_after_attempt(current, operation_request_from_row(current),
        "Worker lost certainty after thread/fork attempt: " + safe);
    } else if (current.attempt_count >= (current.max_attempts ?? 3)) {
      this.transition(operation_id, "failed", {
        last_error: cancelled ? "MCP server shut down before turn/start on the final attempt." : detail,
        completed_at: now_iso(), next_attempt_at: null,
      });
    } else if (cancelled) {
      this.transition(operation_id, "queued", { last_error: "MCP server shut down before turn/start; operation will be retried." });
    } else {
      const delay = Math.min(60, Math.max(5, current.attempt_count * 5));
      this.transition(operation_id, "queued", { last_error: detail, next_attempt_at: future_iso(delay) });
    }
  }

  private async run_pi_operation(operation: Payload, payload: Payload, signal: AbortSignal): Promise<void> {
    const { storage, config, catalog, pi_runner } = this.ctx;
    const { operation_id, thread_id, project_id } = operation;
    const turn_id = "pi:" + operation_id;
    const state: Payload = {};
    let dispatched = false;
    let exit: Extract<ExecutionEvent, { kind: "exit" }> | undefined;
    // A paused worker can return after a lease sweep. Only the original
    // attempt may settle the hold, and nothing can reopen a terminal row.
    const update = (change: (row: Payload) => void) => storage.transaction(() => {
      const row = storage.get_operation(operation_id);
      if (row && row.attempt_count === operation.attempt_count + 1 && row.thread_id === thread_id
        && (!row.lease_owner || row.lease_owner === this.ctx.worker_owner) && !OPERATION_TERMINAL_STATUSES.has(row.status)) {
        change(row);
        return true;
      }
      return false;
    });
    // Keep consuming the original stream even if a prompt/abort receipt
    // cannot be stored immediately. Only these one-shot events and the
    // actual outcome belong in the ordered queue, not streaming deltas.
    const receipts: Promise<void>[] = [];
    let writeError: unknown;
    const receipt = (change: (row: Payload) => void, recover?: () => void) => {
      receipts.push(storage.persist_receipt(() => { update(change); }).catch(error => {
        if (recover) this.pending_pi_outcomes.set(operation_id, recover);
        if (!is_sqlite_busy(error)) writeError ??= error;
      }));
    };
    let nextObservation = 0;
    const observe = (change: (row: Payload) => void) => {
      if (performance.now() < nextObservation) return;
      try {
        update(row => {
          if (!state.promptAcceptedAt || row.turn_id) change(row);
        });
      } catch (error) {
        // A failed observation isn't an RPC failure. Keep reading through
        // settlement and report storage errors after settling the claim.
        if (!is_sqlite_busy(error)) writeError ??= error;
        // Don't consume a full synchronous lock budget per progress frame.
        nextObservation = performance.now() + 1000;
      }
    };
    const finish = (status: string, error: string | null, text = "") => {
      const observedExit = exit;
      const report: Payload = {};
      if (status === "completed" && text) {
        [report.latest_report_hash, report.final_report_json] = stored_final_report_json({
          final_text: text, thread_id, turn_id, source: "pi_rpc", schema_hash: null, read_full_via: "codex_get_operation_status",
        });
      }
      const completed_at = now_iso();
      const result_json = JSON.stringify(status === "interrupted" && state.interrupt
        ? { ...state, interrupt: { ...state.interrupt, confirmedAt: completed_at } } : state);
      const release = { lease_owner: null, lease_expires_at: null, last_heartbeat_at: null };
      const fields = (row: Payload) => ({
        ...release, turn_id: state.promptAcceptedAt ? turn_id : row.turn_id,
        last_error: error ? redact_text(error, { max_chars: 500 }) : null, result_json,
        execution_json: observedExit ? execution_json(row, observedExit, completed_at) : state.settledAt
          ? execution_json(row, { kind: "progress", method: "agent_settled" }, state.settledAt) : row.execution_json,
        completed_at, ...report,
      });
      const settle = (row: Payload) => this.publish_pi_outcome(row, status, fields(row));
      receipt(settle, () => {
        // A receipt constraint may roll back the entire transaction. Free
        // the stopped executor, but keep consumers polling until status and
        // the matching evidence can commit together.
        update(row => {
          if (row.phase === "receipt_pending") return;
          storage.upsert_status_snapshot({
            snapshot_key: "pi_receipt:" + operation_id, snapshot_type: "pi_receipt", created_at: completed_at,
            payload: { operation_id, thread_id, attempt_count: row.attempt_count, status, fields: fields(row) },
          });
          this.transition(operation_id, "running", { ...release, phase: "receipt_pending" }, row.lease_owner);
          storage.release_terminal_claim(operation_id, "running", completed_at);
        });
        update(settle);
      });
    };
    try {
      if (config.bound_projects !== null) this.targets.check_bound_dispatch(operation, payload);
      // Foreground and inline execution skip the central scheduler. Own
      // the session before sending, not on the first successful status poll.
      storage.transaction(() => {
        if (!this.transition(operation_id, "starting_turn")) throw new Error("Pi lease lost before setup.");
        if (!storage.ensure_thread_active_lock_for_operation(operation_id, {
          thread_id, project_id, worker_id: this.ctx.worker_owner, created_at: now_iso(), expires_at: future_iso(RESOURCE_LOCK_TTL_SECONDS),
        })) throw new Error("Pi session is locked by another operation.");
      });
      const cwd = this.targets.registered_pi_project_path(project_id, operation.cwd);
      const result = await pi_runner!.run({
        session_id: thread_id.replace(/^pi:/, ""), operation_id, cwd, resume: operation.operation_type === "send_message",
        message: payload.message, timeout: payload.timeout_seconds ?? DEFAULT_TOOL_START_TIMEOUT_SECONDS,
        provider: payload.provider, model_id: payload.model_id, thinking_level: payload.thinking_level, signal,
        before_prompt: () => {
          if (config.bound_projects !== null) catalog.require_recorded_project(project_id, operation.cwd);
          if (storage.get_operation(operation_id)?.lease_owner !== this.ctx.worker_owner) throw new Error("Pi lease lost before prompt.");
          dispatched = true;
        },
        on_selection: selection => { state.prePromptSelection = selection; },
        on_interrupt: stage => {
          const updated_at = now_iso();
          const interrupt = { ...state.interrupt, [stage + "At"]: updated_at };
          const result_json = JSON.stringify({ ...state, interrupt });
          // Don't act on an obsolete in-memory session if its attempt or
          // lease was replaced while we were waiting for a prompt receipt.
          const save = () => storage.update_operation(operation_id, { result_json, updated_at });
          if (stage === "requested") {
            if (!update(save)) throw new Error("Pi attempt changed before interrupt.");
          } else receipt(save);
          state.interrupt = interrupt;
        },
        on_settled: settled => {
          state.settledAt = now_iso();
          state.sessionResult = session_result(settled.result_source);
          finish(settled.status, settled.error, settled.text);
        },
        on_accepted: disposition => {
          state.promptAcceptedAt = now_iso();
          state.promptDisposition = disposition;
          const accepted = { ...state };
          receipt(row => {
            // A synchronous abort intent may already have arrived since the
            // acknowledgement. Never expose a queued settlement as running.
            const result_json = JSON.stringify({ ...accepted, interrupt: state.interrupt });
            this.transition(operation_id, "running", {
              turn_id, result_json, last_error: null, phase: row.lease_owner ? "running" : "recovery_pending",
              execution_json: execution_json(row, { kind: "progress", method: "prompt" }, state.promptAcceptedAt),
            }, row.lease_owner);
            storage.update_operation_scheduling(operation_id, {
              queue_status: "running", queued_reason: null, updated_at: state.promptAcceptedAt,
            });
          });
        },
        on_progress: text => {
          state.progress = { kind: "assistant_text", text, observedAt: now_iso() };
          observe(row => storage.update_operation(operation_id, {
            result_json: JSON.stringify(state), updated_at: state.progress.observedAt,
            phase: row.lease_owner ? row.status : "recovery_pending",
            execution_json: execution_json(row, { kind: "progress", method: "text_delta", stage: "waiting_for_model" }, state.progress.observedAt),
          }));
        },
        on_observation: event => {
          if (event.kind === "exit") {
            // Publish the exit and release its slot in the same transaction.
            exit = event;
            return;
          }
          observe(row => {
            const updated_at = now_iso();
            storage.update_operation(operation_id, {
              updated_at, execution_json: execution_json(row, event, updated_at),
              phase: event.kind === "unknown" || !row.lease_owner ? "recovery_pending" : row.status,
            });
          });
        },
      });
      // Native handled commands and pre-dispatch cancellation have no agent.
      if (!result.settled) finish(result.status, result.error, result.text);
    } catch (error) {
      // Never recast a storage/cleanup error as a second business outcome.
      if (state.settledAt) throw error;
      const stopped = signal.aborted || (error instanceof Error && error.name === "AbortError");
      const timeout = error instanceof Error && error.name === "TimeoutError";
      const detail = stopped ? "Worker stopped during the Pi turn; it was not retried."
        : timeout ? "Pi RPC timed out; the prompt was not retried." : message(error);
      const uncertain = dispatched && (stopped || timeout || error instanceof PiTransportError);
      // A protocol error is not proof of process exit either. A failed
      // Windows tree kill can leave the executor running behind its launcher.
      if (dispatched && !exit) {
        const hold = (row: Payload) => storage.hold_uncertain_operation(row, now_iso(), "pi_exit_unconfirmed", detail);
        receipt(hold, () => update(hold));
      } else finish(uncertain ? "unknown_after_app_server_exit" : "failed", detail);
    } finally {
      await Promise.all(receipts);
      // On a storage error try the guarded outcome directly once; if
      // blocked it stays pending. Busy receipts already had a lock budget.
      if (writeError) this.flush_pi_outcomes(operation_id);
    }
    if (writeError) throw writeError;
  }
}
