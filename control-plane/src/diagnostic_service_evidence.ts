import { existsSync } from "node:fs";
import { join } from "node:path";
import { isObject, json_loads_dict, optional_string, staleness_seconds, type Payload } from "./common.js";
import {
  operation_summary_to_tool, prompt_submission_summary_to_tool, timeline_entry,
  tracked_turn_summary_to_tool, workflow_summary_to_tool,
} from "./diagnostic_payloads.js";
import { check, redact_payload } from "./diagnostics.js";
import { DiagnosticScope } from "./diagnostic_scope.js";
import { invalid_argument } from "./errors.js";
import { execution_observation } from "./execution_observation.js";
import { operation_request_from_row, turn_status_has_trusted_terminal_evidence } from "./operation_payloads.js";
import { turn_unavailable } from "./operation_service_turns.js";
import { interaction_row_to_tool } from "./pending_interactions.js";
import { OPERATION_STARTABLE_STATUSES, OPERATION_TERMINAL_STATUSES, TURN_TERMINAL_STATUSES } from "./statuses.js";
import type { ToolService } from "./tools.js";
import { progress_event_to_tool, turn_progress_status_fields, visible_turn_last_error } from "./turn_tracker.js";

interface DiagnosticContext {
  operationId: string | null;
  workflowId: string | null;
  threadId: string | null;
  turnId: string | null;
  actionId: string | null;
  commandId: string | null;
  operation: Payload | null;
  workflow: Payload | null;
  operations: Payload[];
  promptSubmissions: Payload[];
  trackedTurn: Payload | null;
}

interface CheckInputs {
  app_status: Payload;
  pending_interactions: Payload[];
  workflows: Payload[];
  event_pointers: Payload[];
  log_path: string;
  hook_history: Payload;
  stale_operations: Payload[];
  premature_terminal_operations: Payload[];
}

interface ReconcileFilter { context?: DiagnosticContext; limit?: number }

function turnId(item: Payload) { return optional_string(item.turnId) || optional_string(item.turn_id); }
function threadId(item: Payload) { return optional_string(item.threadId) || optional_string(item.thread_id); }

// Pi settles via its own RPC receipt, never tracked_turns. A pending steer
// points to an existing turn, not evidence that the new request was accepted.
export function uses_tracked_turns(row: Payload): boolean {
  return operation_request_from_row(row).runner !== "pi_rpc"
    && !(row.operation_type === "steer_turn" && OPERATION_STARTABLE_STATUSES.has(row.status));
}

export class DiagnosticEvidence {
  protected readonly scope: DiagnosticScope;

  constructor(readonly ctx: ToolService) {
    this.scope = new DiagnosticScope(ctx);
  }

  diagnostic_context(args: Payload): DiagnosticContext {
    const { storage } = this.ctx;
    let operationId = optional_string(args.operation_id);
    let operation = operationId ? storage.get_operation(operationId) : null;
    const requestedWorkflow = optional_string(args.workflow_id);
    let workflowId = requestedWorkflow || optional_string(operation?.workflow_id);
    let workflow = workflowId ? storage.get_workflow(workflowId) : null;
    if (workflow && !this.scope.workflow(workflow)) {
      if (requestedWorkflow) throw invalid_argument("The recorded project binding is no longer valid.");
      // An accessible operation can outlive the workflow it was linked to.
      // Omit that correlation rather than treating the link as authority.
      workflowId = workflow = null;
    }
    const turnId = optional_string(args.turn_id) || optional_string(operation?.turn_id)
      || optional_string(workflow?.execution_turn_id) || optional_string(workflow?.plan_turn_id);
    const receipt = turnId ? storage.get_tracked_turn(turnId) : null;
    const trackedTurn = receipt && this.scope.recorded(receipt) ? receipt : null;
    const threadId = optional_string(args.thread_id) || optional_string(operation?.thread_id)
      || optional_string(workflow?.thread_id) || optional_string(trackedTurn?.thread_id);
    if (workflow && !operationId) {
      operationId = optional_string(workflow.current_operation_id) || optional_string(workflow.execution_operation_id)
        || optional_string(workflow.plan_operation_id);
      if (operationId) operation = storage.get_operation(operationId);
    }
    if (this.scope.bound) {
      if ((operation && !this.scope.recorded(operation)) || (optional_string(args.turn_id) && !trackedTurn)) {
        throw invalid_argument("The recorded project binding is no longer valid.");
      }
      if (threadId && optional_string(args.thread_id)) this.ctx.catalog.require_bound_thread(threadId);
    }
    const operations = workflowId ? storage.list_operations_for_workflow(workflowId, { limit: 20 }).filter(row => this.scope.recorded(row))
      : operation ? [operation] : [];
    const promptSubmissions = storage.list_prompt_submissions({
      operation_id: operationId, workflow_id: operationId ? null : workflowId,
      thread_id: operationId || workflowId ? null : threadId, turn_id: operationId || workflowId ? null : turnId, limit: 20,
    }).filter(row => this.scope.recorded(row));
    return {
      operationId, workflowId, threadId, turnId, actionId: optional_string(args.action_id), commandId: optional_string(args.command_id),
      operation, workflow, operations, promptSubmissions, trackedTurn,
    };
  }

