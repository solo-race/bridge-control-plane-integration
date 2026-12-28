import {
  bounded_int, bounded_optional_text, isObject, json_loads_dict, new_id, now_iso, optional_bounded_int,
  optional_string, required_string, safe_codex_timestamp, truncate_text, type Payload,
} from "./common.js";
import { redact_text } from "./diagnostics.js";
import { invalid_argument, project_not_found, send_failed } from "./errors.js";
import type { Project } from "./models.js";
import { operation_request_from_row, plan_row_to_tool } from "./operation_payloads.js";
import { turn_unavailable } from "./operation_service_turns.js";
import { classify_plan_artifact, classify_plan_text, plan_candidate_payload, plan_hash_for_text } from "./plan_quality.js";
import { normalize_public_status_payload } from "./status_assembler.js";
import {
  DEFAULT_TOOL_START_TIMEOUT_SECONDS, GOAL_COMPLETION_ACTIONS, report_for_status, runtime_policy_public_fields,
  stored_final_report_json,
} from "./tool_inputs.js";
import type { ToolService } from "./tools.js";
import {
  derive_workflow_phase, extract_thread_goal, is_goal_unsupported_error, min_staleness, next_workflow_action,
  operation_failed, thread_goal_hash, thread_goal_json, workflow_event_to_tool, workflow_goal_from_json,
  workflow_goal_hash, workflow_poll_seconds,
} from "./workflow_payloads.js";

interface GoalEvent { event_type: string; message: string; details: Payload }
interface ObservationOptions {
  project: Project | null;
  thread_id: string | null;
  official_plan_turn_id: string | null;
  expected_execution_turn_id: string | null;
  latest_plan: Payload | null;
  thread_refresh: Payload;
  message_max_chars: number;
}
interface Limits { last_messages: number; message_max_chars: number }
export interface WorkflowStatusOptions extends Limits {
  include_events: boolean;
  read_only?: boolean;
}

// Match get_latest_plan_for_turn: completed items first, then completion
// time, breaking ties by insertion order. Late previews are not replacements.
function newer_plan(row: Payload, previous?: Payload): boolean {
  if (!previous) return true;
  if ((row.status === "completed") !== (previous.status === "completed")) return row.status === "completed";
  const time = (item: Payload) => item.completed_at ?? item.updated_at ?? item.created_at ?? "";
  return time(row) >= time(previous);
}

export function workflow_operation_queue_state(operation: Payload | null): Payload {
  if (!operation) return { available: false };
  const queue = isObject(operation.queueState) ? operation.queueState : {};
  return {
    available: !!Object.keys(queue).length, operationId: operation.operationId || operation.operation_id || null,
    operationStatus: operation.status ?? null, queueStatus: queue.queueStatus ?? null,
    queuedReason: queue.queuedReason ?? null, workerId: queue.workerId ?? null,
    slotState: operation.slotState ?? null, resourceLockState: operation.resourceLockState ?? null,
  };
}

export function workflow_action_with_queue_pressure(action: string, queue: Payload): string {
  if (!queue.available || queue.queueStatus !== "queued") return action;
  if (["resource_lock_conflict", "write_project_slot_limit"].includes(queue.queuedReason)) return "wait_for_resource_lock";
  if (["global_slot_limit", "project_slot_limit", "agent_slot_limit", "thread_slot_limit", "waiting_for_worker",
    "app_server_backpressure", "worker_unavailable"].includes(queue.queuedReason)) return "wait_for_worker_slot";
  return action;
}
export class WorkflowService {
  constructor(readonly ctx: ToolService) {}

  private require_workflow(workflow_id: string): Payload {
    const workflow = this.ctx.storage.get_workflow(workflow_id);
    if (!workflow) throw invalid_argument("Codex workflow was not found.", { workflow_id });
    return workflow;
  }

  // Workflow IDs and idempotency keys locate state, not repository grants.
  // A project ID can be removed or rebound while its SQLite rows remain.
  require_binding(workflow: Payload): Project | null {
    const { config, catalog, storage } = this.ctx;
    if (config.bound_projects === null) return null;
    const project = catalog.require_bound_project(workflow.project_id);
    const turnIds = new Set([workflow.plan_turn_id, workflow.execution_turn_id, workflow.review_turn_id]);
    const ids = [workflow.plan_operation_id, workflow.execution_operation_id, workflow.review_operation_id, workflow.current_operation_id];
    for (const id of new Set(ids.filter(Boolean))) {
      const operation = storage.get_operation(id);
      if (!operation || operation.project_id !== project.project_id) throw invalid_argument("Workflow operation does not match its project.");
      catalog.require_recorded_project(operation.project_id, operation.cwd);
      if (operation.turn_id) turnIds.add(operation.turn_id);
    }
    if (workflow.thread_id) catalog.require_bound_thread(workflow.thread_id, project.project_id, project.path);
    // A newer turn can legitimately change a thread's project. It cannot
    // authorize artifacts from an earlier or unrecorded attempt.
    for (const id of turnIds) {
      if (!id) continue;
      const turn = storage.get_tracked_turn(id);
      if (!turn || turn.project_id !== project.project_id || (workflow.thread_id && turn.thread_id !== workflow.thread_id)) {
        throw invalid_argument("Workflow turn does not match its project.");
      }
      catalog.require_recorded_project(turn.project_id, turn.project_path);
    }
    return project;
  }

