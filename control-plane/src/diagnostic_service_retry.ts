import {
  bounded_int, bounded_optional_text, canonical_json, json_loads_dict, now_iso, optional_string, required_string,
  type Payload,
} from "./common.js";
import { redact_text } from "./diagnostics.js";
import { invalid_argument, send_failed } from "./errors.js";
import { operation_request_from_row } from "./operation_payloads.js";
import { normalize_prompt, prompt_hash } from "./prompt_dedup.js";
import {
  DEFAULT_TOOL_START_TIMEOUT_SECONDS, plan_mode_runtime_policy, redacted_preview, sandbox_value_from_policy,
} from "./tool_inputs.js";
import type { ToolService } from "./tools.js";

const retryable = new Set([
  "completed", "failed", "orphaned", "orphaned_after_app_server_exit", "unknown_after_app_server_exit",
]);

export function source_workflow(ctx: ToolService, args: Payload): Payload {
  const workflow_id = required_string(args, "workflow_id");
  const row = ctx.storage.get_workflow(workflow_id);
  if (!row) throw invalid_argument("Codex workflow was not found.", { workflow_id });
  if (ctx.config.bound_projects !== null) {
    const project = ctx.catalog.require_bound_project(row.project_id);
    if (row.thread_id) ctx.catalog.require_bound_thread(row.thread_id, project.project_id, project.path);
    for (const id of new Set([row.plan_operation_id, row.execution_operation_id, row.review_operation_id, row.current_operation_id])) {
      if (!id) continue;
      const operation = ctx.storage.get_operation(id);
      if (operation?.project_id !== project.project_id) throw invalid_argument("Workflow operation does not match its project.");
      ctx.catalog.require_recorded_project(operation.project_id, operation.cwd);
    }
  }
  return row;
}