  pending_interactions_for_diagnostics(context: DiagnosticContext, { limit }: { limit: number }): Payload[] {
    const { threadId: thread_id, turnId: turn_id } = context;
    const filter = { thread_id, turn_id, status: "pending", limit };
    return thread_id || turn_id ? this.ctx.lifecycle.pending_interactions_for_context(filter)
      : this.ctx.lifecycle.visible_interactions(filter).map(interaction_row_to_tool);
  }

  active_turns_snapshot(app_status: Payload): Payload[] {
    const { storage } = this.ctx;
    const active: Payload[] = (app_status.activeTurns || []).filter(isObject);
    if (app_status.workerManaged) return redact_payload(active);
    const rows: Payload[] = active.map(row => ({
      ...redact_payload(row), executionObservation: execution_observation(row, row.status || "unknown"),
    }));
    const seen = new Set(active.map(turnId));
    for (const turn of storage.get_running_tracked_turns()) {
      if (seen.has(turn.turn_id) || !this.scope.recorded(turn)) continue;
      seen.add(turn.turn_id);
      rows.push({
        threadId: turn.thread_id, turnId: turn.turn_id, status: turn.status, updatedAt: turn.updated_at,
        source: "storage", processGeneration: turn.process_generation, stalenessSeconds: staleness_seconds(turn.updated_at),
        executionObservation: execution_observation(turn, turn.status),
      });
    }
    return rows;
  }

  stall_supervisor_snapshot(active_turns: Payload[], pending: Payload[]): Payload {
    const timeoutSeconds = this.ctx.config.turn_stall_timeout_seconds || 900;
    const mode = this.ctx.config.stalled_turn_action || "diagnose_only";
    const pendingTurns = new Set(pending.map(turnId));
    const pendingThreads = new Set(pending.map(threadId));
    const stalledTurns: Payload[] = [];
    for (const turn of active_turns) {
      if (turn.executionObservation?.state === "current") continue;
      const stalenessSeconds = staleness_seconds(turn.executionObservation?.lastObservedAt || turn.updatedAt || turn.updated_at);
      const tid = turnId(turn), thread = threadId(turn);
      if (stalenessSeconds === null || stalenessSeconds < timeoutSeconds
        || (tid && pendingTurns.has(tid)) || (thread && pendingThreads.has(thread))) continue;
      stalledTurns.push({
        threadId: thread, turnId: tid, status: turn.status ?? null, updatedAt: turn.updatedAt || turn.updated_at || null,
        stalenessSeconds, hasPendingInteraction: false,
      });
    }
    return {
      enabled: true, mode, timeoutSeconds, stalledTurnCount: stalledTurns.length, stalledTurns: stalledTurns.slice(0, 20),
      automaticInterruptEnabled: false,
      nextRecommendedAction: stalledTurns.length ? "inspect_diagnostics" : null,
    };
  }

  diagnostic_correlation(context: DiagnosticContext): Payload {
    const { operationId, workflowId, threadId, turnId, operation, workflow, trackedTurn, operations, promptSubmissions } = context;
    const summary = operation_summary_to_tool(operation);
    if (operation && summary) {
      const match = trackedTurn && trackedTurn.turn_id === operation.turn_id && trackedTurn.thread_id === operation.thread_id
        && trackedTurn.process_generation === operation.app_server_generation && uses_tracked_turns(operation);
      summary.executionObservation = match && trackedTurn
        ? execution_observation(trackedTurn, trackedTurn.status) : execution_observation(operation, operation.status);
    }
    return redact_payload({
      operationId, workflowId, threadId, turnId,
      operation: summary, workflow: workflow && workflow_summary_to_tool(workflow),
      trackedTurn: trackedTurn && tracked_turn_summary_to_tool(trackedTurn),
      relatedOperations: operations.map(operation_summary_to_tool), promptSubmissions: promptSubmissions.map(prompt_submission_summary_to_tool),
    });
  }