  async codex_start_plan_workflow(args: Payload): Promise<Payload> {
    const { storage, catalog, operations } = this.ctx;
    const client_request_id = optional_string(args.client_request_id);
    const statusOptions = {
      last_messages: 10, message_max_chars: bounded_int(args.first_message_max_chars ?? 8000, 500, 200000), include_events: true,
    };
    const replay = (workflow: Payload) => ({
      ...this.workflow_status_payload(workflow, statusOptions), idempotent: true, idempotencyScope: "start",
    });
    const existing = client_request_id && storage.get_workflow_by_client_request_id(client_request_id);
    if (existing) return replay(existing);

    const requestedProjectId = required_string(args, "project_id");
    const project = catalog.get_project(requestedProjectId);
    if (!project) throw project_not_found(requestedProjectId);
    const { project_id } = project;
    const goal_objective = bounded_optional_text(args.goal, "goal", 20000);
    const goal_token_budget = optional_bounded_int(args.goal_token_budget, 1, 10000000, "goal_token_budget");
    const goal_completion_action = optional_string(args.goal_completion_action) || "clear";
    if (!GOAL_COMPLETION_ACTIONS.has(goal_completion_action)) {
      throw invalid_argument("Unsupported goal_completion_action.", { goal_completion_action });
    }
    const goal_completion_objective = bounded_optional_text(args.goal_completion_objective, "goal_completion_objective", 20000);
    const workflow_id = new_id("wf_");
    const operationArgs: Payload = {
      operation_type: "start_chat", project_id, workflow_id, message: required_string(args, "message"),
      title: optional_string(args.title), cwd: optional_string(args.cwd), model: optional_string(args.model),
      sandbox: args.sandbox ?? null, approval_policy: args.approval_policy ?? null, collaboration_mode: "plan",
      client_request_id: "workflow:" + workflow_id + ":plan",
      timeout_seconds: args.timeout_seconds ?? DEFAULT_TOOL_START_TIMEOUT_SECONDS,
      first_message_max_chars: args.first_message_max_chars ?? 8000,
    };
    if (args._skip_prompt_dedup) operationArgs._skip_prompt_dedup = true;
    if (args._prompt_dedup_basis) operationArgs._prompt_dedup_basis = args._prompt_dedup_basis;
    const queued = storage.transaction(() => {
      const other = client_request_id && storage.get_workflow_by_client_request_id(client_request_id);
      if (other) return { other };
      const start = operations.codex_submit_task(operationArgs);
      const plan_operation_id = optional_string(start.operationId);
      if (!plan_operation_id) throw send_failed("Plan workflow start did not create a durable plan operation.");
      const now = now_iso();
      storage.create_workflow({
        workflow_id, workflow_kind: "plan_then_execute", client_request_id, current_operation_id: plan_operation_id,
        plan_operation_id, project_id, thread_id: optional_string(start.threadId) || "",
        plan_turn_id: optional_string(start.turnId) || "", goal_objective, goal_token_budget,
        goal_completion_action, goal_completion_objective,
        goal_sync_state: goal_objective ? "pending_thread" : "not_configured",
        goal_managed_hash: workflow_goal_hash(goal_objective, goal_token_budget),
        phase: "planning", status: "planning", created_at: now, updated_at: now,
        app_server_generation: start.appServerGeneration,
        metadata_json: JSON.stringify({
          title: args.title ?? null, startClientRequestId: client_request_id, requestedProjectId,
          goalConfigured: !!goal_objective, runtimePolicy: start.runtimePolicy ?? null,
        }),
      });
      storage.record_workflow_event(workflow_id, {
        event_type: "workflow_started", message: "Plan workflow queued.",
        details: { planOperationId: plan_operation_id, goalConfigured: !!goal_objective }, created_at: now,
      });
      return { start };
    });
    if (queued.other) return replay(queued.other);
    return {
      ...this.workflow_status_payload(this.require_workflow(workflow_id), statusOptions),
      startOperation: queued.start, idempotent: false,
    };
  }

  codex_get_workflow_status(args: Payload): Payload {
    const workflow = this.require_workflow(required_string(args, "workflow_id"));
    return this.workflow_status_payload(workflow, {
      last_messages: bounded_int(args.last_messages ?? 10, 1, 50),
      message_max_chars: bounded_int(args.message_max_chars ?? 8000, 500, 200000),
      include_events: !!(args.include_events ?? true), read_only: !args.refresh_live,
    });
  }

  async codex_get_workflow_status_async(args: Payload): Promise<Payload> {
    const result = this.codex_get_workflow_status(args);
    if (result.workflowKind === "code_review" || !args.refresh_live_goal) {
      if (isObject(result.threadGoal)) result.threadGoal.liveRefreshPerformed = false;
      return result;
    }
    const synced = await this.sync_workflow_goal_for_status(result.workflowId, { phase: result.phase });
    if (synced) {
      result.threadGoal = { ...this.workflow_goal_status(synced), liveRefreshPerformed: true };
      if (args.include_events ?? true) result.events = this.ctx.storage.list_workflow_events(result.workflowId, 20).map(workflow_event_to_tool);
    }
    return result;
  }

  async sync_workflow_goal_for_status(workflow_id: string, { phase }: { phase: string }): Promise<Payload | null> {
    const { storage } = this.ctx;
    const workflow = storage.get_workflow(workflow_id);
    if (!workflow) return null;
    this.require_binding(workflow);
    const thread_id = optional_string(workflow.thread_id);
    const objective = optional_string(workflow.goal_objective);
    if (!thread_id) {
      if (objective && workflow.goal_sync_state !== "pending_thread") {
        return this.update_workflow_goal_state(workflow, { goal_sync_state: "pending_thread", goal_last_error: null });
      }
      return workflow;
    }
    if (!objective) return this.observe_unmanaged_workflow_goal(workflow, thread_id);
    if (phase === "completed" || workflow.phase === "completed") {
      return this.sync_completed_workflow_goal(workflow, thread_id, objective);
    }
    return this.sync_active_workflow_goal(workflow, thread_id, objective);
  }

