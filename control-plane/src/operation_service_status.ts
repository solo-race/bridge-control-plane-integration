import {
  future_iso, isObject, json_loads_dict, now_iso, optional_string, parse_iso, required_string, sha256,
  staleness_seconds, type Payload,
} from "./common.js";
import { path_key } from "./config.js";
import { DiagnosticScope } from "./diagnostic_scope.js";
import { event_to_tool } from "./diagnostics.js";
import { CodexMcpError, invalid_argument } from "./errors.js";
import { execution_observation } from "./execution_observation.js";
import { operation_consumes_turn_slot } from "./lock_planner.js";
import {
  operation_next_action, operation_poll_after, operation_reconciliation_state, operation_request_from_row,
  operation_row_to_tool, turn_status_has_trusted_terminal_evidence,
} from "./operation_payloads.js";
import { safe_json_list } from "./operation_service_prompts.js";
import { turn_options, turn_status_with_history_text, turn_unavailable } from "./operation_service_turns.js";
import { assistant_text, NO_SESSION_RESULT } from "./session_result.js";
import { normalize_public_status_payload } from "./status_assembler.js";
import {
  ACTIVE_QUEUE_STATUSES, OPERATION_STARTABLE_STATUSES, OPERATION_TERMINAL_STATUSES,
  TURN_FAILURE_STATUSES, TURN_TERMINAL_STATUSES,
} from "./statuses.js";
import type { McpStorage } from "./storage.js";
import { is_sqlite_busy } from "./storage_database.js";
import { has_turn_receipt, UNKNOWN_STEER } from "./storage_operations.js";
import { report_for_status, stored_final_report_json } from "./tool_inputs.js";
import type { ToolService } from "./tools.js";
import { annotate_worker_compatibility, live_worker_fingerprints, worker_row_to_tool } from "./worker_service.js";

interface StatusOptions {
  last_messages: number;
  message_max_chars: number;
  progress_events?: number;
  progress_max_chars?: number;
  include_events?: boolean;
}
interface ReportOptions {
  turn_status: Payload | null;
  message_max_chars: number;
  history_text?: string | null;
}
function queue_state(storage: McpStorage, operation: Payload): Payload {
  const { operation_id, status } = operation;
  const thread_id = optional_string(operation.thread_id), project_id = optional_string(operation.project_id);
  if (thread_id) {
    try { storage.backfill_resource_lock_thread(operation_id, { thread_id, project_id }); }
    catch (error) { if (!is_sqlite_busy(error)) throw error; }
  }
  let schedule = storage.get_operation_scheduling(operation_id);
  const terminal = OPERATION_TERMINAL_STATUSES.has(status);
  if (schedule && terminal && schedule.queue_status !== status) {
    storage.transaction(() => {
      if (storage.get_operation(operation_id)?.status !== status) return;
      storage.update_operation_scheduling(operation_id, {
        queue_status: status, queued_reason: null, updated_at: now_iso(), slot_claim: { claimed: false },
      });
      storage.release_resource_locks_for_operation(operation_id);
    });
    schedule = storage.get_operation_scheduling(operation_id);
  }
  if (!schedule) return {
    queueState: {
      queueStatus: "legacy_inline", queuedReason: null, priority: "normal", estimatedCostClass: "normal",
      agentId: null, resourceKeys: [], workerId: null, scheduledAt: null, updatedAt: operation.updated_at,
    },
    slotState: { claimed: false }, workerState: { workerId: null, status: null, role: null }, resourceLockState: { locks: [] },
  };
  const worker_id = optional_string(schedule.worker_id);
  const worker = worker_id ? storage.get_worker(worker_id) : null;
  const consumes = operation_consumes_turn_slot(operation, operation_request_from_row(operation));
  if (thread_id && consumes && !terminal && status !== "queued") {
    try {
      storage.ensure_thread_active_lock_for_operation(operation_id, {
        thread_id, project_id, worker_id, expires_at: future_iso(6 * 60 * 60), created_at: now_iso(),
      });
    } catch (error) { if (!is_sqlite_busy(error)) throw error; }
  }
  let slot = json_loads_dict(schedule.slot_claim_json);
  if (!Object.keys(slot).length && !terminal && consumes && ACTIVE_QUEUE_STATUSES.has(schedule.queue_status)) {
    slot = {
      claimed: true, workerId: worker_id, projectKey: project_id || (operation.cwd ? path_key(operation.cwd) : null),
      threadId: thread_id, turnId: optional_string(operation.turn_id), claimedAt: schedule.scheduled_at,
      source: "derived_from_running_operation",
    };
  }
  const queueState = {
    queueStatus: schedule.queue_status, queuedReason: schedule.queued_reason, priority: schedule.priority,
    estimatedCostClass: schedule.estimated_cost_class, agentId: schedule.agent_id, workerId: worker_id,
    resourceKeys: safe_json_list(schedule.resource_keys_json), scheduledAt: schedule.scheduled_at, updatedAt: schedule.updated_at,
  };
  const compatibility: Payload = { ...queueState, submitterConfigFingerprint: operation.submitter_config_fingerprint };
  annotate_worker_compatibility(compatibility, live_worker_fingerprints(storage.list_workers({ limit: 100 }).map(worker_row_to_tool)));
  return {
    queueState: { ...queueState, queuedReason: compatibility.queuedReason, workerCompatibility: compatibility.workerCompatibility },
    slotState: terminal || !Object.keys(slot).length ? { claimed: false } : slot,
    workerState: {
      workerId: worker_id, status: worker?.status ?? null, role: worker?.role ?? null,
      effectiveStatus: worker ? worker_row_to_tool(worker).effectiveStatus : null,
      lastHeartbeatAt: worker?.last_heartbeat_at ?? null, stalenessSeconds: staleness_seconds(worker?.last_heartbeat_at),
    },
    resourceLockState: {
      locks: terminal ? [] : storage.list_resource_locks({ operation_id, limit: 20 }).map(row => ({
        lockKey: row.lock_key, lockMode: row.lock_mode, threadId: row.thread_id, projectId: row.project_id,
        workerId: row.worker_id, expiresAt: row.expires_at,
      })),
    },
  };
}

