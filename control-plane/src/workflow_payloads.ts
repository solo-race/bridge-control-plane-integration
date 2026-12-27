import {
  canonical_json, isObject, json_loads_dict, optional_bounded_int, optional_string, parse_iso, type Payload,
} from "./common.js";
import { redact_text } from "./diagnostics.js";
import { CodexMcpError } from "./errors.js";
import { classify_plan_text } from "./plan_quality.js";
import { OPERATION_TERMINAL_STATUSES, TURN_COMPLETION_OBSERVED_STATUSES } from "./statuses.js";
import { safe_digest } from "./tool_inputs.js";

export function workflow_goal_hash(objective: string | null, token_budget: number | null): string | null {
  return objective ? safe_digest({ objective, tokenBudget: token_budget }) : null;
}

export function extract_thread_goal(result: unknown): Payload | null {
  return isObject(result) && isObject(result.goal) ? result.goal : null;
}

export function thread_goal_hash(goal: Payload | null): string | null {
  if (!goal) return null;
  let tokenBudget = null;
  try {
    tokenBudget = optional_bounded_int(goal.tokenBudget, 1, 10_000_000, "tokenBudget");
  } catch (error) {
    // An unsupported budget in a runtime snapshot does not invalidate its objective.
    if (!(error instanceof CodexMcpError)) throw error;
  }
  return workflow_goal_hash(optional_string(goal.objective), tokenBudget);
}

export function thread_goal_to_tool(goal: Payload | null): Payload | null {
  if (!goal || !Object.keys(goal).length) return null;
  return {
    threadId: goal.threadId ?? null, objective: redact_text(goal.objective, { max_chars: 1000 }),
    status: goal.status ?? null, tokenBudget: goal.tokenBudget ?? null, tokensUsed: goal.tokensUsed ?? null,
    timeUsedSeconds: goal.timeUsedSeconds ?? null, createdAt: goal.createdAt ?? null, updatedAt: goal.updatedAt ?? null,
  };
}

export function thread_goal_json(goal: Payload | null): string | null {
  const compact = thread_goal_to_tool(goal);
  return compact ? canonical_json(compact, true) : null;
}

export function workflow_goal_from_json(value: unknown): Payload | null {
  if (!value) return null;
  try {
    const goal: unknown = JSON.parse(String(value));
    return isObject(goal) ? goal : null;
  } catch {
    return null;
  }
}

export function is_goal_unsupported_error(error: unknown): boolean {
  return /method not found|unknown method|unsupported|not supported|-32601/i.test(String(error));
}

type Phase = [phase: string, status: string, last_error: string | null];

export function operation_failed(operation: Payload | null | undefined): boolean {
  return operation != null && operation.status !== "completed" && OPERATION_TERMINAL_STATUSES.has(operation.status);
}

function waitingPhase(interactions: Payload[], workflow: Payload): Phase {
  const waiting = interactions.some(item => item.kind === "user_input") ? "waiting_for_user_input" : "waiting_for_approval";
  return [waiting, waiting, workflow.last_error ?? null];
}

const lost = "unknown_after_app_server_exit";
const orphaned = "orphaned_after_app_server_exit";

function failedTurn(status: string): boolean {
  return status !== "completed" && TURN_COMPLETION_OBSERVED_STATUSES.has(status);
}

export function derive_workflow_phase(workflow: Payload, {
  plan_turn, execution_turn, latest_plan, pending_interactions, plan_operation, execution_operation,
}: {
  plan_turn: Payload | null; execution_turn: Payload | null; latest_plan: Payload | null;
  pending_interactions: Payload[]; plan_operation?: Payload | null; execution_operation?: Payload | null;
}): Phase {
  if (pending_interactions.length) return waitingPhase(pending_interactions, workflow);

  // Late output must not turn an interrupted or timed-out operation into success.
  const lastError = workflow.last_error ?? null;
  const operation = Object.keys(execution_turn ?? {}).length || Object.keys(execution_operation ?? {}).length
    ? execution_operation : plan_operation;
  if (operation && operation_failed(operation)) {
    return [operation.status === lost ? orphaned : "failed", operation.status, operation.lastError || lastError];
  }

  if (execution_turn != null || execution_operation != null) {
    const status = String((execution_turn ?? execution_operation)?.status || "unknown");
    if (status === "completed") return ["completed", "completed", null];
    if (execution_turn != null) {
      if (failedTurn(status)) return ["failed", status, execution_turn.lastError || lastError];
      if (status === lost) return [orphaned, orphaned, execution_turn.lastError || lastError];
    }
    return ["executing", status === "unknown" ? "executing" : status, null];
  }

  const status = String(plan_turn?.status || "unknown");
  if (failedTurn(status)) return ["failed", status, plan_turn?.lastError || lastError];
  if (status === lost) return [orphaned, orphaned, plan_turn?.lastError || lastError];
  if (latest_plan?.status === "completed") {
    const quality = latest_plan.planQuality || latest_plan.quality || classify_plan_text(latest_plan.markdown || latest_plan.text);
    if (quality === "valid_plan") return ["plan_ready", "plan_ready", null];
    if (quality === "blocker" || quality === "refusal") {
      return ["failed", "failed", "Plan turn completed with a blocker/refusal instead of an executable plan."];
    }
    return ["plan_needs_review", "plan_needs_review", null];
  }
  if (status === "completed" && latest_plan == null) {
    return ["failed", "failed", "Plan turn completed but no structured plan item was captured."];
  }
  return ["planning", status === "unknown" ? "planning" : status, null];
}

