import { build_post_repair_guidance, guidance_text } from "./agent_guidance.js";
import { command_binding, command_delivery, command_target_changed, type CommandTargetLookup } from "./command_delivery.js";
import {
  bounded_int, canonical_json, isObject, json_loads_dict, new_id, now_iso, optional_string, required_string, type Payload,
} from "./common.js";
import { event_to_tool, redact_payload, redact_text } from "./diagnostics.js";
import {
  CodexMcpError, busy, invalid_argument, pending_interaction_not_found, pending_interaction_unavailable, send_failed, thread_not_found,
} from "./errors.js";
import { operation_request_from_row } from "./operation_payloads.js";
import { interaction_row_to_tool, response_for_worker } from "./pending_interactions.js";
import { OPERATION_TERMINAL_STATUSES, TURN_ACTIVE_STATUSES, TURN_COMPLETION_OBSERVED_STATUSES } from "./statuses.js";
import { INTERACTION_ROWS } from "./storage_diagnostics.js";
import { has_turn_receipt } from "./storage_operations.js";
import type { ToolService } from "./tools.js";
import { command_signal, type CommandArgs } from "./worker_service.js";

type RecordedProjectLookup = Pick<ToolService["catalog"], "require_recorded_project">;
type CommandReadLookup = CommandTargetLookup & RecordedProjectLookup & Pick<ToolService["catalog"], "require_bound_thread"> & {
  require_workflow(workflow_id: string): Payload;
};

function memoize_read<Args extends unknown[], Value>(read: (...args: Args) => Value): (...args: Args) => Value {
  const results = new Map<string, { value: Value } | { denied: CodexMcpError }>();
  return (...args) => {
    const key = JSON.stringify(args);
    let result = results.get(key);
    if (!result) {
      try { result = { value: read(...args) }; }
      catch (error) {
        if (!(error instanceof CodexMcpError)) throw error;
        result = { denied: error };
      }
      results.set(key, result);
    }
    if ("denied" in result) throw result.denied;
    return result.value;
  };
}

interface Thread {
  thread_id: string;
  project_id?: string | null;
}

interface InteractionFilter {
  thread_id: string | null;
  turn_id: string | null;
  project_id?: string | null;
  status?: string | null;
  limit?: number;
}

type Action = "archive" | "unarchive" | "compact";
const lifecycleActions = new Map<string, Action>([
  ["codex_archive_thread", "archive"], ["codex_unarchive_thread", "unarchive"], ["codex_start_thread_compaction", "compact"],
]);
const terminal = new Set([
  "completed", "partial_success", "failed", "timed_out", "ambiguous_after_timeout", "unknown_after_app_server_exit",
]);

// Inline callers have no worker command row, but a delayed prompt or receipt
// must not cause a new interrupt to go out after their own deadline either.
function interrupt_delivery(args: CommandArgs, timeoutMs: number) {
  if (args[command_delivery]) return args[command_delivery];
  const deadline = performance.now() + timeoutMs;
  const check = () => {
    if (performance.now() >= deadline) throw send_failed("Interrupt deadline elapsed before dispatch.");
  };
  return { check, before_send: check, mark() {} };
}

export class ThreadLifecycleService {
  constructor(readonly ctx: ToolService) {}

  // Share only this poll's reads. Authorization/attempt checks are the same
  // as for a single receipt; dispatch still resolves fresh rows separately.
  control_receipt_lookup(interactions: ReadonlyMap<string, Payload>): CommandReadLookup {
    const { catalog, storage } = this.ctx;
    return {
      get_operation: memoize_read(storage.get_operation.bind(storage)),
      get_tracked_turn: memoize_read(storage.get_tracked_turn.bind(storage)),
      require_workflow: memoize_read(this.require_workflow.bind(this)),
      require_bound_thread: memoize_read(catalog.require_bound_thread.bind(catalog)),
      require_recorded_project: memoize_read(catalog.require_recorded_project.bind(catalog)),
      get_pending_interaction: interaction_id => interactions.get(interaction_id) ?? null,
    };
  }

  private can_access_interaction(row: Payload, project_id?: string | null, scoped?: CommandReadLookup): boolean {
    const { config, storage, catalog } = this.ctx;
    if (config.bound_projects === null) return true;
    // Thread IDs can be reused. The request must belong to its own recorded
    // attempt, not just the latest turn on a currently authorized thread.
    const turn = row.turn_id && (scoped ?? storage).get_tracked_turn(row.turn_id);
    if (!turn || (project_id && project_id !== turn.project_id) || (row.thread_id && row.thread_id !== turn.thread_id)
      || (turn.process_generation != null && row.process_generation !== turn.process_generation)) return false;
    return !!(scoped ? scoped.require_recorded_project(turn.project_id, turn.project_path)
      : catalog.recorded_project(turn.project_id, turn.project_path));
  }