function attach_dedup(response: Payload, prompt: Payload | null): void {
  if (!prompt) {
    response.dedupState = { state: "not_recorded", deduplicated: false };
    return;
  }
  const promptSubmissionId = prompt.prompt_submission_id;
  const duplicateOfSubmissionId = prompt.duplicate_of_submission_id;
  const similarity = prompt.similarity == null ? null : Number(Number(prompt.similarity).toFixed(4));
  Object.assign(response, { promptSubmissionId, duplicateOfSubmissionId });
  if (similarity != null) response.similarity = similarity;
  if (duplicateOfSubmissionId) {
    response.deduplicated = true;
    response.dedupAction ??= "continued_existing_chat";
  }
  response.dedupState = {
    state: duplicateOfSubmissionId ? "duplicate_continuation" : "new", promptSubmissionId, status: prompt.status,
    deduplicated: !!duplicateOfSubmissionId, duplicateOfSubmissionId, similarity,
  };
}

function attach_recommendations(response: Payload): void {
  const reason = response.queueState.queuedReason;
  const mismatch = response.configRecoveryState?.state === "mismatch";
  let action = operation_next_action(response);
  if (mismatch || response.phase === "recovery_pending") action = "inspect_diagnostics";
  else if (["resource_lock_conflict", "write_project_slot_limit"].includes(reason)) action = "wait_for_resource_lock";
  else if (["global_slot_limit", "project_slot_limit", "agent_slot_limit", "thread_slot_limit"].includes(reason)) action = "wait_for_worker_slot";
  else if (["worker_health_degraded", "app_server_backpressure", "config_fingerprint_mismatch"].includes(reason)) action = "inspect_worker_health";
  response.nextRecommendedAction = action;
  response.recommendedPollAfterSeconds = mismatch ? 0 : operation_poll_after(response);
  response.pollRecommended = !mismatch && !OPERATION_TERMINAL_STATUSES.has(response.status);
}

/** Assemble a status from durable rows, only settling a turn on trusted terminal evidence. */
export class OperationStatus {
  constructor(readonly ctx: ToolService) {}