  private async observe_unmanaged_workflow_goal(workflow: Payload, thread_id: string): Promise<Payload> {
    const client = this.ctx.app_server;
    // Observing an unmanaged goal may not start an app server.
    if (!client?.running) return workflow;
    let result: Payload;
    try {
      result = await client.thread_goal_get(thread_id, 2);
    } catch (error) {
      return this.mark_workflow_goal_error(workflow, error, "observe");
    }
    return this.save_goal(workflow, result, extract_thread_goal(result) ? "observed" : "not_configured");
  }

  private async sync_active_workflow_goal(workflow: Payload, thread_id: string, objective: string): Promise<Payload> {
    const state = workflow.goal_sync_state || "not_configured";
    if (state === "external_override") return workflow;
    const token_budget = optional_bounded_int(workflow.goal_token_budget, 1, 10000000, "goal_token_budget");
    const managedHash = optional_string(workflow.goal_managed_hash) || workflow_goal_hash(objective, token_budget);
    const details = { threadId: thread_id, tokenBudget: token_budget };
    const observed = (result: Payload) => this.save_goal(workflow, result, "active", {}, {
      event_type: "goal_set_observed", message: "Codex thread goal already matches MCP managed goal.", details,
    });
    // A lost reply may hide a successful set. Observe before attempting a
    // second mutation, and never replace a goal changed outside this workflow.
    if (state === "error") {
      const stored = workflow_goal_from_json(workflow.goal_app_server_json);
      if (stored && thread_goal_hash(stored) === managedHash) {
        return observed({ goal: stored, _processGeneration: workflow.app_server_generation });
      }
    }
    const client = await this.ctx.app();
    if (state === "error" || state === "active") {
      let result: Payload | null = null;
      try {
        result = await client.thread_goal_get(thread_id, 2);
      } catch (error) {
        if (state === "active") return this.mark_workflow_goal_error(workflow, error, "read");
      }
      if (result) {
        const currentHash = thread_goal_hash(extract_thread_goal(result));
        if (currentHash && currentHash !== managedHash) {
          return this.save_goal(workflow, result, "external_override", {}, {
            event_type: "goal_external_override", message: "Codex thread goal changed outside MCP management.",
            details: { threadId: thread_id },
          });
        }
        if (state === "active") return this.save_goal(workflow, result, "active");
        if (currentHash && currentHash === managedHash) return observed(result);
      }
    }
    let result: Payload;
    try {
      result = await client.thread_goal_set(thread_id, { objective, status: "active", token_budget, timeout_seconds: 5 });
    } catch (error) {
      return this.mark_workflow_goal_error(workflow, error, "set");
    }
    return this.save_goal(workflow, result, "active", { goal_cleared_at: null, goal_managed_hash: managedHash }, {
      event_type: "goal_set", message: "Codex thread goal set for workflow.", details,
    });
  }

  private async sync_completed_workflow_goal(workflow: Payload, thread_id: string, objective: string): Promise<Payload> {
    if (!["active", "observed"].includes(workflow.goal_sync_state)) return workflow;
    const action = GOAL_COMPLETION_ACTIONS.has(workflow.goal_completion_action) ? workflow.goal_completion_action : "clear";
    const token_budget = optional_bounded_int(workflow.goal_token_budget, 1, 10000000, "goal_token_budget");
    const managedHash = optional_string(workflow.goal_managed_hash) || workflow_goal_hash(objective, token_budget);
    const client = await this.ctx.app();
    let result: Payload;
    try {
      result = await client.thread_goal_get(thread_id, 2);
    } catch (error) {
      return this.mark_workflow_goal_error(workflow, error, "read");
    }
    const current = extract_thread_goal(result);
    if (!current) return this.save_goal(workflow, result, "cleared", { goal_cleared_at: now_iso() });
    const currentHash = thread_goal_hash(current);
    if (currentHash && currentHash !== managedHash) {
      return this.save_goal(workflow, result, "external_override", {}, {
        event_type: "goal_external_override",
        message: "Codex thread goal changed outside MCP management; completion action skipped.",
        details: { threadId: thread_id, completionAction: action },
      });
    }
    if (action === "leave") {
      return this.save_goal(workflow, result, "left", {}, {
        event_type: "goal_left", message: "Codex thread goal left unchanged after workflow completion.",
        details: { threadId: thread_id },
      });
    }
    if (action === "set_complete") {
      const completion = optional_string(workflow.goal_completion_objective) || objective;
      try {
        result = await client.thread_goal_set(thread_id, { objective: completion, status: "complete", token_budget, timeout_seconds: 5 });
      } catch (error) {
        return this.mark_workflow_goal_error(workflow, error, "set_complete");
      }
      return this.save_goal(workflow, result, "complete", { goal_managed_hash: workflow_goal_hash(completion, token_budget) }, {
        event_type: "goal_completed", message: "Codex thread goal marked complete after workflow completion.",
        details: { threadId: thread_id },
      });
    }
    try {
      result = await client.thread_goal_clear(thread_id, 5);
    } catch (error) {
      return this.mark_workflow_goal_error(workflow, error, "clear");
    }
    return this.save_goal(workflow, result, "cleared", { goal_cleared_at: now_iso(), goal_app_server_json: null }, {
      event_type: "goal_cleared", message: "Codex thread goal cleared after workflow completion.",
      details: { threadId: thread_id, cleared: !!(result.cleared ?? true) },
    });
  }