  // A command may retain transcript or interaction text long after the
  // target's grant changes. Check the original row even when the public
  // result was omitted, truncated, or redacted.
  can_read_worker_command(row: Payload, scoped?: CommandReadLookup): boolean {
    const { catalog, config, storage } = this.ctx;
    const lookup = scoped ?? storage;
    if (config.bound_projects === null && !scoped) return true;
    const type = row.command_type;
    const request = json_loads_dict(row.request_json);
    const args = request.arguments;
    if (!isObject(args) || (request.binding && command_target_changed(lookup, scoped ? { ...request, toolName: type } : request))) return false;
    if (config.bound_projects === null) return true;
    try {
      if (type === "codex_answer_pending_interaction") {
        const interaction = lookup.get_pending_interaction(required_string(args, "interaction_id"));
        return !!interaction && this.can_access_interaction(interaction, null, scoped);
      }
      if (type === "codex_interrupt_turn") {
        const result = json_loads_dict(row.result_json);
        if (args.operation_id) {
          if (result.operationId && result.operationId !== args.operation_id) return false;
          // A queued command may predate turn/start. Follow only that
          // operation's own receipt, including its generation and grant.
          const { turn, operation } = this.resolve_interrupt_target(args, scoped);
          const row = turn ?? operation;
          return (!result.turnId || result.turnId === row.turn_id) && (!result.threadId || result.threadId === row.thread_id);
        }
        const turn_id = optional_string(args.turn_id) ?? optional_string(result.turnId);
        const thread_id = optional_string(args.thread_id) ?? optional_string(result.threadId);
        if (!turn_id || !thread_id || (result.turnId && result.turnId !== turn_id)
          || (result.threadId && result.threadId !== thread_id)) return false;
        const turn = lookup.get_tracked_turn(turn_id);
        if (!turn || turn.thread_id !== thread_id) return false;
        catalog.require_recorded_project(turn.project_id, turn.project_path);
        this.require_command_binding(args, turn.project_id);
        return true;
      }
      const actionType = lifecycleActions.get(type);
      if (actionType) {
        const thread = required_string(args, "thread_id");
        const actionId = json_loads_dict(row.result_json).actionId;
        if (actionId) {
          // Older requests did not carry the root. Only the matching
          // lifecycle receipt can establish it, never a new turn on thread.
          const action = storage.get_thread_lifecycle_action(actionId);
          if (!action || action.action_type !== actionType || action.thread_id !== thread) return false;
          catalog.require_recorded_project(action.project_id, json_loads_dict(action.request_json).cwd);
          this.require_command_binding(args, action.project_id);
        } else catalog.require_recorded_project(args.project_id, args.cwd);
        return true;
      }
      if (type === "codex_get_runtime_capabilities") {
        if (!args.cwd) return false;
        catalog.require_bound_project(args.project_id, args.cwd);
        return true;
      }
      return type === "codex_restart_app_server";
    } catch (error) {
      if (error instanceof CodexMcpError) return false;
      throw error;
    }
  }

  private require_command_binding(args: Payload, project_id: string, catalog: RecordedProjectLookup = this.ctx.catalog): void {
    if (this.ctx.config.bound_projects === null) return;
    if (args.project_id != null && args.project_id !== project_id) {
      throw invalid_argument("Worker command no longer matches its recorded project.");
    }
    if (args.cwd != null) catalog.require_recorded_project(project_id, args.cwd);
  }

  visible_interactions({ thread_id, turn_id, project_id, status = "pending", limit = 20 }: InteractionFilter): Payload[] {
    const { config, storage } = this.ctx;
    if (config.bound_projects === null) return storage.list_pending_interactions({ thread_id, turn_id, status, limit });
    if (thread_id && !turn_id) project_id ??= storage.get_latest_tracked_turn_for_thread(thread_id)?.project_id;
    // Apply the limit after filtering, without materializing the full history.
    const candidates = storage.connection.prepare(`
      SELECT * FROM ${INTERACTION_ROWS}
      WHERE (:thread_id IS NULL OR thread_id = :thread_id)
        AND (:turn_id IS NULL OR turn_id = :turn_id)
        AND (:status IS NULL OR status = :status)
      ORDER BY created_at DESC`);
    const rows: Payload[] = [];
    for (const row of candidates.iterate({ thread_id, turn_id, status })) {
      if (this.can_access_interaction(row, project_id)) rows.push(row);
      if (rows.length === limit) break;
    }
    return rows;
  }