  progress_journal_snapshot(context: DiagnosticContext, rows: Payload[], count: number): Payload {
    const { storage } = this.ctx;
    const { turnId: turn_id } = context;
    const events = rows.map(row => progress_event_to_tool(row, 1000));
    // The tracker aggregates by turn ID alone. If a receipt excludes even one
    // event (e.g. a mismatched thread), summarize only the visible page.
    const summary = turn_id && (!this.scope.bound || (context.trackedTurn && storage.count_tracked_turn_progress_events({ turn_id }) === count))
      ? turn_progress_status_fields(storage, turn_id, { progress_events: Math.min(rows.length, 100), progress_max_chars: 1000 }) : null;
    return redact_payload({
      returnedEventCount: rows.length, events, eventCount: count, latestProgressAt: rows.at(-1)?.created_at ?? null,
      tokenUsage: summary?.tokenUsage ?? null, modelReroutes: summary?.modelReroutes ?? [],
      warnings: summary?.warnings ?? events.filter(event => event.category === "warning").slice(-10),
    });
  }

  diagnostic_timeline({ context, app_events, pending_interactions, progress_rows, limit }: {
    context: DiagnosticContext; app_events: Payload[]; pending_interactions: Payload[]; progress_rows: Payload[]; limit: number;
  }): Payload[] {
    const { storage } = this.ctx;
    const { operation, workflow, trackedTurn, promptSubmissions } = context;
    const scope = { operation_id: context.operationId, workflow_id: context.workflowId };
    const entries: Payload[] = [];
    if (operation) {
      const { operation_id, workflow_id, thread_id, turn_id, status, phase, last_error, operation_type } = operation;
      const ids = { operation_id, workflow_id, thread_id, turn_id };
      entries.push(timeline_entry(operation.created_at, "operation", "created", {
        ...ids, details: { operationType: operation_type, status },
      }), timeline_entry(operation.updated_at, "operation", "updated", {
        ...ids, details: { status, phase, lastError: last_error },
      }));
    }
    if (workflow) {
      for (const event of storage.list_workflow_events(workflow.workflow_id, Math.min(limit, 50))) {
        entries.push(timeline_entry(event.created_at, "workflow", event.event_type || "workflow_event", {
          workflow_id: workflow.workflow_id, thread_id: workflow.thread_id, turn_id: workflow.execution_turn_id || workflow.plan_turn_id,
          details: { message: event.message, details: json_loads_dict(event.details_json) },
        }));
      }
    }
    if (trackedTurn) {
      entries.push(timeline_entry(trackedTurn.updated_at || trackedTurn.started_at, "tracked_turn", trackedTurn.status || "status", {
        ...scope, thread_id: trackedTurn.thread_id, turn_id: trackedTurn.turn_id,
        details: { status: trackedTurn.status, lastError: visible_turn_last_error(trackedTurn) },
      }));
    }
    for (const progress of progress_rows) {
      const { text, metadata } = progress_event_to_tool(progress, 1000);
      entries.push(timeline_entry(progress.created_at, "turn_progress", progress.category || progress.event_type || "progress", {
        ...scope, thread_id: progress.thread_id, turn_id: progress.turn_id,
        details: { eventType: progress.event_type, severity: progress.severity, itemId: progress.item_id, text, metadata },
      }));
    }
    for (const prompt of promptSubmissions) {
      entries.push(timeline_entry(prompt.updated_at || prompt.created_at, "prompt_submission", prompt.status || "status", {
        operation_id: prompt.operation_id, workflow_id: prompt.workflow_id, thread_id: prompt.thread_id, turn_id: prompt.turn_id,
        details: {
          promptSubmissionId: prompt.prompt_submission_id, operationType: prompt.operation_type,
          promptHash: prompt.prompt_hash, duplicateOfSubmissionId: prompt.duplicate_of_submission_id,
        },
      }));
    }
    for (const item of pending_interactions) {
      entries.push(timeline_entry(item.createdAt || item.created_at, "pending_interaction", item.status || "pending", {
        ...scope, thread_id: item.threadId, turn_id: item.turnId, details: { interactionId: item.interactionId, method: item.method },
      }));
    }
    for (const event of app_events) {
      entries.push(timeline_entry(event.receivedAt || event.received_at, "app_server_event", event.method || event.direction || "event", {
        ...scope, thread_id: event.threadId, turn_id: event.turnId,
        details: { direction: event.direction, processGeneration: event.processGeneration, eventId: event.id },
      }));
    }
    return redact_payload(entries.filter(entry => entry.time)
      .sort((a, b) => a.time < b.time ? -1 : a.time > b.time ? 1 : 0).slice(-limit));
  }

