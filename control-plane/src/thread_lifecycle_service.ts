import { build_post_repair_guidance, guidance_text } from "./agent_guidance.js";
import {
  bounded_int, canonical_json, isObject, json_loads_dict, new_id, now_iso, optional_string, required_string, type Payload,
} from "./common.js";
import { event_to_tool, redact_payload, redact_text } from "./diagnostics.js";
import { busy, invalid_argument, pending_interaction_unavailable, send_failed, thread_not_found } from "./errors.js";
import { operation_request_from_row, pending_interaction_summary } from "./operation_payloads.js";
import { PendingInteractionManager } from "./pending_interactions.js";
import { OPERATION_TERMINAL_STATUSES } from "./statuses.js";
import type { ToolService } from "./tools.js";
import { command_signal, type CommandArgs } from "./worker_service.js";

interface Thread {
  thread_id: string;
  project_id?: string | null;
}

interface InteractionFilter {
  thread_id: string | null;
  turn_id: string | null;
  status?: string | null;
  limit?: number;
}

type Action = "archive" | "unarchive" | "compact";
const terminal = new Set([
  "completed", "partial_success", "failed", "timed_out", "ambiguous_after_timeout", "unknown_after_app_server_exit",
]);

export class ThreadLifecycleService {
  constructor(readonly ctx: ToolService) {}

  pending_interactions_for_context({ thread_id, turn_id, status = "pending", limit = 20 }: InteractionFilter): Payload[] {
    // A thread can still be waiting on an earlier turn. Prefer exact matches
    // without hiding other requests that the same executor can answer.
    const rows = new Map<string, Payload>();
    for (const filter of [turn_id && { turn_id }, thread_id && { thread_id }]) {
      if (!filter || rows.size >= limit) continue;
      for (const row of this.ctx.storage.list_pending_interactions({ ...filter, status, limit })) {
        if (row.interaction_id) rows.set(row.interaction_id, row);
        if (rows.size >= limit) break;
      }
    }
    return [...rows.values()].map(pending_interaction_summary);
  }

  codex_list_pending_interactions(args: Payload): Payload {
    let thread_id = optional_string(args.thread_id);
    let turn_id = optional_string(args.turn_id);
    const operationId = optional_string(args.operation_id);
    let workflowId = optional_string(args.workflow_id);
    if (operationId) {
      const operation = this.require_operation(operationId);
      thread_id ??= optional_string(operation.thread_id);
      turn_id ??= optional_string(operation.turn_id);
      workflowId ??= optional_string(operation.workflow_id);
    }
    if (workflowId) {
      const workflow = this.require_workflow(workflowId);
      thread_id ??= optional_string(workflow.thread_id);
      // Workflow-only queries intentionally include other turns on this thread.
    }
    const status = args.status === undefined ? "pending" : optional_string(args.status);
    const limit = bounded_int(args.limit ?? 50, 1, 200);
    const filter = { thread_id, turn_id, status, limit };
    const manager = this.ctx.app_server?.interactions ?? new PendingInteractionManager(this.ctx.storage);
    const interactions = workflowId && thread_id && !turn_id
      ? this.pending_interactions_for_context(filter) : manager.list_interactions(filter);
    return {
      ok: true, operationId, workflowId, threadId: thread_id, turnId: turn_id, interactions,
      returned_count: interactions.length, returnedCount: interactions.length,
    };
  }

  async codex_answer_pending_interaction(args: Payload): Promise<Payload> {
    const interaction_id = required_string(args, "interaction_id");
    const client = this.ctx.app_server;
    if (!client) throw pending_interaction_unavailable(
      "Codex app-server is not live in this MCP process; pending interactions cannot be answered.", { interaction_id },
    );
    return client.interactions.answer(interaction_id, args, { current_process_generation: client.process_generation });
  }

  private require_operation(operation_id: string): Payload {
    const row = this.ctx.storage.get_operation(operation_id);
    if (!row) throw invalid_argument("Codex operation was not found.", { operation_id });
    return row;
  }

  private require_workflow(workflow_id: string): Payload {
    const row = this.ctx.storage.get_workflow(workflow_id);
    if (!row) throw invalid_argument("Codex workflow was not found.", { workflow_id });
    return row;
  }