  pending_interactions_for_context({ thread_id, turn_id, status = "pending", limit = 20 }: InteractionFilter): Payload[] {
    // A thread can still be waiting on an earlier turn. Prefer exact matches
    // without hiding other requests that the same executor can answer.
    const rows = new Map<string, Payload>();
    const { bound_projects } = this.ctx.config;
    const project = bound_projects && turn_id && this.ctx.storage.get_tracked_turn(turn_id)?.project_id;
    const project_id = bound_projects && project && Object.hasOwn(bound_projects, project) ? project : null;
    for (const filter of [turn_id && { turn_id, thread_id: null }, thread_id && { thread_id, turn_id: null }]) {
      if (!filter || rows.size >= limit) continue;
      for (const row of this.visible_interactions({ ...filter, project_id, status, limit })) {
        if (row.interaction_id) rows.set(row.interaction_id, row);
        if (rows.size >= limit) break;
      }
    }
    return [...rows.values()].map(interaction_row_to_tool);
  }

  codex_list_pending_interactions(args: Payload): Payload {
    let thread_id = optional_string(args.thread_id);
    let turn_id = optional_string(args.turn_id);
    const operationId = optional_string(args.operation_id);
    let workflowId = optional_string(args.workflow_id);
    let project_id: string | null = null;
    if (operationId) {
      const operation = this.require_operation(operationId);
      project_id = operation.project_id;
      thread_id ??= optional_string(operation.thread_id);
      turn_id ??= optional_string(operation.turn_id);
      workflowId ??= optional_string(operation.workflow_id);
    }
    if (workflowId) {
      const workflow = this.require_workflow(workflowId);
      if (this.ctx.config.bound_projects !== null && project_id && workflow.project_id !== project_id) {
        throw invalid_argument("Workflow operation does not match its project.");
      }
      project_id = workflow.project_id;
      thread_id ??= optional_string(workflow.thread_id);
      // Workflow-only queries intentionally include other turns on this thread.
    }
    const status = args.status === undefined ? "pending" : optional_string(args.status);
    const limit = bounded_int(args.limit ?? 50, 1, 200);
    const filter = { thread_id, turn_id, project_id, status, limit };
    const unassigned = this.ctx.config.bound_projects !== null && (operationId || workflowId) && !thread_id && !turn_id;
    const interactions = unassigned ? [] : this.visible_interactions(filter).map(interaction_row_to_tool);
    return {
      ok: true, operationId, workflowId, threadId: thread_id, turnId: turn_id, interactions,
      returned_count: interactions.length, returnedCount: interactions.length,
    };
  }

  // A client can share its queue with a worker that has broader grants. Bind
  // the target before enqueueing, and check it again at worker dispatch.
  worker_request(toolName: string, args: Payload): Payload {
    const request = { toolName, arguments: args };
    if (toolName === "codex_answer_pending_interaction") {
      const interaction_id = required_string(args, "interaction_id");
      const row = this.ctx.storage.get_pending_interaction(interaction_id);
      if (!row || !this.can_access_interaction(row)) {
        // An ID-only lookup contains no answer and can receive the normal
        // missing-interaction error from the worker.
        if (this.ctx.config.bound_projects === null && Object.keys(args).length === 1) return request;
        throw pending_interaction_not_found(interaction_id);
      }
      return { toolName, arguments: { interaction_id, raw_response: response_for_worker(row, args) },
        binding: command_binding(null, row) };
    }
    if (toolName === "codex_interrupt_turn") {
      const bound = this.ctx.config.bound_projects !== null;
      // SQL checks older commands by their stored aliases. Use precisely the
      // resolver's IDs: a blank turn must not hide a later operation receipt.
      args = { ...args };
      for (const field of ["operation_id", "thread_id", "turn_id", "workflow_id"]) {
        args[field] = optional_string(args[field]) ?? undefined;
      }
      // Preserve the missing-target diagnostic, without binding an absent ID.
      const direct = args.turn_id;
      if (!bound && direct && args.thread_id && !args.operation_id && !args.workflow_id
          && !this.ctx.storage.get_tracked_turn(direct)) return { toolName, arguments: args };
      const { turn, operation } = this.resolve_interrupt_target(args);
      if (operation) args.operation_id = operation.operation_id;
      const binding = command_binding(operation, turn);
      if (!turn) return { toolName, binding, arguments: bound ? { ...args, project_id: operation.project_id, cwd: operation.cwd } : args };
      return { toolName, binding, arguments: { ...args, thread_id: turn.thread_id, turn_id: turn.turn_id,
        ...(bound ? { project_id: turn.project_id, cwd: turn.project_path } : {}) } };
    }
    return { toolName, arguments: this.worker_arguments(toolName, args) };
  }