  diagnostic_checks({
    app_status, pending_interactions, workflows, event_pointers, log_path, hook_history, stale_operations, premature_terminal_operations,
  }: CheckInputs): Payload[] {
    const { config } = this.ctx;
    const binary = existsSync(config.codex_binary_path);
    const db = existsSync(config.state_db_path);
    const { status, installed, dbWritable, threadCount, turnCount, lastHookEventAt } = hook_history;
    const checks = [
      check("codex_binary", binary ? "ok" : "error", binary ? "Codex binary exists." : "Codex binary does not exist.", {
        details: { path: config.codex_binary_path, category: "app_server_unavailable" }, suggested_action: "validate_paths_and_config",
      }),
      check("mcp_state_db", db ? "ok" : "warning", db ? "MCP state DB exists." : "MCP state DB does not exist yet.", {
        details: { path: config.state_db_path, category: "state_db" },
      }),
      check("hook_history", status === "ok" || status === "disabled" ? "ok" : "warning",
        status === "ok" ? "Hook-backed SQLite history is available." : status === "disabled" ? "Hook-backed SQLite history is disabled."
          : "Hook-backed SQLite history needs installation or DB access.", {
          details: { category: "hook_history", installed, dbWritable, threadCount, turnCount, lastHookEventAt },
          suggested_action: status === "ok" ? "refresh_catalog_and_history" : "validate_paths_and_config",
        }),
    ];
    for (const name of ["codex_home", "sessions_dir", "kb_history_projects_root"] as const) {
      const path = config[name];
      const exists = existsSync(path);
      checks.push(check(name, exists ? "ok" : "warning", name + (exists ? " exists." : " is missing."), {
        details: { path, category: "project_path" }, suggested_action: "validate_paths_and_config",
      }));
    }
    const authJsonPresent = existsSync(join(config.codex_home, "auth.json"));
    const apiKeyEnvPresent = !!(process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY);
    const auth = authJsonPresent || apiKeyEnvPresent;
    const missingRoots = config.allowed_roots.filter(root => !existsSync(root));
    checks.push(
      check("codex_auth", auth ? "ok" : "warning", auth ? "Codex authentication is available for this CODEX_HOME."
        : "No Codex auth.json or API-key environment was found for this CODEX_HOME.", {
        details: { category: "codex_auth_required", codexHome: config.codex_home, authJsonPresent, apiKeyEnvPresent },
        suggested_action: "reauthenticate_codex_home",
      }),
      check("allowed_roots", missingRoots.length ? "error" : "ok",
        missingRoots.length ? "Some allowed roots are missing." : "All allowed roots exist.", {
          details: { missingRoots, category: "project_path" }, suggested_action: "validate_paths_and_config",
        }),
      app_status.workerManaged ? check("worker_heartbeat", app_status.running ? "ok" : "warning",
        app_status.running ? "Worker heartbeat is current; consult each operation for runtime evidence." : "No current worker heartbeat.")
        : check("app_server_running", app_status.running ? "ok" : "warning",
        app_status.running ? "MCP-owned Codex app-server is running." : "MCP-owned Codex app-server is not running.", {
          details: { category: "app_server_not_running", started: app_status.started ?? null }, suggested_action: "restart_app_server_idle",
        }),
    );
    const count = pending_interactions.length;
    checks.push(count ? check("pending_interactions", "warning", count + " pending interactions are waiting for the MCP client.", {
      details: { count, category: "pending_interaction_stale" }, suggested_action: "expire_stale_pending_interactions",
    }) : check("pending_interactions", "ok", "No pending interactions found."));
    const stale = stale_operations.length;
    checks.push(stale ? check("stale_operations", "warning", stale + " active operations have not updated recently.", {
      details: { count: stale, operationIds: stale_operations.slice(0, 20).map(o => o.operation_id), category: "stale_operation" },
      suggested_action: "recover_stale_operations",
    }) : check("stale_operations", "ok", "No stale active operations found."));
    const premature = premature_terminal_operations.length;
    checks.push(premature ? check("premature_terminal_operation", "error",
      premature + " operations are terminal while their tracked turns are not trusted terminal.", {
        details: {
          count: premature, operationIds: premature_terminal_operations.slice(0, 20).map(o => o.operation_id),
          category: "premature_terminal_operation",
        }, suggested_action: "reconcile_operations_with_tracked_turns",
      }) : check("premature_terminal_operation", "ok", "No premature terminal operations found."));
    const orphaned = workflows.filter(row => row.phase === "orphaned_after_app_server_exit").length;
    if (orphaned) checks.push(check("orphaned_workflows", "warning", orphaned + " workflows are orphaned after app-server exit.", {
      details: { count: orphaned, category: "app_server_stdout_closed" }, suggested_action: "restart_app_server_idle",
    }));
    const errors = event_pointers.filter(item => /error/i.test(item.method)).length;
    const log = existsSync(log_path);
    checks.push(
      check("recent_app_server_events", errors ? "warning" : "ok",
        errors ? errors + " recent error events found." : "No recent app-server error events found.", {
          details: { errorEventCount: errors, category: errors ? "app_server_timeout" : "events" },
        }),
      check("mcp_log", log ? "ok" : "warning", log ? "MCP log file exists." : "MCP log file does not exist.", {
        details: { path: log_path, category: "logs" },
      }),
    );
    return checks;
  }