  private mark_workflow_goal_error(workflow: Payload, error: unknown, action: string): Payload {
    const state = is_goal_unsupported_error(error) ? "unsupported" : "error";
    return this.update_workflow_goal_state(workflow, {
      goal_sync_state: state, goal_last_error: redact_text(error instanceof Error ? error.message : String(error), { max_chars: 500 }),
    }, {
      event_type: state === "unsupported" ? "goal_sync_unsupported" : "goal_sync_failed",
      message: action === "observe" ? "Codex thread goal could not be read." : "Codex thread goal " + action + " failed.",
      details: action === "observe" ? { threadId: workflow.thread_id, state } : { action, state },
    });
  }

  private save_goal(workflow: Payload, result: Payload, state: string, fields: Payload = {}, event?: GoalEvent): Payload {
    return this.update_workflow_goal_state(workflow, {
      goal_sync_state: state, goal_app_server_json: thread_goal_json(extract_thread_goal(result)),
      goal_last_error: null, goal_last_synced_at: now_iso(),
      app_server_generation: result._processGeneration ?? this.ctx.app_server?.process_generation ?? null, ...fields,
    }, event);
  }

  private update_workflow_goal_state(workflow: Payload, fields: Payload, event?: GoalEvent): Payload {
    const { storage } = this.ctx;
    const now = now_iso();
    storage.transaction(() => {
      storage.update_workflow(workflow.workflow_id, { ...fields, updated_at: now });
      if (event) storage.record_workflow_event(workflow.workflow_id, { ...event, created_at: now });
    });
    return storage.get_workflow(workflow.workflow_id) ?? workflow;
  }

  workflow_goal_status(workflow: Payload): Payload {
    const objective = optional_string(workflow.goal_objective);
    const syncState = workflow.goal_sync_state || (objective ? "pending_thread" : "not_configured");
    return {
      configured: !!objective,
      managed: !!objective && ["pending_thread", "active", "complete", "cleared", "left"].includes(syncState),
      syncState, completionAction: workflow.goal_completion_action || "clear",
      desiredObjective: objective ? redact_text(objective, { max_chars: 1000 }) : null,
      tokenBudget: workflow.goal_token_budget ?? null, currentGoal: workflow_goal_from_json(workflow.goal_app_server_json),
      lastSyncedAt: workflow.goal_last_synced_at ?? null, clearedAt: workflow.goal_cleared_at ?? null,
      lastError: workflow.goal_last_error ?? null, available: syncState !== "unsupported",
    };
  }

  codex_adopt_workflow_plan(args: Payload): Payload {
    const { storage } = this.ctx;
    const workflow_id = required_string(args, "workflow_id");
    const candidate_turn_id = required_string(args, "candidate_turn_id");
    const candidate_plan_hash = required_string(args, "candidate_plan_hash");
    const message_max_chars = bounded_int(args.message_max_chars ?? 8000, 500, 200000);
    const workflow = this.require_workflow(workflow_id);
    this.require_binding(workflow);
    if ((workflow.workflow_kind || "plan_then_execute") !== "plan_then_execute") {
      throw invalid_argument("Only plan_then_execute workflows can adopt a plan.", { workflow_id });
    }
    if (workflow.execution_operation_id || workflow.execution_turn_id) {
      throw invalid_argument("Workflow execution already started; plan adoption is no longer allowed.", { workflow_id });
    }
    const thread_id = optional_string(workflow.thread_id);
    this.refresh_workflow_thread_tracking(workflow, { thread_id });
    const { idempotent, adoptedPlan } = storage.transaction(() => {
      const current = this.require_workflow(workflow_id);
      if (current.execution_operation_id || current.execution_turn_id) {
        throw invalid_argument("Workflow execution already started; plan adoption is no longer allowed.", { workflow_id });
      }
      this.require_binding({ ...current, plan_turn_id: candidate_turn_id });
      // Approval executes the latest completed item. Never accept the hash
      // of an older item and then silently select a different plan.
      const matching = storage.get_latest_plan_for_turn(candidate_turn_id);
      if (!matching || plan_hash_for_text(matching.text) !== candidate_plan_hash) {
        throw invalid_argument("Candidate plan was not found for this workflow thread.", {
          workflow_id, candidate_turn_id, candidate_plan_hash,
        });
      }
      if (!thread_id || current.thread_id !== thread_id || matching.thread_id !== thread_id) {
        throw invalid_argument("Candidate plan belongs to a different thread.", {
          workflow_id, workflow_thread_id: thread_id, candidate_thread_id: matching.thread_id,
        });
      }
      const quality = classify_plan_artifact(matching.text, matching.payload_json);
      if (matching.status !== "completed" || quality !== "valid_plan" || operation_failed(storage.get_tracked_turn(candidate_turn_id))) {
        throw invalid_argument("Candidate plan is not a valid proposed_plan artifact.", {
          workflow_id, candidate_turn_id, planQuality: quality,
        });
      }
      const idempotent = current.plan_turn_id === candidate_turn_id && current.latest_plan_hash === candidate_plan_hash;
      if (!idempotent) {
        const now = now_iso();
        storage.update_workflow(workflow_id, {
          plan_turn_id: candidate_turn_id, latest_plan_item_id: String(matching.item_id || matching.id || ""),
          latest_plan_hash: candidate_plan_hash, phase: "plan_ready", status: "plan_ready", last_error: null,
          completed_at: null, updated_at: now,
        });
        storage.record_workflow_event(workflow_id, {
          event_type: "workflow_plan_adopted", message: "Workflow plan adopted from a newer candidate turn.",
          details: {
            candidateTurnId: candidate_turn_id, candidatePlanHash: candidate_plan_hash,
            clientRequestId: optional_string(args.client_request_id), adoptionNote: optional_string(args.adoption_note),
          },
          created_at: now,
        });
      }
      return { idempotent, adoptedPlan: { turnId: candidate_turn_id, planHash: candidate_plan_hash, itemId: matching.item_id, quality } };
    });
    return {
      ...this.workflow_status_payload(this.require_workflow(workflow_id), { last_messages: 10, message_max_chars, include_events: true }),
      idempotent, idempotencyScope: "adopt_plan", adoptedPlan,
    };
  }