  private worker_arguments(tool_name: string, args: Payload): Payload {
    if (this.ctx.config.bound_projects === null) return args;
    if (lifecycleActions.has(tool_name)) {
      const thread_id = required_string(args, "thread_id");
      const project = this.ctx.catalog.require_bound_thread(thread_id, optional_string(args.project_id));
      return { ...args, thread_id, project_id: project.project_id, cwd: project.path };
    }
    if (tool_name === "codex_get_runtime_capabilities") {
      const cwd = optional_string(args.cwd) || this.ctx.config.projects_root;
      const project = this.ctx.catalog.require_bound_project(null, cwd);
      return { ...args, project_id: project.project_id, cwd: project.path };
    }
    return args;
  }

  async codex_answer_pending_interaction(args: CommandArgs): Promise<Payload> {
    args[command_delivery]?.check();
    const interaction_id = required_string(args, "interaction_id");
    if (this.ctx.config.bound_projects !== null) {
      const row = this.ctx.storage.get_pending_interaction(interaction_id);
      if (!row || !this.can_access_interaction(row)) throw pending_interaction_not_found(interaction_id);
    }
    const client = this.ctx.app_server;
    if (!client) throw pending_interaction_unavailable(
      "Codex app-server is not live in this MCP process; pending interactions cannot be answered.", { interaction_id },
    );
    return client.interactions.answer(interaction_id, args, { current_process_generation: client.process_generation });
  }

  private require_operation(operation_id: string, scoped?: CommandReadLookup): Payload {
    const row = (scoped ?? this.ctx.storage).get_operation(operation_id);
    if (!row) throw invalid_argument("Codex operation was not found.", { operation_id });
    if (this.ctx.config.bound_projects !== null) (scoped ?? this.ctx.catalog).require_recorded_project(row.project_id, row.cwd);
    return row;
  }

  private require_workflow(workflow_id: string): Payload {
    const row = this.ctx.storage.get_workflow(workflow_id);
    if (!row) throw invalid_argument("Codex workflow was not found.", { workflow_id });
    this.ctx.workflows.require_binding(row);
    return row;
  }

  async codex_interrupt_turn(args: CommandArgs): Promise<Payload> {
    args[command_signal]?.throwIfAborted();
    args[command_delivery]?.check();
    const { target, turn, operation } = this.resolve_interrupt_target(args);
    if (!turn) return this.interrupt_operation(operation, args);
    const { threadId: thread_id, turnId: turn_id, operationId, workflowId } = target;
    const { storage, app_server } = this.ctx;
    let appServerResult;
    if (TURN_ACTIVE_STATUSES.has(turn.status) && !OPERATION_TERMINAL_STATUSES.has(operation?.status)) {
      if (!app_server) throw send_failed("The target turn is not live on this worker.");
      const timeout_seconds = bounded_int(args.timeout_seconds ?? 30, 1, 120);
      try {
        appServerResult = await app_server.turn_interrupt({
          thread_id, turn_id, timeout_seconds, delivery: interrupt_delivery(args, timeout_seconds * 1000),
        });
      } catch (error) {
        // A terminal event can win even when its RPC acknowledgement is lost.
        if (!OPERATION_TERMINAL_STATUSES.has(storage.get_tracked_turn(turn_id)?.status)) throw error;
      }
    }
    const turnStatus = this.ctx.operations.codex_get_turn_status({ turn_id, thread_id }, turn.process_generation);
    const terminalConfirmed = turnStatus.terminalEvidence?.trusted === true;
    const interrupted = terminalConfirmed && turnStatus.status === "interrupted";
    if (operation) this.ctx.operations.reconcile_operation_with_turn(operation, turnStatus);
    if (interrupted && workflowId) storage.transaction(() => {
      const workflow = storage.get_workflow(workflowId);
      if (!workflow || OPERATION_TERMINAL_STATUSES.has(workflow.status) || workflow.status === "orphaned_after_app_server_exit") return;
      if (workflow.current_operation_id ? workflow.current_operation_id !== operationId : workflow_turn(workflow) !== turn_id) return;
      storage.update_workflow(workflowId, {
        status: "interrupted", phase: "failed", last_error: "Interrupted by MCP client request",
        updated_at: now_iso(), completed_at: turnStatus.completedAt,
      });
    });
    const pending = !OPERATION_TERMINAL_STATUSES.has(turnStatus.status);
    const result: Payload = {
      ok: true, interrupted, terminalConfirmed, requestAccepted: !!turnStatus.interruptState?.acknowledgedAt,
      thread_id, threadId: thread_id, turn_id, turnId: turn_id, operationId, workflowId,
      interruptedTarget: target, status: turnStatus.status, interruptState: turnStatus.interruptState,
      nextRecommendedAction: !pending ? "inspect_diagnostics" : operationId ? "poll_operation_status" : "poll_turn_status",
      recommendedPollAfterSeconds: pending ? 2 : 0, pollRecommended: pending, appServerResult, turnStatus,
    };
    if (!args._from_repair) {
      const action = "interrupt_turn";
      const loop_guard = this.ctx.record_guidance_attempt({
        action, args: { ...args, thread_id, turn_id }, result,
        status: interrupted ? "succeeded" : "completed_no_change", count_attempt: true, force: true,
      });
      result.loopGuard = loop_guard;
      result.postRepairGuidance = build_post_repair_guidance({ changed: interrupted, ...result }, {
        action, scope_type: loop_guard.scopeType, scope_id: loop_guard.scopeId, loop_guard,
      });
      result.postRepairGuidanceText = guidance_text(result.postRepairGuidance);
    }
    return result;
  }