  search_index_snapshot(): Payload {
    return this.ctx.storage.get(`
      SELECT (SELECT COUNT(*) FROM chat_search_docs) AS docCount,
             COUNT(*) AS transcriptCheckpointCount, MAX(indexed_at) AS latestIndexedAt
        FROM chat_search_transcripts`)!;
  }

  premature_terminal_operations(filter: ReconcileFilter = {}): Payload[] {
    return this.reconcile_candidates(true, filter);
  }

  terminal_reconcile_candidate_operations(filter: ReconcileFilter = {}): Payload[] {
    return this.reconcile_candidates(false, filter);
  }

  // The repair path uses the same bounded, conjunctive selectors as diagnostics.
  // A contradictory operation/turn pair must never broaden to an unscoped write.
  private reconcile_candidates(premature: boolean, { context, limit = 50 }: ReconcileFilter): Payload[] {
    const marks = (items: Set<string>) => [...items].map(() => "?").join(",");
    const clauses = [
      `operations.status ${premature ? "IN" : "NOT IN"} (${marks(OPERATION_TERMINAL_STATUSES)})`,
      "operations.turn_id IS NOT NULL",
    ];
    const params: (string | number)[] = [...OPERATION_TERMINAL_STATUSES];
    if (premature) {
      clauses.push(`(turns.turn_id IS NULL OR turns.status NOT IN (${marks(TURN_TERMINAL_STATUSES)}) OR turns.completed_at IS NULL)`);
      params.push(...TURN_TERMINAL_STATUSES);
    }
    if (context) {
      for (const [name, id] of [
        ["operation_id", context.operationId], ["workflow_id", context.workflowId],
        ["thread_id", context.threadId], ["turn_id", context.turnId],
      ] as const) {
        if (!id) continue;
        clauses.push("operations." + name + " = ?");
        params.push(id);
      }
    }
    return this.ctx.storage.all(`SELECT operations.* FROM codex_operations operations
      ${premature ? "LEFT JOIN tracked_turns turns ON turns.turn_id = operations.turn_id" : ""}
      WHERE ${clauses.join(" AND ")} ORDER BY operations.updated_at DESC LIMIT ?`, [...params, limit])
      .filter(row => uses_tracked_turns(row) && this.scope.recorded(row));
  }

  terminal_reconcile_stuck_checks({ operation }: DiagnosticContext): Payload[] {
    if (!operation || !uses_tracked_turns(operation) || OPERATION_TERMINAL_STATUSES.has(operation.status)) return [];
    const turn_id = optional_string(operation.turn_id);
    if (!turn_id) return [];
    const thread_id = optional_string(operation.thread_id);
    let turn: Payload;
    try {
      turn = this.ctx.operations.codex_get_turn_status({
        turn_id, thread_id, last_messages: 3, message_max_chars: 2000, progress_events: 0,
      }, operation.app_server_generation);
    } catch (error) {
      if (turn_unavailable(this.ctx, error)) return [];
      throw error;
    }
    if (!turn_status_has_trusted_terminal_evidence(turn) || !TURN_TERMINAL_STATUSES.has(turn.status)) return [];
    return [check("terminal_reconcile_stuck", "warning",
      "Operation is still non-terminal, but the same turn has trusted terminal evidence.", {
        details: {
          operationId: operation.operation_id, threadId: thread_id, turnId: turn_id, operationStatus: operation.status,
          turnStatus: turn.status, terminalEvidence: turn.terminalEvidence || {}, category: "terminal_reconcile_stuck",
        }, suggested_action: "reconcile_operations_with_tracked_turns",
      })];
  }
}