  codex_approve_plan(args: Payload): Payload {
    const { storage, operations } = this.ctx;
    const workflow_id = required_string(args, "workflow_id");
    const options = {
      last_messages: 10, message_max_chars: bounded_int(args.first_message_max_chars ?? 8000, 500, 200000), include_events: true,
    };
    // Serialize the approval decision with the operation link. Concurrent
    // callers, even with different request IDs, cannot enqueue two executions.
    const approval = storage.transaction(() => {
      const initial = this.require_workflow(workflow_id);
      this.require_binding(initial);
      const workflow = this.sync_workflow_state(initial);
      const existingOperationId = optional_string(workflow.execution_operation_id);
      if (existingOperationId || optional_string(workflow.execution_turn_id)) {
        const operation = existingOperationId && storage.get_operation(existingOperationId);
        if (operation) operations.schedule_operation_if_needed(operation);
        return null;
      }
      const plan_turn_id = optional_string(workflow.plan_turn_id);
      const plan = plan_turn_id ? storage.get_latest_plan_for_turn(plan_turn_id) : null;
      const text = optional_string(plan?.text);
      if (!plan || plan.status !== "completed" || !text || plan.thread_id !== workflow.thread_id) {
        throw invalid_argument("Workflow has no completed Plan Mode plan item yet.", { workflow_id, plan_turn_id });
      }
      const turn = storage.get_tracked_turn(plan.turn_id);
      const planning = workflow.plan_operation_id ? storage.get_operation(workflow.plan_operation_id) : null;
      if ((turn && turn.thread_id !== workflow.thread_id) || operation_failed(turn)
        || (planning?.turn_id === plan_turn_id && operation_failed(planning))) {
        throw invalid_argument("Workflow plan did not settle successfully.", { workflow_id, plan_turn_id });
      }
      const planQuality = classify_plan_artifact(text, plan.payload_json);
      if (planQuality !== "valid_plan") {
        throw invalid_argument("Workflow latest plan is not a valid proposed_plan artifact; review or adopt a valid candidate plan first.", {
          workflow_id, plan_turn_id, planQuality,
        });
      }
      const planHash = plan_hash_for_text(text);
      const clientRequestId = optional_string(args.client_request_id) || optional_string(workflow.execution_client_request_id)
        || "workflow:" + workflow_id + ":execute";
      const previous = storage.get_operation_by_client_request_id(clientRequestId);
      if (previous && (previous.workflow_id !== workflow_id || previous.project_id !== workflow.project_id
        || previous.thread_id !== workflow.thread_id
        || (operation_request_from_row(previous).original_operation_type || previous.operation_type) !== "execute_plan")) {
        throw invalid_argument("This client request ID belongs to a different workflow operation.");
      }
      const operation = operations.codex_submit_task({
        operation_type: "execute_plan", workflow_id, message: String(args.message || "Implement the plan."),
        client_request_id: clientRequestId, approval_policy: args.approval_policy ?? null, sandbox: args.sandbox ?? null,
        timeout_seconds: args.timeout_seconds ?? DEFAULT_TOOL_START_TIMEOUT_SECONDS,
        first_message_max_chars: args.first_message_max_chars ?? 8000, output_schema: args.output_schema ?? null,
      });
      const operationId = optional_string(operation.operationId);
      if (!operationId) throw send_failed("Plan approval did not create a durable execution operation.");
      const now = now_iso();
      storage.update_workflow(workflow_id, {
        execution_client_request_id: clientRequestId, execution_operation_id: operationId, current_operation_id: operationId,
        latest_plan_item_id: String(plan.item_id || plan.id || ""), latest_plan_hash: planHash,
        phase: "executing", status: "executing", last_error: null, updated_at: now,
      });
      storage.record_workflow_event(workflow_id, {
        event_type: "plan_approved", message: "Plan approved and execution operation queued.",
        details: { executionOperationId: operationId, latestPlanHash: planHash }, created_at: now,
      });
      return operation;
    });
    const status = this.workflow_status_payload(this.require_workflow(workflow_id), { ...options, read_only: !approval });
    return approval ? { ...status, approveOperation: approval, idempotent: false }
      : { ...status, idempotent: true, idempotencyScope: "approve" };
  }