  codex_get_turn_status(args: Payload, generation?: number | null): Payload {
    try {
      return turn_status_with_history_text(this.ctx, args, generation)[0];
    } catch (error) {
      // A peer can commit the same history while an interrupt is reading it.
      // Re-read the pinned attempt once, never retry the interrupt itself.
      if (generation == null || !(error instanceof CodexMcpError) || error.code !== "CODEX_STATE_BUSY") throw error;
      return turn_status_with_history_text(this.ctx, args, generation)[0];
    }
  }

  codex_get_operation_status(args: Payload): Payload {
    const operation_id = required_string(args, "operation_id");
    const operation = this.ctx.storage.get_operation(operation_id);
    if (!operation) throw invalid_argument("Codex operation was not found.", { operation_id });
    if (this.ctx.config.bound_projects !== null) {
      this.ctx.catalog.require_recorded_project(operation.project_id, operation.cwd);
    }
    if (this.ctx.can_schedule_inline()) {
      // Validate the durable target before recovering any inline work.
      this.ctx.operations.schedule_recoverable_operations();
      this.ctx.operations.schedule_operation_if_needed(operation);
    }
    return this.operation_status_payload(operation, { ...turn_options(args), include_events: !!args.include_events });
  }

  operation_config_mismatch(operation: Payload): boolean {
    const fingerprint = optional_string(operation.submitter_config_fingerprint);
    return !this.ctx.allow_cross_config_recovery && !!fingerprint && fingerprint !== this.ctx.config_fingerprint;
  }