export function derive_review_workflow_phase(workflow: Payload, {
  review_turn, review_operation, pending_interactions,
}: { review_turn: Payload | null; review_operation: Payload | null; pending_interactions: Payload[] }): Phase {
  if (pending_interactions.length) return waitingPhase(pending_interactions, workflow);

  const lastError = workflow.last_error ?? null;
  if (review_operation?.phase === "recovery_pending") return ["recovery_pending", review_operation.status, review_operation.lastError];
  if (review_operation && operation_failed(review_operation)) {
    const { status } = review_operation;
    return [status === lost ? "orphaned" : "failed", status, review_operation.lastError || lastError];
  }
  if (review_turn != null) {
    const status = String(review_turn.status || "unknown");
    if (status === "completed") return ["completed", "completed", null];
    if (failedTurn(status) || status === lost) {
      return [status === lost ? "orphaned" : "failed", status, review_turn.lastError || review_turn.last_error || lastError];
    }
    if (status !== "unknown") {
      return ["reviewing", ["running", "first_message_received"].includes(status) ? "reviewing" : status, null];
    }
  }
  const status = review_operation?.status;
  switch (status) {
    case "completed":
    case "starting_thread":
    case "starting_review": return [status, status, null];
    case "queued":
    case "starting_app_server": return ["queued", status, null];
    case "running":
    case "first_message_received": return ["reviewing", "reviewing", null];
  }
  const phase = String(workflow.phase || "queued");
  return [phase, String(workflow.status || phase), lastError];
}

function waiting(phase: string): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_user_input";
}

export function next_workflow_action(phase: string, { has_report }: { has_report: boolean }): string {
  if (waiting(phase)) return "answer_pending_interaction";
  switch (phase) {
    case "plan_ready": return "execute_plan";
    case "plan_needs_review": return "review_plan";
    case "plan_candidate_found": return "adopt_candidate_plan";
    case "executing": return "wait_execution";
    case "completed": return has_report ? "read_final_report" : "inspect_session_result";
    case orphaned:
    case "failed": return "inspect_diagnostics";
    default: return "wait_plan";
  }
}

export function next_review_workflow_action(phase: string, status: string, { has_report }: { has_report: boolean }): string {
  if (waiting(phase)) return "answer_pending_interaction";
  if (phase === "completed" || status === "completed") return has_report ? "read_review_report" : "inspect_session_result";
  return ["failed", "orphaned", "recovery_pending"].includes(phase) || ["failed", lost, "orphaned", "interrupted", "cancelled", "canceled"].includes(status)
    ? "inspect_diagnostics" : "wait_review";
}

export function workflow_poll_seconds(phase: string): number {
  if (phase === "planning") return 10;
  if (phase === "executing") return 30;
  return ["plan_ready", "plan_needs_review", "plan_candidate_found", "completed", "failed", orphaned].includes(phase) ? 0 : 15;
}

export function review_workflow_poll_seconds(phase: string, status: string): number {
  if (waiting(phase)) return 15;
  if (["completed", "failed", "orphaned"].includes(phase) || ["completed", "failed", lost].includes(status)) return 0;
  return ["queued", "starting_thread", "starting_review"].includes(phase) ? 5 : 15;
}

export function workflow_review_target(workflow: Payload): Payload | null {
  return workflow_goal_from_json(workflow.review_target_json);
}

export function workflow_event_to_tool(row: Payload): Payload {
  return {
    id: row.id ?? null, workflowId: row.workflow_id ?? null, eventType: row.event_type ?? null,
    message: row.message ?? null, details: json_loads_dict(row.details_json), createdAt: row.created_at ?? null,
  };
}

export function min_staleness(values: unknown[]): number | null {
  let newest: number | null = null;
  for (const value of values) {
    const time = parse_iso(value);
    if (time != null && (newest == null || time > newest)) newest = time;
  }
  return newest == null ? null : Math.max(0, Math.floor((Date.now() - newest) / 1000));
}