  workflow_status_payload(workflow: Payload, options: WorkflowStatusOptions): Payload {
    const project = this.require_binding(workflow);
    const { storage, operations, lifecycle } = this.ctx;
    const { last_messages, message_max_chars, include_events, read_only = false } = options;
    const { workflow_id, project_id } = workflow;
    const workflow_kind = optional_string(workflow.workflow_kind) || "plan_then_execute";
    if (workflow_kind === "code_review") return this.ctx.reviews.review_workflow_status_payload(workflow, options);
    if (!read_only) workflow = this.sync_workflow_state(workflow);

    const metadata = json_loads_dict(workflow.metadata_json);
    const plan_operation_id = optional_string(workflow.plan_operation_id);
    const execution_operation_id = optional_string(workflow.execution_operation_id);
    const current_operation_id = optional_string(workflow.current_operation_id);
    const planRow = plan_operation_id ? storage.get_operation(plan_operation_id) : null;
    const executionRow = execution_operation_id ? storage.get_operation(execution_operation_id) : null;
    const thread_id = optional_string(workflow.thread_id) || optional_string(executionRow?.thread_id) || optional_string(planRow?.thread_id);
    const thread_refresh = read_only ? { imported: false, reason: "passive_polling" }
      : this.refresh_workflow_thread_tracking(workflow, { thread_id });
    const plan_turn_id = optional_string(workflow.plan_turn_id) || optional_string(planRow?.turn_id);
    const execution_turn_id = optional_string(workflow.execution_turn_id) || optional_string(executionRow?.turn_id);
    const limits = { last_messages, message_max_chars };
    const plan_operation = planRow ? operations.operation_status_payload(planRow, limits) : null;
    const execution_operation = executionRow ? operations.operation_status_payload(executionRow, limits) : null;
    const plan_turn = plan_turn_id ? this.turn_status_or_none(plan_turn_id, thread_id, limits) : null;
    const execution_turn = execution_turn_id ? this.turn_status_or_none(execution_turn_id, thread_id, limits) : null;

    const readPlans = () => plan_turn_id && thread_id ? storage.get_tracked_turn_plans(plan_turn_id, thread_id) : [];
    let planRows = readPlans();
    if (!read_only && plan_turn_id && !planRows.length && !operation_failed(plan_operation) && plan_turn?.status === "completed") {
      this.capture_fallback_plan(plan_turn_id, thread_id, plan_turn);
      planRows = readPlans();
    }
    const plans = planRows.map(row => plan_row_to_tool(row, message_max_chars));
    const latestIndex = planRows.reduce((index, row, i) => newer_plan(row, planRows[index]) ? i : index, -1);
    const latest_plan = plans[latestIndex] ?? null;
    const planUpdates: Payload = {};
    if (plan_operation) delete plan_operation.finalReport;
    if (latest_plan) {
      const itemId = optional_string(latest_plan.itemId) || optional_string(latest_plan.item_id);
      // Display budgets must not change the identity of an approved plan.
      const hash = plan_hash_for_text(planRows[latestIndex].text);
      if (hash && hash !== workflow.latest_plan_hash) planUpdates.latest_plan_hash = hash;
      if (itemId && itemId !== workflow.latest_plan_item_id) planUpdates.latest_plan_item_id = itemId;
      if (plan_operation) plan_operation.planArtifactSummary = {
        itemId, turnId: latest_plan.turnId || latest_plan.turn_id, planHash: hash,
        quality: latest_plan.planQuality || latest_plan.quality,
        text: truncate_text(latest_plan.markdown || latest_plan.text, Math.min(message_max_chars, 4000))[0],
      };
    }
    const observation = this.workflow_observation({
      project, thread_id, official_plan_turn_id: plan_turn_id, expected_execution_turn_id: execution_turn_id,
      latest_plan, thread_refresh, message_max_chars,
    });
    if (!read_only && Object.keys(planUpdates).length) {
      storage.update_workflow(workflow_id, { ...planUpdates, updated_at: now_iso() });
      workflow = this.require_workflow(workflow_id);
    }

    const pending_interactions = thread_id
      ? lifecycle.pending_interactions_for_context({ thread_id, turn_id: null, status: "pending", limit: 20 }) : [];
    let [phase, status, lastError] = derive_workflow_phase(workflow, {
      plan_turn, execution_turn, latest_plan, pending_interactions, plan_operation, execution_operation,
    });
    const report = phase === "completed"
      ? this.settled_workflow_report(workflow, execution_turn, { message_max_chars, read_only }) : null;
    if (report) workflow = this.require_workflow(workflow_id);
    if (observation.recoverableCandidateFound && !execution_turn_id && !execution_operation_id
      && ["failed", "plan_ready", "plan_needs_review", "orphaned_after_app_server_exit"].includes(phase)) {
      phase = status = "plan_candidate_found";
      lastError = null;
    }

    let completed_at = workflow.completed_at;
    let timestampSource = completed_at ? "workflow_row" : null;
    if (!completed_at && ["completed", "failed", "orphaned_after_app_server_exit"].includes(phase)) {
      completed_at = [execution_operation, plan_operation, execution_turn, plan_turn]
        .map(item => optional_string(item?.completedAt)).find(Boolean) || null;
      timestampSource = completed_at ? "operation_or_turn_fallback" : "missing";
    }
    const generation = this.ctx.app_server?.process_generation ?? workflow.app_server_generation;
    if (!read_only && (phase !== workflow.phase || status !== workflow.status || lastError !== workflow.last_error)) {
      const now = now_iso();
      storage.update_workflow(workflow_id, {
        phase, status, last_error: lastError, updated_at: now, completed_at,
        current_operation_id: ["executing", "completed"].includes(phase) && execution_operation_id || current_operation_id,
        app_server_generation: generation,
      });
      storage.record_workflow_event(workflow_id, {
        event_type: "workflow_status_changed", message: "Workflow moved to " + phase + ".",
        details: { phase, status, lastError }, created_at: now,
      });
      workflow = this.require_workflow(workflow_id);
    }

    const sources = [plan_turn?.source, execution_turn?.source];
    const source = sources.includes("live") ? "live"
      : sources.some(s => s === "kb_history" || s === "app_server+kb_history") ? "kb_history" : "storage";
    const stalenessSeconds = min_staleness([
      workflow.updated_at, plan_turn?.updatedAt || plan_turn?.updated_at, execution_turn?.updatedAt || execution_turn?.updated_at,
      latest_plan?.updatedAt, plan_operation?.updatedAt, execution_operation?.updatedAt,
    ]);
    const policy = isObject(metadata.runtimePolicy) ? metadata.runtimePolicy : plan_operation?.runtimePolicy;
    const [completedAt, timestampCorrected] = safe_codex_timestamp(completed_at);
    const queue = workflow_operation_queue_state(execution_operation ?? plan_operation);
    const action = next_workflow_action(phase, { has_report: !!report });
    const recommendedPollAfterSeconds = workflow_poll_seconds(phase);
    const result: Payload = {
      ok: true, workflow_id, workflowId: workflow_id, workflow_kind, workflowKind: workflow_kind,
      project_id, projectId: project_id, thread_id, threadId: thread_id,
      plan_turn_id, planTurnId: plan_turn_id, execution_turn_id, executionTurnId: execution_turn_id,
      current_operation_id, currentOperationId: current_operation_id, plan_operation_id, planOperationId: plan_operation_id,
      execution_operation_id, executionOperationId: execution_operation_id, phase, status, lastError,
      createdAt: workflow.created_at, updatedAt: workflow.updated_at, completedAt, timestampSource,
      workflowTimestampSource: timestampSource, timestampCorrected,
      clientRequestId: workflow.client_request_id, executionClientRequestId: workflow.execution_client_request_id,
      latestPlanItemId: workflow.latest_plan_item_id || planUpdates.latest_plan_item_id || null,
      latestPlanHash: workflow.latest_plan_hash || planUpdates.latest_plan_hash || null,
      latestReportHash: report ? report.hash || execution_operation?.latestReportHash || null : null,
      workflowRetryState: {
        replacesWorkflowId: metadata.replacesWorkflowId ?? null, replacedByWorkflowId: metadata.replacedByWorkflowId ?? null,
        retryOfWorkflowId: metadata.retryOfWorkflowId ?? null, retryReason: metadata.retryReason ?? null,
        retryCreatedAt: metadata.retryCreatedAt ?? null,
      },
      planOperation: plan_operation, executionOperation: execution_operation, workflowOperationQueueState: queue,
      planTurn: plan_turn, executionTurn: execution_turn, plans, latestPlan: latest_plan, workflowObservation: observation,
      finalReport: report?.payload ?? null, threadGoal: this.workflow_goal_status(workflow), pendingInteractions: pending_interactions,
      nextRecommendedAction: workflow_action_with_queue_pressure(action, queue),
      recommendedPollAfterSeconds, pollRecommended: recommendedPollAfterSeconds !== 0,
      appServerGeneration: generation, source, stalenessSeconds, ...runtime_policy_public_fields(policy),
    };
    if (include_events) result.events = storage.list_workflow_events(workflow_id, 20).map(workflow_event_to_tool);
    const surface = "workflow_status";
    return this.ctx.attach_agent_guidance(normalize_public_status_payload(result, { surface }), { surface });
  }