  operation_status_payload(operation: Payload, {
    last_messages, message_max_chars, progress_events = 10, progress_max_chars = 2000, include_events = false,
  }: StatusOptions): Payload {
    const { storage, config } = this.ctx;
    const operation_id = String(operation.operation_id || "");
    let latest = storage.get_operation(operation_id) ?? operation;
    const turn_id = optional_string(latest.turn_id), thread_id = optional_string(latest.thread_id);
    const pi = operation_request_from_row(latest).runner === "pi_rpc" ? json_loads_dict(latest.result_json) : null;
    const unconfirmedSteer = latest.operation_type === "steer_turn" && !has_turn_receipt(latest);
    // A client can see a legacy DB before a worker has run startup recovery.
    // The target's persisted completion does not prove delivery of the steer.
    if (unconfirmedSteer && latest.status === "completed") {
      latest = { ...latest, status: "unknown_after_app_server_exit", phase: "unknown_after_app_server_exit",
        last_error: UNKNOWN_STEER, latest_report_hash: null, final_report_json: null };
    }
    let turn: Payload | null = null, history_text: string | null = null;
    if (pi) {
      turn = { source: "pi_rpc", threadId: thread_id, turnId: turn_id, status: latest.status,
        updatedAt: pi.settledAt ?? json_loads_dict(latest.execution_json).lastObservedAt ?? pi.promptAcceptedAt ?? null };
      if (pi.settledAt) {
        if ("sessionResult" in pi) turn.sessionResult = pi.sessionResult;
        turn.terminalEvidence = { source: "pi_rpc.agent_settled", observedAt: pi.settledAt, trusted: true };
      }
      if (progress_events && pi.progress) {
        turn.progressEvents = [{ ...pi.progress, text: Array.from(String(pi.progress.text)).slice(-progress_max_chars).join("") }];
        turn.progressEventCount = 1;
        turn.latestProgressAt = pi.progress.observedAt;
      }
    } else if (turn_id && !unconfirmedSteer) {
      try {
        [turn, history_text] = turn_status_with_history_text(this.ctx, {
          turn_id, thread_id, last_messages, message_max_chars, progress_events, progress_max_chars,
        }, latest.app_server_generation);
      } catch (error) {
        if (!(error instanceof CodexMcpError && error.code === "CODEX_STATE_BUSY") && !turn_unavailable(this.ctx, error)) throw error;
      }
      if (turn) latest = this.reconcile_operation_with_turn(latest, turn);
    }
    const response = operation_row_to_tool(latest);
    if (pi) {
      if (config.bound_projects !== null && latest.cwd) response.acceptedCwdSha256 = sha256(latest.cwd);
      response.runner = "pi_rpc";
      response.runnerState = { promptAcceptedAt: pi.promptAcceptedAt ?? null };
      if (pi.interrupt) response.runnerState.interrupt = pi.interrupt;
      if (pi.promptDisposition) response.runnerState.promptDisposition = pi.promptDisposition;
      if (pi.prePromptSelection) response.runnerState.prePromptSelection = pi.prePromptSelection;
    }
    response.operation_source = response.operationSource = "durable_queue";
    response.lease_state = response.leaseState = this.operation_lease_state(latest);
    Object.assign(response, queue_state(storage, latest));
    if (this.operation_config_mismatch(latest)) {
      response.configRecoveryState = {
        state: "mismatch", submitterConfigFingerprint: latest.submitter_config_fingerprint,
        workerConfigFingerprint: this.ctx.config_fingerprint, crossConfigRecoveryAllowed: this.ctx.allow_cross_config_recovery,
      };
    }
    attach_dedup(response, storage.get_prompt_submission_by_operation(operation_id));
    response.turnStatus = turn;
    if (pi?.interrupt || turn?.interruptState) response.interruptState = pi?.interrupt ?? turn?.interruptState;
    if (turn && "sessionResult" in turn && OPERATION_TERMINAL_STATUSES.has(response.status)) {
      response.sessionResult = turn.sessionResult;
    }
    if (turn && turn_id && OPERATION_TERMINAL_STATUSES.has(response.status)) {
      const receipt = pi ? latest : storage.get_tracked_turn(turn_id);
      if (receipt && receipt.thread_id === thread_id && (pi || latest.app_server_generation == null
        || receipt.process_generation === latest.app_server_generation)) {
        const evidence = json_loads_dict(receipt.execution_json).evidence;
        if (evidence) response.executionEvidence = {
          truncated: evidence.truncated,
          ...(evidence.earlierTests ? { earlierTests: evidence.earlierTests } : {}),
          actions: evidence.actions.map(({ kind, outcome, command, test, exitCode, durationMs, observedAt }: Payload) =>
            ({ kind, outcome, command, test, exitCode, durationMs, observedAt })),
        };
      }
    }
    response.reconciliationState = operation_reconciliation_state(latest, turn);
    response.latestMessages = turn?.latestMessages ?? [];
    if (turn && "progressEvents" in turn) Object.assign(response, {
      progressEvents: turn.progressEvents ?? [], progressEventCount: turn.progressEventCount ?? 0,
      latestProgressAt: turn.latestProgressAt ?? null, tokenUsage: turn.tokenUsage ?? null,
      modelReroutes: turn.modelReroutes ?? [], warnings: turn.warnings ?? [],
    });
    const pending = pi || unconfirmedSteer || !turn_id ? [] : this.ctx.lifecycle.pending_interactions_for_context({ thread_id, turn_id, status: "pending", limit: 20 });
    const interactions: Payload[] = pending.length ? pending : turn?.pendingInteractions || [];
    response.pendingInteractions = interactions;
    const report = this.operation_final_report(latest, { turn_status: turn, message_max_chars, history_text });
    if (report) {
      response.finalReport = report;
      response.latestReportHash = latest.latest_report_hash;
      if (isObject(response.outputSchemaState)) {
        response.outputSchemaState = {
          ...response.outputSchemaState, parseStatus: report.structuredParseStatus, structuredStatus: report.structuredStatus,
        };
      }
    }
    if (interactions.length && !OPERATION_TERMINAL_STATUSES.has(response.status)) {
      const status = interactions.some(item => item.kind === "user_input") ? "waiting_for_user_input" : "waiting_for_approval";
      response.status = response.phase = status;
      if (latest.status !== status) storage.run(`UPDATE codex_operations SET status = ?, phase = ?, updated_at = ?
        WHERE operation_id = ? AND status = ?`, [status, status, now_iso(), operation_id, latest.status]);
    }
    const observed = turn?.executionObservation;
    const observation = observed && (turn?.status === response.status || !OPERATION_TERMINAL_STATUSES.has(response.status))
      ? { ...observed, recordedStatus: response.status, currentStatus: observed.currentStatus && response.status }
      : execution_observation(latest, response.status, turn?.terminalEvidence?.observedAt);
    response.executionObservation = observation;
    if (pi && turn) turn.executionObservation = observation;
    if (observation.state === "unknown" && !OPERATION_TERMINAL_STATUSES.has(response.status)) response.phase = "recovery_pending";
    response.source = turn?.source === "live" ? "live" : "storage";
    response.operationRowAgeSeconds = response.stalenessSeconds = staleness_seconds(latest.updated_at);
    response.stalenessMeaning = "operation_row_age";
    response.turnFreshness = {
      lastProgressAgeSeconds: staleness_seconds(observation.lastProgressAt ?? response.latestProgressAt),
      lastObservationAgeSeconds: staleness_seconds(observation.lastObservedAt),
      turnStatusAgeSeconds: staleness_seconds(turn?.updatedAt || turn?.updated_at),
    };
    response.workerFreshness = { heartbeatAgeSeconds: response.workerState.stalenessSeconds ?? null };
    attach_recommendations(response);
    if (include_events && !pi && !unconfirmedSteer && (thread_id || turn_id)) {
      // A queued send can name a reused thread before it has a turn of its own.
      response.events = new DiagnosticScope(this.ctx).app_events({ thread_id, turn_id, since: "", limit: 50 })
        .map(row => event_to_tool(row, { include_payload: false }));
    }
    const surface = "operation_status";
    return this.ctx.attach_agent_guidance(normalize_public_status_payload(response, { surface }), { surface });
  }