  async codex_interrupt_turn(args: CommandArgs): Promise<Payload> {
    const requested = optional_string(args.operation_id);
    if (requested) {
      const operation = this.require_operation(requested);
      if (operation_request_from_row(operation).runner === "pi_rpc") return this.interrupt_pi_operation(operation, args);
    }
    const target = this.resolve_interrupt_target(args);
    const { threadId: thread_id, turnId: turn_id, operationId, workflowId } = target;
    const timeout_seconds = bounded_int(args.timeout_seconds ?? 30, 1, 120);
    const client = await this.ctx.app();
    args[command_signal]?.throwIfAborted();
    const appServerResult = await client.turn_interrupt({ thread_id, turn_id, timeout_seconds });
    const turnStatus = client.tracker.get_turn_status(turn_id, { last_messages: 10, message_max_chars: 8000 });
    const now = now_iso();
    const fields = {
      status: "interrupted", last_error: "Interrupted by MCP client request", updated_at: now, completed_at: now,
    };
    const { storage } = this.ctx;
    storage.transaction(() => {
      const operation = operationId && storage.get_operation(operationId);
      if (operation && !OPERATION_TERMINAL_STATUSES.has(operation.status)) {
        storage.update_operation(operationId, { ...fields, phase: "interrupted" });
      }
      const workflow = workflowId && storage.get_workflow(workflowId);
      if (workflow && !["completed", "failed", "orphaned_after_app_server_exit"].includes(workflow.status)) {
        storage.update_workflow(workflowId, { ...fields, phase: "failed" });
      }
    });
    const result: Payload = {
      ok: true, interrupted: true, thread_id, threadId: thread_id, turn_id, turnId: turn_id, operationId, workflowId,
      interruptedTarget: target, status: turnStatus?.status || "interrupted", nextRecommendedAction: "inspect_diagnostics",
      recommendedPollAfterSeconds: 0, pollRecommended: false, appServerResult, turnStatus,
    };
    if (!args._from_repair) {
      const action = "interrupt_turn";
      const loop_guard = this.ctx.record_guidance_attempt({
        action, args: { ...args, thread_id, turn_id }, result, status: "succeeded", count_attempt: true, force: true,
      });
      result.loopGuard = loop_guard;
      result.postRepairGuidance = build_post_repair_guidance({ changed: true, ...result }, {
        action, scope_type: loop_guard.scopeType, scope_id: loop_guard.scopeId, loop_guard,
      });
      result.postRepairGuidanceText = guidance_text(result.postRepairGuidance);
    }
    return result;
  }