  private async interrupt_operation(operation: Payload, args: CommandArgs): Promise<Payload> {
    const operation_id = String(operation.operation_id);
    let canceled = false;
    const delivery = args[command_delivery];
    if (!OPERATION_TERMINAL_STATUSES.has(operation.status)) {
      canceled = operation.status === "queued" && this.ctx.storage.transaction(() => {
        delivery?.check();
        return this.ctx.storage.cancel_queued_operation(operation_id, { now: now_iso() });
      });
      if (!canceled) {
        if (operation_request_from_row(operation).runner !== "pi_rpc") {
          throw send_failed("The operation has no confirmed turn to interrupt.", { operation_id });
        }
        const task = this.ctx.operation_tasks.get(operation_id);
        const timeout = bounded_int(args.timeout_seconds ?? 30, 1, 120) * 1000;
        const requested = task && this.ctx.pi_runner?.interrupt(operation_id, interrupt_delivery(args, timeout));
        if (!task || !requested) {
          throw send_failed("The Pi turn is not live on this worker.", { operation_id });
        }
        if (requested !== true) {
          const prior = json_loads_dict(operation.result_json).interrupt;
          return { ...this.interrupt_receipt(operation, operation_id, prior), alreadyRequested: true };
        }
        // Wait for the executor to persist the interruption, not just receipt
        // of the RPC. A timeout must not abort the executor's cleanup.
        let timer: NodeJS.Timeout | undefined;
        try {
          const finished = await Promise.race([task.promise.then(() => true), new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), timeout);
          })]);
          if (!finished) {
            const settled = this.settled_interrupt(args);
            if (settled) return settled;
            throw send_failed("Pi interruption has not been confirmed.", { operation_id });
          }
        } finally { clearTimeout(timer); }
      }
      operation = this.ctx.storage.get_operation(operation_id) ?? operation;
    }
    return this.interrupt_receipt(operation, operation_id, json_loads_dict(operation.result_json).interrupt, canceled);
  }

  // An RPC deadline or worker loss can follow the actual terminal event.
  // Resolve the original target under its grant without sending another RPC.
  settled_interrupt(args: Payload): Payload | null {
    if (!args.operation_id && !args.turn_id) return null;
    try {
      const { turn: tracked, target, operation } = this.resolve_interrupt_target(args);
      const row = tracked ?? operation;
      if (!row.completed_at || !TURN_COMPLETION_OBSERVED_STATUSES.has(row.status)) return null;
      const interrupt = tracked ? json_loads_dict(row.interrupt_json) : json_loads_dict(row.result_json).interrupt;
      if (!interrupt?.requestedAt) return null;
      const operationId = args.operation_id ?? target?.operationId;
      // A generic completion can lack output, or have output or a failure
      // recorded only in authorized hook/KB history. Use the normal resolver.
      if (target && row.status === "completed") {
        const turn = this.ctx.operations.codex_get_turn_status({
          thread_id: row.thread_id, turn_id: row.turn_id, progress_events: 0,
        }, row.process_generation);
        const current = this.resolve_interrupt_target(args).turn;
        if (!turn.terminalEvidence?.trusted || !current || current.turn_id !== row.turn_id || current.thread_id !== row.thread_id
          || current.process_generation !== row.process_generation) return null;
        const receipt = this.interrupt_receipt(turn, operationId, turn.interruptState);
        if (turn.lastError) receipt.lastError = turn.lastError;
        return receipt;
      }
      if (row.status === "interrupted") interrupt.confirmedAt = row.completed_at;
      return this.interrupt_receipt(row, operationId, interrupt);
    } catch (error) {
      if (error instanceof CodexMcpError) return null;
      throw error;
    }
  }

  private interrupt_receipt(row: Payload, operationId: string | null, interruptState?: Payload, canceled = false): Payload {
    const pending = !OPERATION_TERMINAL_STATUSES.has(row.status);
    return {
      ok: true, interrupted: row.status === "interrupted", operationId, threadId: row.thread_id,
      requestAccepted: canceled || !!interruptState?.acknowledgedAt, interruptState,
      terminalConfirmed: TURN_COMPLETION_OBSERVED_STATUSES.has(row.status),
      turnId: row.turn_id, status: row.status, pollRecommended: pending,
      nextRecommendedAction: pending ? "poll_operation_status" : "inspect_diagnostics", recommendedPollAfterSeconds: pending ? 2 : 0,
    };
  }

  private resolve_interrupt_target(args: Payload, scoped?: CommandReadLookup) {
    const lookup = scoped ?? this.ctx.storage;
    const catalog = scoped ?? this.ctx.catalog;
    const require_workflow = (id: string) => scoped ? scoped.require_workflow(id) : this.require_workflow(id);
    let threadId = optional_string(args.thread_id);
    let turnId = optional_string(args.turn_id);
    const explicitTurn = !!turnId;
    let operationId = optional_string(args.operation_id);
    let workflowId = optional_string(args.workflow_id);
    let source = "direct";
    const bound = this.ctx.config.bound_projects !== null;
    let project_id: string | null = null;
    let operation = operationId ? this.require_operation(operationId, scoped) : null;
    if (operation && (operation_request_from_row(operation).runner === "pi_rpc" || !has_turn_receipt(operation))) {
      this.require_command_binding(args, operation.project_id, catalog);
      for (const field of ["thread_id", "turn_id", "workflow_id"]) {
        if (args[field] != null && args[field] !== "" && args[field] !== operation[field]) {
          throw invalid_argument("Interrupt target does not match the operation.", { field });
        }
      }
      return { operation, turn: null, target: null };
    }
    if (workflowId) {
      const workflow = require_workflow(workflowId);
      if (threadId && workflow.thread_id !== threadId) throw invalid_argument("Interrupt target does not match the workflow.");
      project_id = workflow.project_id;
      source = "workflow";
      threadId ??= optional_string(workflow.thread_id);
      turnId ??= workflow_turn(workflow);
      operationId ??= optional_string(workflow.current_operation_id) ?? optional_string(workflow.review_operation_id)
        ?? optional_string(workflow.execution_operation_id) ?? optional_string(workflow.plan_operation_id);
    }
    if (operationId) {
      operation ??= this.require_operation(operationId, scoped);
      if ((bound && project_id && operation.project_id !== project_id) || (threadId && operation.thread_id !== threadId)
        || (explicitTurn && operation.turn_id !== turnId) || (workflowId && operation.workflow_id !== workflowId)) {
        throw invalid_argument("Interrupt target does not match the operation.");
      }
      if (bound && !workflowId && operation.workflow_id) require_workflow(operation.workflow_id);
      if (!explicitTurn && source === "workflow" && turnId !== operation.turn_id) source += "+active_turn";
      project_id = operation.project_id;
      if (source === "direct") source = "operation";
      threadId ??= optional_string(operation.thread_id);
      turnId = optional_string(operation.turn_id);
      workflowId ??= optional_string(operation.workflow_id);
    }
    let turn = turnId ? lookup.get_tracked_turn(turnId) : null;
    threadId ??= optional_string(turn?.thread_id);
    if (threadId && !explicitTurn && !operationId) {
      const active = this.ctx.operations.targets.active_turn_for_thread(threadId);
      if (active && active.turn_id !== turnId) {
        turn = active;
        turnId = active.turn_id;
        source += "+active_turn";
      }
    }
    if (!threadId || !turnId) throw invalid_argument(
      "codex_interrupt_turn requires thread_id+turn_id or resolvable operation_id/workflow_id.",
      { thread_id: threadId, turn_id: turnId, operation_id: operationId, workflow_id: workflowId },
    );
    const target = { source, threadId, turnId, operationId, workflowId };
    if (!turn || turn.thread_id !== threadId) throw invalid_argument("Interrupt target does not match the thread.");
    const generation = operation?.app_server_generation;
    if (generation != null && turn.process_generation !== generation) throw invalid_argument("Interrupt target process changed.");
    if (bound) {
      const project = catalog.require_bound_thread(threadId, project_id);
      if (turn.project_id !== project.project_id) {
        throw invalid_argument("Interrupt target does not match the thread.");
      }
      catalog.require_recorded_project(turn.project_id, turn.project_path);
      this.require_command_binding(args, turn.project_id, catalog);
    }
    return { target, operation, turn };
  }

  resolve_lifecycle_thread_context({ thread_id, project_id = null }: Thread): Payload {
    const { catalog, config, thread_resolver, operations } = this.ctx;
    if (config.bound_projects !== null) {
      const project = catalog.require_bound_thread(thread_id, project_id);
      return { projectId: project.project_id, projectPath: project.path };
    }
    const canonical = (project_id && catalog.get_project(project_id)?.project_id) || project_id;
    const chat = thread_resolver.resolve(thread_id, canonical)?.chat;
    const path = optional_string(chat?.project_path);
    const known = path ? null : operations.targets.resolve_known_thread_context(thread_id, canonical);
    if (!chat && !known) throw thread_not_found(thread_id);
    const projectId = chat?.project_id || known?.projectId || canonical;
    if (canonical && projectId && canonical !== projectId) throw thread_not_found(thread_id);
    return { projectId, projectPath: path ?? known?.projectPath ?? null };
  }

  assert_thread_lifecycle_safe(thread_id: string): void {
    const active = this.ctx.operations.targets.active_turn_for_thread(thread_id);
    if (active) throw busy(thread_id, active.status || "running");
    if (this.pending_interactions_for_context({ thread_id, turn_id: null, limit: 1 }).length) {
      throw busy(thread_id, "pending_interaction");
    }
  }

  private thread_lifecycle_state({ thread_id, project_id = null, expected_archived = null }:
    Thread & { expected_archived?: boolean | null }): Payload {
    const { storage, operations, thread_resolver } = this.ctx;
    const resolution = thread_resolver.resolve(thread_id, project_id, { refresh_catalog: false });
    const chat = resolution?.chat;
    const tracked = storage.get_latest_tracked_turn_for_thread(thread_id);
    const known = chat?.project_id || tracked?.project_id ? null : operations.targets.resolve_known_thread_context(thread_id, project_id);
    const pending = this.pending_interactions_for_context({ thread_id, turn_id: null });
    const active = operations.targets.active_turn_for_thread(thread_id);
    const hook = !chat && !tracked && this.ctx.config.hook_history_enabled && storage.get_hook_thread(thread_id);
    return {
      known: !!(chat || tracked || hook || known), threadId: thread_id,
      projectId: chat?.project_id || optional_string(tracked?.project_id) || optional_string(known?.projectId) || project_id,
      title: chat?.title ?? null, archived: expected_archived ?? (chat ? !!chat.archived : null),
      source: resolution?.source ?? (tracked ? "tracked_turn" : hook ? "hook_history" : optional_string(known?.source)),
      latestTurnId: optional_string(tracked?.turn_id), latestTurnStatus: optional_string(tracked?.status),
      activeTurnId: optional_string(active?.turn_id), pendingInteractionCount: pending.length,
    };
  }

  private lifecycle_events(action: Payload, limit: number): Payload[] {
    // A missing legacy generation cannot identify an owner. Passing null to
    // the journal would instead match every process that reused this thread.
    if (!action.app_server_generation) return [];
    return this.ctx.storage.list_app_server_events({
      thread_id: action.thread_id, since: action.created_at, process_generation: action.app_server_generation, limit,
    });
  }

  private thread_lifecycle_action_to_tool(action: Payload, include_events = false): Payload {
    const result = json_loads_dict(action.result_json);
    const { action_type, thread_id, project_id } = action;
    const status = action.status || "unknown";
    const next = status === "running" ? "poll_thread_compaction" : status === "partial_success" ? "inspect_hook_diagnostics"
      : status === "completed" ? "read_thread_status" : "inspect_diagnostics";
    const response: Payload = {
      ok: true, actionId: action.action_id, actionType: action_type, threadId: thread_id, projectId: project_id,
      status, createdAt: action.created_at, updatedAt: action.updated_at, completedAt: action.completed_at,
      lastError: action.last_error, appServerGeneration: action.app_server_generation, observedEventId: action.observed_event_id,
      targetTurnId: action.target_turn_id, threadState: result.threadState ?? this.thread_lifecycle_state({ thread_id, project_id }),
      nextRecommendedAction: next, recommendedPollAfterSeconds: status === "running" ? 5 : 0,
      pollRecommended: !terminal.has(status),
    };
    if (result.appServerResult != null) response.appServerResult = strip_raw_paths(redact_payload(result.appServerResult));
    if (include_events) {
      response.events = this.lifecycle_events(action, 50)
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
    const bound = this.ctx.config.bound_projects !== null;
    if (bound) this.require_command_binding(args, context.projectId);
    this.assert_thread_lifecycle_safe(thread_id);
    const { storage } = this.ctx;
    const action_id = new_id("tla_");
    const created_at = now_iso();
    const request = { thread_id, project_id, timeout_seconds, ...(!compact && { refresh_catalog }), ...(bound && { cwd: context.projectPath }) };
    storage.create_thread_lifecycle_action({
      action_id, action_type, thread_id, project_id: context.projectId, status: "starting",
      created_at, updated_at: created_at, request_json: canonical_json(request, true),
    });
    const signal = args[command_signal];
    let appServerResult: Payload;
    try {
      const client = await this.ctx.app();
      signal?.throwIfAborted();
      if (bound) this.ctx.catalog.require_bound_thread(thread_id, context.projectId, context.projectPath);
      if (compact) {
        if (context.projectPath) await client.thread_resume(thread_id, context.projectPath, Math.min(timeout_seconds, 60));
        signal?.throwIfAborted();
        if (bound) this.ctx.catalog.require_bound_thread(thread_id, context.projectId, context.projectPath);
        appServerResult = await client.thread_compact_start(thread_id, timeout_seconds);
      } else {
        appServerResult = action_type === "archive"
          ? await client.thread_archive(thread_id, timeout_seconds)
          : await client.thread_unarchive(thread_id, timeout_seconds);
      }
    } catch (error) {
      const now = now_iso();
      storage.update_thread_lifecycle_action(action_id, {
        status: "failed", updated_at: now, completed_at: now, last_error: redact_text(error instanceof Error ? error.message : error),
        app_server_generation: this.ctx.app_server?.process_generation ?? null,
      });
      throw error;
    }
    const now = now_iso();
    const threadState = this.thread_lifecycle_state({ thread_id, project_id: context.projectId, expected_archived });
    storage.update_thread_lifecycle_action(action_id, {
      status: compact ? "running" : "completed", updated_at: now, completed_at: compact ? null : now,
      result_json: JSON.stringify({ appServerResult, threadState }), last_error: null,
      app_server_generation: appServerResult._processGeneration || this.ctx.app_server?.process_generation,
    });
    // Record the acknowledgement before the optional history refresh.
    if (!compact && refresh_catalog) this.ctx.catalog.try_refresh();
    return this.thread_lifecycle_action_to_tool(storage.get_thread_lifecycle_action(action_id)!);
  }

  codex_archive_thread(args: Payload): Promise<Payload> { return this.run_thread_lifecycle_action("archive", args); }
  codex_unarchive_thread(args: Payload): Promise<Payload> { return this.run_thread_lifecycle_action("unarchive", args); }
  codex_start_thread_compaction(args: Payload): Promise<Payload> { return this.run_thread_lifecycle_action("compact", args); }

  private reconcile_thread_compaction_action(action: Payload): Payload {
    if (action.action_type !== "compact" || action.status !== "running") return action;
    const { storage, app_server } = this.ctx;
    const events = this.lifecycle_events(action, 500);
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
    const generation = action.app_server_generation;
    // A closed pipe or missing heartbeat is not an exit. Allow the owner's
    // final stdout frames to drain before concluding no completion was seen.
    if (app_server && generation && app_server.process_generation === generation
      && (!app_server.process || app_server.process.stdout.destroyed) && app_server.status_snapshot().lastExit) {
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
    if (this.ctx.config.bound_projects !== null) {
      // Legacy actions stored no root. Resolve their receipt as of the
      // action, rather than attributing them to a later turn on this thread.
      const cwd = json_loads_dict(action.request_json).cwd ?? this.ctx.storage.get(
        "SELECT project_path FROM tracked_turns WHERE thread_id = ? AND project_id = ? AND started_at <= ? ORDER BY started_at DESC LIMIT 1",
        [action.thread_id, action.project_id, action.created_at],
      )?.project_path;
      this.ctx.catalog.require_recorded_project(action.project_id, cwd);
      this.ctx.catalog.require_bound_thread(action.thread_id, action.project_id, cwd);
    }
    return this.thread_lifecycle_action_to_tool(this.reconcile_thread_compaction_action(action), !!args.include_events);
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