  settled_report_text(status: Payload | null): string | null {
    if (!status || status.status !== "completed") return null;
    const preview = optional_string(status.finalMessage) || optional_string(status.final_message);
    if (!preview) return null;
    const turn = this.ctx.storage.get_tracked_turn(status.turnId);
    // Never hash a truncated preview when the original is still available.
    return turn && turn.thread_id === status.threadId ? optional_string(assistant_text(turn)) || preview : preview;
  }

  operation_final_report(operation: Payload, { turn_status, message_max_chars, history_text }: ReportOptions): Payload | null {
    if (operation.operation_type === "steer_turn" && !has_turn_receipt(operation)) return null;
    const request = operation_request_from_row(operation);
    const mode = optional_string(request.collaboration_mode) || optional_string(request.collaborationMode);
    if (mode === "plan" || !turn_status_has_trusted_terminal_evidence(turn_status) || operation.status !== "completed") return null;
    const stored = json_loads_dict(operation.final_report_json);
    const final_text = optional_string(history_text) || this.settled_report_text(turn_status);
    if (final_text) {
      const [hash, json] = stored_final_report_json({
        final_text, thread_id: turn_status?.threadId || operation.thread_id, turn_id: turn_status?.turnId || operation.turn_id,
        source: turn_status?.source || "storage",
        schema_hash: optional_string(request._output_schema_state?.schemaHash) || optional_string(request.output_schema_hash),
      });
      if (hash !== operation.latest_report_hash || !Object.keys(stored).length) {
        // A concurrent failure or cancellation invalidates the report. Do
        // not restore it from an older successful status read.
        const saved = this.ctx.storage.run(`UPDATE codex_operations SET latest_report_hash = ?, final_report_json = ?, updated_at = ?
          WHERE operation_id = ? AND status = 'completed' AND thread_id IS ? AND turn_id IS ? AND updated_at = ?`,
        [hash, json, now_iso(), operation.operation_id, operation.thread_id, operation.turn_id, operation.updated_at]);
        if (!saved.changes) {
          const fresh = this.ctx.storage.get_operation(operation.operation_id);
          if (fresh?.status !== "completed" || fresh.latest_report_hash !== hash) return null;
        }
        operation.latest_report_hash = hash;
      }
      return report_for_status(JSON.parse(json), { message_max_chars });
    }
    if (!Object.keys(stored).length || stored.threadId !== operation.thread_id || stored.turnId !== operation.turn_id) return null;
    return report_for_status(stored, { message_max_chars });
  }