export async function retry_workflow_with_runtime_policy(
  ctx: ToolService, args: Payload, { dry_run, force }: { dry_run: boolean; force: boolean },
): Promise<Payload> {
  const { config, storage, workflows } = ctx;
  const workflow = source_workflow(ctx, args);
  const { workflow_id, workflow_kind, phase, status } = workflow;
  if ((optional_string(workflow_kind) || "plan_then_execute") !== "plan_then_execute") {
    throw invalid_argument("retry_workflow_with_runtime_policy currently supports only plan_then_execute workflows.", {
      workflow_id, workflow_kind,
    });
  }
  if (!(dry_run || force || retryable.has(phase) || retryable.has(status))) {
    throw invalid_argument("retry_workflow_with_runtime_policy requires a terminal/failed/orphaned workflow or force=true.", {
      workflow_id, phase, status,
    });
  }
  const plan_operation_id = optional_string(workflow.plan_operation_id);
  const operation = plan_operation_id && storage.get_operation(plan_operation_id);
  if (!operation) {
    throw invalid_argument("Source workflow has no durable plan operation to retry from.", { workflow_id, plan_operation_id });
  }
  const request = operation_request_from_row(operation);
  const message = optional_string(request.message);
  if (!message) throw invalid_argument("Source workflow plan operation has no retryable message.", { workflow_id });
  const sandbox = config.inherit_permissions ? null
    : optional_string(args.sandbox) || sandbox_value_from_policy(config.default_sandbox_policy);
  const approval_policy = config.inherit_permissions ? null : optional_string(args.approval_policy) || config.default_approval_policy;
  const policy_key = config.inherit_permissions ? "inherit" : sandbox + ":" + approval_policy;
  const reason_text = bounded_optional_text(args.reason, "reason", 4000);
  const reason = reason_text && redact_text(reason_text);
  const client_request_id = optional_string(args.client_request_id)
    || "repair:retry_workflow_with_runtime_policy:" + workflow_id + ":" + prompt_hash(normalize_prompt(policy_key));
  const messageHash = prompt_hash(normalize_prompt(message));
  const planned: Payload = {
    project_id: workflow.project_id || request.project_id, title: request.title, cwd: request.cwd, model: request.model,
    sandbox, approval_policy, client_request_id, goal: workflow.goal_objective, goal_token_budget: workflow.goal_token_budget,
    goal_completion_action: workflow.goal_completion_action || "clear", goal_completion_objective: workflow.goal_completion_objective,
    timeout_seconds: bounded_int(request.timeout_seconds ?? args.timeout_seconds ?? DEFAULT_TOOL_START_TIMEOUT_SECONDS, 1, 7200),
    first_message_max_chars: bounded_int(request.first_message_max_chars ?? 8000, 500, 200000),
  };
  for (const key of Object.keys(planned)) if (planned[key] == null || planned[key] === "") delete planned[key];
  const policy = plan_mode_runtime_policy(planned, { config });
  const sourceWorkflow = {
    workflowId: workflow_id, phase, status, threadId: optional_string(workflow.thread_id),
    planTurnId: optional_string(workflow.plan_turn_id), planOperationId: plan_operation_id,
  };
  if (dry_run) return {
    dryRun: true, changed: false, wouldCreateWorkflow: true, sourceWorkflow,
    plannedRequest: { ...planned, messagePreview: redacted_preview(message, 160), messageChars: Array.from(message).length, messageHash },
    runtimePolicy: policy, replacesWorkflowId: workflow_id, nextRecommendedAction: "run_repair_with_dry_run_false",
  };

  const started = await workflows.codex_start_plan_workflow({
    ...planned, message, _skip_prompt_dedup: true,
    _prompt_dedup_basis: "retry_workflow:" + workflow_id + ":" + client_request_id + ":" + messageHash,
  });
  const newWorkflowId = optional_string(started.workflowId);
  if (!newWorkflowId) throw send_failed("Workflow retry did not create a new workflow.");
  const runtimePolicy = started.runtimePolicy || policy;
  // Make both lineage edges and their audit events visible together. Replaying
  // a retry must not relabel the original workflow or overwrite the reason.
  storage.transaction(() => {
    const replacement = storage.get_workflow(newWorkflowId);
    if (!replacement) throw send_failed("Workflow retry did not create a new workflow.");
    const metadata = json_loads_dict(replacement.metadata_json);
    const replaces = optional_string(metadata.replacesWorkflowId);
    if (newWorkflowId === workflow_id || ((started.idempotent || replaces) && replaces !== workflow_id)) {
      throw invalid_argument("client_request_id already belongs to retry of another workflow.", {
        client_request_id, existing_replaces_workflow_id: replaces, requested_replaces_workflow_id: workflow_id,
      });
    }
    if (replaces === workflow_id) return;
    const now = now_iso();
    const sourceMetadata = json_loads_dict(storage.get_workflow(workflow_id)?.metadata_json);
    const retry = { retryReason: reason, retryCreatedAt: now };
    storage.update_workflow(newWorkflowId, {
      metadata_json: canonical_json({
        ...metadata, ...retry, replacesWorkflowId: workflow_id, retryOfWorkflowId: workflow_id,
        runtimePolicy, sourcePlanOperationId: plan_operation_id,
      }, true), updated_at: now,
    });
    storage.update_workflow(workflow_id, {
      metadata_json: canonical_json({ ...sourceMetadata, ...retry, replacedByWorkflowId: newWorkflowId }, true), updated_at: now,
    });
    storage.record_workflow_event(workflow_id, {
      event_type: "workflow_retry_created",
      message: config.inherit_permissions ? "Workflow retry created with Codex-managed permissions."
        : "Workflow retry created with adjusted runtime policy.",
      details: { newWorkflowId, clientRequestId: client_request_id, runtimePolicy, reason }, created_at: now,
    });
    storage.record_workflow_event(newWorkflowId, {
      event_type: "workflow_retry_lineage_attached", message: "Workflow retry linked to source workflow.",
      details: { replacesWorkflowId: workflow_id, sourcePlanOperationId: plan_operation_id, reason }, created_at: now,
    });
  });
  const newWorkflow = workflows.codex_get_workflow_status({ workflow_id: newWorkflowId, include_events: true });
  return {
    dryRun: false, changed: true, newWorkflowId, replacesWorkflowId: workflow_id, newPlanOperationId: started.planOperationId ?? null,
    runtimePolicy: newWorkflow.runtimePolicy || runtimePolicy, sourceWorkflow, newWorkflow, idempotent: !!started.idempotent,
    nextRecommendedAction: "poll_workflow", recommendedPollAfterSeconds: newWorkflow.recommendedPollAfterSeconds ?? 1,
    pollRecommended: true,
  };
}