  refresh_workflow_thread_tracking(workflow: Payload, { thread_id }: { thread_id: string | null }): Payload {
    if (!thread_id) return { imported: false, reason: "missing_thread_id" };
    const refresh = ["failed", "plan_ready", "plan_needs_review", "completed", "orphaned_after_app_server_exit", "unknown_after_app_server_exit"];
    if (!refresh.includes(workflow.status) && !refresh.includes(workflow.phase)) return { imported: false, reason: "not_needed" };
    return this.ctx.chats.refresh_thread_tracking_from_transcript(thread_id);
  }

  private workflow_observation({
    project, thread_id, official_plan_turn_id, expected_execution_turn_id, latest_plan, thread_refresh, message_max_chars,
  }: ObservationOptions): Payload {
    if (!thread_id) return {
      available: false, reason: "thread_not_known_yet", candidatePlans: [], candidateReports: [], warnings: [],
    };
    const { storage } = this.ctx;
    const latest = storage.get_latest_tracked_turn_for_thread(thread_id);
    const officialQuality = latest_plan
      ? latest_plan.planQuality || latest_plan.quality || classify_plan_text(latest_plan.markdown || latest_plan.text) : null;
    const candidatePlans: Payload[] = [];
    const latestByTurn = new Map<string, Payload>();
    for (const row of storage.get_thread_plans(thread_id, 100, project)) {
      if (row.status !== "completed" || row.turn_id === official_plan_turn_id) continue;
      if (newer_plan(row, latestByTurn.get(row.turn_id))) latestByTurn.set(row.turn_id, row);
    }
    for (const row of latestByTurn.values()) {
      const turn_id = String(row.turn_id || "");
      const text = String(row.text || "");
      const quality = classify_plan_artifact(text, row.payload_json);
      if (quality !== "valid_plan") continue;
      candidatePlans.push({
        ...plan_candidate_payload({
          turn_id, thread_id, item_id: String(row.item_id || ""), text,
          source: String(json_loads_dict(row.payload_json).source || "storage"),
          created_at: optional_string(row.created_at), updated_at: optional_string(row.updated_at),
          completed_at: optional_string(row.completed_at), max_chars: message_max_chars,
        }),
        quality, planQuality: quality, valid: true, requiresReview: false, isBlocker: false,
      });
    }
    const latestId = optional_string(latest?.turn_id);
    const latestUpdated = optional_string(latest?.updated_at) || optional_string(latest?.completed_at);
    const official = official_plan_turn_id ? storage.get_tracked_turn(official_plan_turn_id) : null;
    const officialUpdated = optional_string(official?.updated_at) || optional_string(official?.completed_at);
    const advanced = !!(latestId && official_plan_turn_id && latestId !== official_plan_turn_id
      && latestId !== expected_execution_turn_id && (!officialUpdated || !latestUpdated || latestUpdated >= officialUpdated));
    const warnings = [];
    if (["blocker", "refusal"].includes(officialQuality)) warnings.push("Official workflow plan turn completed with a blocker/refusal.");
    if (advanced) warnings.push("Thread has newer turn activity after the official workflow plan turn.");
    if (candidatePlans.length) warnings.push("A newer valid plan candidate is available in the same thread.");
    const source = [...new Set([latest?.source, thread_refresh.source].filter(Boolean))].sort().join("+") || "storage";
    return {
      available: true, officialPlanTurnId: official_plan_turn_id, expectedExecutionTurnId: expected_execution_turn_id,
      officialPlanQuality: officialQuality, latestThreadTurnId: latestId, latestThreadStatus: latest?.status ?? null,
      latestThreadUpdatedAt: latestUpdated, threadAdvancedAfterOfficialTurn: advanced, recoverableCandidateFound: !!candidatePlans.length,
      candidatePlans, candidateReports: [], importStatus: thread_refresh, source,
      confidence: candidatePlans.length ? "high" : latest ? "medium" : "low", warnings,
    };
  }