  private operation_lease_state(operation: Payload): Payload {
    const owner = optional_string(operation.lease_owner);
    const leaseExpiresAt = optional_string(operation.lease_expires_at);
    const expires = parse_iso(leaseExpiresAt);
    const state = !owner ? "none" : expires !== null && expires <= Date.now() ? "expired"
      : owner === this.ctx.worker_owner ? "owned_by_this_worker" : "owned_by_other_worker";
    return {
      state, leaseOwner: owner, leaseExpiresAt, lastHeartbeatAt: optional_string(operation.last_heartbeat_at),
      nextAttemptAt: operation.next_attempt_at, maxAttempts: operation.max_attempts,
    };
  }

  reconcile_operation_with_turn(operation: Payload, turn_status: Payload): Payload {
    if (operation.operation_type === "steer_turn" && !has_turn_receipt(operation)) return operation;
    const { storage } = this.ctx;
    const { operation_id } = operation;
    const current = String(operation.status || ""), state = String(turn_status.status || "");
    // An explicit runtime failure/cancellation is immutable. An empty
    // settlement, however, can be corrected by late same-attempt evidence.
    if (TURN_FAILURE_STATUSES.has(current) && operation.last_error !== NO_SESSION_RESULT) return operation;
    const trusted = turn_status_has_trusted_terminal_evidence(turn_status);
    let { completed_at, last_error, latest_report_hash, final_report_json } = operation;
    let status = current, phase = String(operation.phase || current || "unknown");
    const corrected = current === "completed" && !trusted;
    if (state === "unknown_after_app_server_exit") {
      status = phase = state;
      completed_at = turn_status.completedAt || turn_status.completed_at || completed_at || now_iso();
      last_error = turn_status.lastError || last_error;
      latest_report_hash = final_report_json = null;
    } else if (current === "unknown_after_app_server_exit" && !trusted) return operation;
    else if (corrected) {
      status = phase = "running";
      completed_at = last_error = latest_report_hash = final_report_json = null;
    } else if (trusted && TURN_TERMINAL_STATUSES.has(state)) {
      status = phase = state;
      completed_at = turn_status.completedAt || turn_status.completed_at || completed_at || now_iso();
      if (state === "completed") last_error = null;
      else {
        if (TURN_FAILURE_STATUSES.has(state)) {
          if (last_error === NO_SESSION_RESULT) last_error = null;
          latest_report_hash = final_report_json = null;
        }
        last_error = turn_status.lastError || turn_status.last_error || last_error;
      }
    } else if (["waiting_for_approval", "waiting_for_user_input"].includes(state)) status = phase = state;
    else if (state && !OPERATION_STARTABLE_STATUSES.has(current)) status = phase = "running";

    const changes: Payload = { status, phase, completed_at, last_error, latest_report_hash, final_report_json };
    if (Object.keys(changes).every(key => changes[key] === operation[key])) return operation;
    const updated_at = now_iso();
    return storage.transaction(() => {
      const fresh = storage.get_operation(operation_id);
      if (!fresh || fresh.status !== current || fresh.turn_id !== operation.turn_id
        || fresh.thread_id !== operation.thread_id || fresh.app_server_generation !== operation.app_server_generation
        || fresh.updated_at !== operation.updated_at) return fresh ?? operation;
      const receipt = storage.get_tracked_turn(operation.turn_id);
      if (receipt && (receipt.thread_id !== turn_status.threadId ||
        (receipt.process_generation != null && fresh.app_server_generation != null && receipt.process_generation !== fresh.app_server_generation) ||
        (receipt.completed_at && receipt.status !== state && !(receipt.status === "completed" && last_error === NO_SESSION_RESULT)))) return fresh;
      storage.update_operation(operation_id, { ...changes, updated_at });
      storage.update_prompt_submission_by_operation(operation_id, { status, updated_at });
      if (OPERATION_TERMINAL_STATUSES.has(status)) {
        storage.update_operation_scheduling(operation_id, {
          queue_status: status, queued_reason: null, updated_at, slot_claim: { claimed: false },
        });
        storage.release_resource_locks_for_operation(operation_id);
      }
      const updated = storage.get_operation(operation_id)!;
      return corrected ? { ...updated, _status_corrected: true } : updated;
    });
  }
}