  async interrupt_pi_operation(operation: Payload, args: Payload): Promise<Payload> {
    for (const field of ["thread_id", "turn_id", "workflow_id"]) {
      if (args[field] != null && args[field] !== "" && args[field] !== operation[field]) {
        throw invalid_argument("Pi interrupt target does not match the operation.", { field });
      }
    }
    const operation_id = String(operation.operation_id);
    if (!OPERATION_TERMINAL_STATUSES.has(operation.status)) {
      const canceled = operation.status === "queued" && this.ctx.storage.cancel_queued_operation(operation_id, { now: now_iso() });
      if (!canceled) {
        const task = this.ctx.operation_tasks.get(operation_id);
        const timeout = bounded_int(args.timeout_seconds ?? 30, 1, 120) * 1000;
        if (!task || !this.ctx.pi_runner?.interrupt(operation_id)) {
          throw send_failed("The Pi turn is not live on this worker.", { operation_id });
        }
        // Wait for the executor to persist the interruption, not just receipt
        // of the RPC. A timeout must not abort the executor's cleanup.
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([task.promise, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(send_failed("Pi interruption has not been confirmed.", { operation_id })), timeout);
          })]);
        } finally { clearTimeout(timer); }
      }
      operation = this.ctx.storage.get_operation(operation_id) ?? operation;
    }
    return {
      ok: true, interrupted: operation.status === "interrupted", operationId: operation_id, threadId: operation.thread_id,
      turnId: operation.turn_id, status: operation.status, pollRecommended: false,
    };
  }

  resolve_interrupt_target(args: Payload): Payload {
    let threadId = optional_string(args.thread_id);
    let turnId = optional_string(args.turn_id);
    const explicitTurn = !!turnId;
    let operationId = optional_string(args.operation_id);
    let workflowId = optional_string(args.workflow_id);
    let source = "direct";
    if (workflowId) {
      const workflow = this.require_workflow(workflowId);
      source = "workflow";
      threadId ??= optional_string(workflow.thread_id);
      turnId ??= workflow_turn(workflow);
      operationId ??= optional_string(workflow.current_operation_id) ?? optional_string(workflow.review_operation_id)
        ?? optional_string(workflow.execution_operation_id) ?? optional_string(workflow.plan_operation_id);
    }
    if (operationId) {
      const operation = this.require_operation(operationId);
      if (source === "direct") source = "operation";
      threadId ??= optional_string(operation.thread_id);
      turnId ??= optional_string(operation.turn_id);
      workflowId ??= optional_string(operation.workflow_id);
    }
    if (turnId && !threadId) threadId = optional_string(this.ctx.storage.get_tracked_turn(turnId)?.thread_id);
    if (threadId && !explicitTurn) {
      const active = optional_string(this.ctx.operations.active_turn_for_thread(threadId)?.turn_id);
      if (active && active !== turnId) {
        turnId = active;
        source += "+active_turn";
      }
    }
    if (!threadId || !turnId) throw invalid_argument(
      "codex_interrupt_turn requires thread_id+turn_id or resolvable operation_id/workflow_id.",
      { thread_id: threadId, turn_id: turnId, operation_id: operationId, workflow_id: workflowId },
    );
    if (this.ctx.config.bound_projects !== null) {
      this.ctx.catalog.require_bound_thread(threadId);
      const turn = this.ctx.storage.get_tracked_turn(turnId);
      if (!turn || turn.thread_id !== threadId) throw invalid_argument("Interrupt target does not match the thread.");
      this.ctx.catalog.require_recorded_project(turn.project_id, turn.project_path);
    }
    return { source, threadId, turnId, operationId, workflowId };
  }

  resolve_lifecycle_thread_context({ thread_id, project_id = null }: Thread): Payload {
    const { catalog, config, thread_resolver, operations } = this.ctx;
    if (config.bound_projects !== null) catalog.require_bound_thread(thread_id, project_id);
    const canonical = (project_id && catalog.get_project(project_id)?.project_id) || project_id;
    const resolution = thread_resolver.resolve(thread_id, canonical, { refresh_catalog: true });
    const known = operations.resolve_known_thread_context(thread_id, canonical);
    if (!resolution && !known) throw thread_not_found(thread_id);
    const chat = resolution?.chat ?? null;
    const projectId = optional_string(chat ? chat.project_id : known?.projectId) || canonical;
    if (canonical && projectId && canonical !== projectId) throw thread_not_found(thread_id);
    const projectPath = optional_string(chat?.project_path) ?? optional_string(known?.projectPath);
    let source = resolution?.source || optional_string(known?.source) || "operation";
    if (resolution && known && !optional_string(chat?.project_path)) source += "+" + (optional_string(known.source) || "known_thread");
    return {
      threadId: thread_id, projectId, projectPath, archived: chat?.archived == null ? null : !!chat.archived,
      source, chat, threadResolution: resolution?.to_tool() ?? null,
    };
  }

  assert_thread_lifecycle_safe(thread_id: string): void {
    const active = this.ctx.operations.active_turn_for_thread(thread_id);
    if (active) throw busy(thread_id, active.status || "running");
    if (this.pending_interactions_for_context({ thread_id, turn_id: null, limit: 1 }).length) {
      throw busy(thread_id, "pending_interaction");
    }
  }

  thread_lifecycle_state({ thread_id, project_id = null, expected_archived = null }:
    Thread & { expected_archived?: boolean | null }): Payload {
    const { storage, operations, thread_resolver } = this.ctx;
    const resolution = thread_resolver.resolve(thread_id, project_id, { refresh_catalog: false });
    const chat = resolution?.chat;
    const tracked = storage.get_latest_tracked_turn_for_thread(thread_id);
    const known = operations.resolve_known_thread_context(thread_id, project_id);
    const pending = this.pending_interactions_for_context({ thread_id, turn_id: null });
    const active = operations.active_turn_for_thread(thread_id);
    const hook = storage.get_hook_thread(thread_id);
    return {
      known: !!(chat || tracked || hook || known), threadId: thread_id,
      projectId: chat?.project_id || optional_string(tracked?.project_id) || optional_string(known?.projectId) || project_id,
      title: chat?.title ?? null, archived: expected_archived ?? (chat ? !!chat.archived : null),
      source: resolution?.source ?? (tracked ? "tracked_turn" : hook ? "hook_history" : optional_string(known?.source)),
      latestTurnId: optional_string(tracked?.turn_id), latestTurnStatus: optional_string(tracked?.status),
      activeTurnId: optional_string(active?.turn_id), pendingInteractionCount: pending.length,
    };
  }

  create_lifecycle_action({ action_type, thread_id, project_id, request, status }: Thread & {
    action_type: Action; request: Payload; status: string;
  }): Payload {
    const now = now_iso();
    const row = {
      action_id: new_id("tla_"), action_type, thread_id, project_id, status, created_at: now, updated_at: now,
      request_json: canonical_json(request, true),
    };
    this.ctx.storage.create_thread_lifecycle_action(row);
    return this.ctx.storage.get_thread_lifecycle_action(row.action_id) ?? row;
  }

  thread_lifecycle_action_to_tool(action: Payload, {
    include_events = false, expected_archived = null,
  }: { include_events?: boolean; expected_archived?: boolean | null } = {}): Payload {
    const result = json_loads_dict(action.result_json);
    const { action_type, thread_id, project_id } = action;
    const status = action.status || "unknown";
    const next = status === "running" ? "poll_thread_compaction" : status === "partial_success" ? "inspect_hook_diagnostics"
      : status === "completed" ? "read_thread_status" : "inspect_diagnostics";
    const response: Payload = {
      ok: true, actionId: action.action_id, actionType: action_type, threadId: thread_id, projectId: project_id,
      status, createdAt: action.created_at, updatedAt: action.updated_at, completedAt: action.completed_at,
      lastError: action.last_error, appServerGeneration: action.app_server_generation, observedEventId: action.observed_event_id,
      targetTurnId: action.target_turn_id, threadState: result.threadState ?? this.thread_lifecycle_state({
        thread_id, project_id, expected_archived,
      }),
      nextRecommendedAction: next, recommendedPollAfterSeconds: status === "running" ? 5 : 0,
      pollRecommended: !terminal.has(status),
    };
    if (result.appServerResult != null) response.appServerResult = strip_raw_paths(redact_payload(result.appServerResult));
    if (include_events) {
      response.events = this.ctx.storage.list_app_server_events({ thread_id, since: action.created_at, limit: 50 })
        .map(row => event_to_tool(row, { include_payload: false }));
    }
    return response;
  }

  private async run_thread_lifecycle_action(action_type: Action, args: CommandArgs): Promise<Payload> {
    const thread_id = required_string(args, "thread_id");
    const project_id = optional_string(args.project_id);
    const timeout_seconds = bounded_int(args.timeout_seconds ?? 30, 1, 120);
    const refresh_catalog = Boolean(args.refresh_catalog ?? true);
    const compact = action_type === "compact";
    const expected_archived = compact ? null : action_type === "archive";
    const context = this.resolve_lifecycle_thread_context({ thread_id, project_id });
    this.assert_thread_lifecycle_safe(thread_id);
    const action = this.create_lifecycle_action({
      action_type, thread_id, project_id: context.projectId, status: "starting",
      request: { thread_id, project_id, timeout_seconds, ...(!compact && { refresh_catalog }) },
    });
    const { storage } = this.ctx;
    const signal = args[command_signal];
    let appServerResult: Payload;
    try {
      const client = await this.ctx.app();
      signal?.throwIfAborted();
      if (compact) {
        if (context.projectPath) await client.thread_resume(thread_id, context.projectPath, Math.min(timeout_seconds, 60));
        signal?.throwIfAborted();
        appServerResult = await client.thread_compact_start(thread_id, timeout_seconds);
      } else {
        appServerResult = action_type === "archive"
          ? await client.thread_archive(thread_id, timeout_seconds)
          : await client.thread_unarchive(thread_id, timeout_seconds);
      }
    } catch (error) {
      const now = now_iso();
      storage.update_thread_lifecycle_action(action.action_id, {
        status: "failed", updated_at: now, completed_at: now, last_error: redact_text(error instanceof Error ? error.message : error),
        app_server_generation: this.ctx.app_server?.process_generation ?? null,
      });
      throw error;
    }
    if (!compact && refresh_catalog) {
      try { this.ctx.catalog.refresh(); } catch { /* The acknowledged archive is authoritative. */ }
    }
    const now = now_iso();
    const threadState = this.thread_lifecycle_state({ thread_id, project_id: context.projectId, expected_archived });
    storage.update_thread_lifecycle_action(action.action_id, {
      status: compact ? "running" : "completed", updated_at: now, completed_at: compact ? null : now,
      result_json: JSON.stringify({ appServerResult, threadState }), last_error: null,
      app_server_generation: appServerResult._processGeneration || this.ctx.app_server?.process_generation,
    });
    return this.thread_lifecycle_action_to_tool(storage.get_thread_lifecycle_action(action.action_id) ?? action, { expected_archived });
  }

  codex_archive_thread(args: Payload): Promise<Payload> { return this.run_thread_lifecycle_action("archive", args); }
  codex_unarchive_thread(args: Payload): Promise<Payload> { return this.run_thread_lifecycle_action("unarchive", args); }
  codex_start_thread_compaction(args: Payload): Promise<Payload> { return this.run_thread_lifecycle_action("compact", args); }

  reconcile_thread_compaction_action(action: Payload): Payload {
    if (action.action_type !== "compact" || action.status !== "running") return action;
    const { storage, app_server } = this.ctx;
    const events = storage.list_app_server_events({ thread_id: action.thread_id, since: action.created_at, limit: 500 });
    const complete = (changes: Payload) => {
      const now = now_iso();
      storage.update_thread_lifecycle_action(action.action_id, { ...changes, updated_at: now, completed_at: now });
      return storage.get_thread_lifecycle_action(action.action_id) ?? action;
    };
    for (const event of events) {
      const payload = json_loads_dict(event.payload_json);
      const explicit = event.method === "thread/compacted";
      if (!explicit && !compaction_completion(event, payload)) continue;
      const failed = events.some(post_compact_failed);
      return complete({
        status: failed ? "partial_success" : "completed", observed_event_id: event.id,
        target_turn_id: optional_string(event.turn_id) ?? (explicit ? null : optional_string(payload.turnId)),
        last_error: !failed ? null : explicit ? "PostCompact hook failed after thread/compacted was observed."
          : "PostCompact hook failed after compaction turn completed.",
      });
    }
    const generation = Number(action.app_server_generation || 0);
    // A client has no process of its own. Don't declare the worker's action
    // lost simply because this read happened in a different process.
    const worker = this.ctx.delegates_control_to_worker() || this.ctx.config.execution_mode === "observe"
      ? this.ctx.runtime.worker_runtime_snapshot_for_client() : null;
    if (generation && !worker && (!app_server?.running || app_server.process_generation !== generation)) {
      return complete({
        status: "unknown_after_app_server_exit",
        last_error: "Codex app-server exited before thread/compacted was observed.",
      });
    }
    return action;
  }

  codex_get_thread_compaction_status(args: Payload): Payload {
    const action_id = required_string(args, "action_id");
    const action = this.ctx.storage.get_thread_lifecycle_action(action_id);
    if (!action) throw invalid_argument("Thread lifecycle action was not found.", { action_id });
    return this.thread_lifecycle_action_to_tool(this.reconcile_thread_compaction_action(action), {
      include_events: !!args.include_events,
    });
  }
}

function workflow_turn(row: Payload): string | null {
  return optional_string(row.review_turn_id) ?? optional_string(row.execution_turn_id) ?? optional_string(row.plan_turn_id);
}

function compaction_completion(event: Payload, payload: Payload): boolean {
  const method = event.method || payload.method;
  if (!["turn/completed", "turn/cancelled", "turn/canceled", "turn/aborted", "item/completed"].includes(method)) return false;
  const params = isObject(payload.params) && Object.keys(payload.params).length ? payload.params : payload.result ?? {};
  return JSON.stringify(redact_payload(params)).toLowerCase().includes("compact");
}

function post_compact_failed(row: Payload): boolean {
  const text = JSON.stringify(redact_payload(json_loads_dict(row.payload_json))).toLowerCase();
  return /post ?compact/.test(text) && /failed|error|exit code|non-zero/.test(text);
}

function strip_raw_paths(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip_raw_paths);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, /^(path|transcriptpath|sessionpath)$/i.test(key) && typeof item === "string" ? "[redacted-path]" : strip_raw_paths(item),
  ]));
}