  private sync_workflow_state(workflow: Payload): Payload {
    const { storage, operations } = this.ctx;
    const updates: Payload = {};
    for (const kind of ["plan", "execution"] as const) {
      const operationId = optional_string(workflow[kind + "_operation_id"]);
      const operation = operationId && storage.get_operation(operationId);
      if (!operation) continue;
      operations.schedule_operation_if_needed(operation);
      const thread = optional_string(operation.thread_id);
      const turn = optional_string(operation.turn_id);
      const key = kind + "_turn_id";
      if (thread && thread !== workflow.thread_id) updates.thread_id = thread;
      // A later, explicitly adopted plan is authoritative. Do not overwrite
      // it with the original operation's turn when refreshing the workflow.
      if (turn && turn !== workflow[key] && (kind === "execution" || !workflow[key])) updates[key] = turn;
      if (!workflow.current_operation_id || (kind === "execution" && workflow.current_operation_id !== operationId)) {
        updates.current_operation_id = operationId;
      }
    }
    if (!Object.keys(updates).length) return workflow;
    storage.update_workflow(workflow.workflow_id, { ...updates, updated_at: now_iso() });
    return this.require_workflow(workflow.workflow_id);
  }

  private capture_fallback_plan(turn_id: string, thread_id: string | null, turn: Payload): void {
    // Only the settled assistant output for this turn is a valid fallback.
    // The last message or progress preview may belong to another attempt.
    const { storage } = this.ctx;
    const stored = storage.get_tracked_turn(turn_id);
    if (stored && thread_id && stored.thread_id !== thread_id) return;
    const text = optional_string(stored?.final_message) || optional_string(turn.finalMessage);
    if (!text) return;
    const now = now_iso();
    storage.upsert_tracked_plan_item({
      item_id: turn_id + ":assistant-final-plan", turn_id, thread_id, status: "completed", text,
      created_at: turn.completedAt || now, updated_at: now, completed_at: turn.completedAt || now, sequence: 0,
      payload_json: JSON.stringify({ source: "assistant_final_message_fallback" }),
    });
  }

  settled_workflow_report(workflow: Payload, turn: Payload | null, {
    message_max_chars, read_only, review = false,
  }: { message_max_chars: number; read_only: boolean; review?: boolean }): { payload: Payload; hash: string | null } | null {
    if (turn?.status !== "completed") return null;
    const { storage, operations } = this.ctx;
    const stored = json_loads_dict(workflow.final_report_json);
    const sameAttempt = stored.turnId === turn.turnId && stored.threadId === turn.threadId;
    const text = operations.settled_report_text(turn);
    if (!text) {
      if (!sameAttempt) return null;
      return { payload: report_for_status(stored, { message_max_chars }), hash: workflow.latest_report_hash ?? null };
    }
    const operation = !review && workflow.execution_operation_id && storage.get_operation(workflow.execution_operation_id);
    const request = operation ? operation_request_from_row(operation) : {};
    const [hash, json] = stored_final_report_json({
      final_text: text, thread_id: turn.threadId || (review && workflow.review_thread_id) || workflow.thread_id,
      turn_id: turn.turnId || (review ? workflow.review_turn_id : workflow.execution_turn_id),
      source: turn.source || "storage",
      schema_hash: optional_string(request._output_schema_state?.schemaHash) || optional_string(request.output_schema_hash),
    });
    if (!read_only && (hash !== workflow.latest_report_hash || !sameAttempt)) {
      storage.update_workflow(workflow.workflow_id, { latest_report_hash: hash, final_report_json: json, updated_at: now_iso() });
    }
    return { payload: report_for_status(JSON.parse(json), { message_max_chars }), hash };
  }

  turn_status_or_none(turn_id: string, thread_id: string | null, limits: Limits): Payload | null {
    try {
      return this.ctx.operations.codex_get_turn_status({ turn_id, thread_id, ...limits });
    } catch (error) {
      if (turn_unavailable(this.ctx, error)) return null;
      throw error;
    }
  }
}
