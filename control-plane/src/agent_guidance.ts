import { canonical_json, isObject, now_iso, optional_string, parse_iso, sha256, type Payload } from "./common.js";
import { redact_payload, redact_text } from "./diagnostics.js";

export const SCHEMA_VERSION = "agent-guidance/v1";
const TERMINAL_PROBLEM_STATUSES = new Set([
  "failed", "interrupted", "cancelled", "canceled", "orphaned",
  "orphaned_after_app_server_exit", "unknown_after_app_server_exit",
]);
const ACTIVE_STALE_SECONDS = 30 * 60;

const REPAIR_ACTIONS = new Set([
  "cleanup_prompt_submissions", "recover_stale_operations", "reconcile_operations_with_tracked_turns",
  "refresh_catalog_and_history", "reconcile_workflow_from_thread", "retry_workflow_with_runtime_policy",
  "mark_orphaned_after_exit", "restart_app_server_idle", "force_restart_app_server",
  "mark_stale_turns_orphaned", "expire_stale_pending_interactions", "refresh_catalog",
  "rebuild_search_index", "validate_paths_and_config", "interrupt_turn", "no_action",
]);

type Scope = { scope_type: string; scope_id: string; action: string };
type GuidanceOptions = { attempt_lookup?: ((key: string) => Payload | null | undefined) | null; now?: string | null };
type Ids = Partial<Record<"operation" | "workflow" | "thread" | "turn" | "project", string | null>>;
type PublicScope = { scopeType: string; scopeId: string };

const ID_TYPES = ["operation", "workflow", "thread", "turn"] as const;
const DIAGNOSTIC_TOOL = "codex_collect_diagnostics";
const RETRY_POLICY = "retry_workflow_with_runtime_policy";

function ids_from(payload: Payload, include_project = false, camel_only = false): Ids {
  const id = (type: string) => optional_string(payload[type + "Id"])
    ?? (camel_only ? null : optional_string(payload[type + "_id"]));
  return { operation: id("operation"), workflow: id("workflow"), thread: id("thread"), turn: id("turn"),
    project: include_project ? id("project") : null };
}

function best_scope(ids: Ids): PublicScope {
  for (const type of ["operation", "workflow", "turn", "thread", "project"] as const) {
    if (ids[type]) return { scopeType: type, scopeId: ids[type] };
  }
  return { scopeType: "global", scopeId: "global" };
}

function evidence_refs(ids: Ids): Payload[] {
  return [...ID_TYPES, "project" as const].flatMap(type => ids[type] ? [{ type, id: ids[type] }] : []);
}

function diagnostic_args(context: Payload): Payload {
  const args: Payload = {};
  for (const type of ID_TYPES) {
    const value = context[type + "Id"] || context[type + "_id"]
      || (context.scopeType === type && optional_string(context.scopeId));
    if (value) args[type + "_id"] = value;
  }
  return { ...args, include_logs: false };
}

export function attempt_scope_from_args(action: string, args: Payload): [string, string] {
  const id = (type: string) => optional_string(args[type + "_id"]) ?? optional_string(args[type + "Id"]);
  const workflow = id("workflow");
  if (action === RETRY_POLICY && workflow) return ["workflow", workflow];
  const scope = best_scope({ operation: id("operation"), workflow, thread: id("thread"), turn: id("turn") });
  return [scope.scopeType, scope.scopeId];
}

export function guard_key_for({ category, scope_type, scope_id, action, target }: Scope & {
  category: string; target?: Payload | null;
}): string {
  // Keep keys compatible with persisted repair attempts. The target is an allowlist,
  // never an arbitrary request (which could contain credentials or prompt text).
  const safe: Payload = {};
  for (const key of ["operation_id", "workflow_id", "thread_id", "turn_id", "action", "sandbox", "approval_policy"]) {
    const value = target?.[key] || target?.[key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())];
    if (value != null && value !== "") safe[key] = String(value);
  }
  return sha256(canonical_json({
    category: (category || "unknown").toLowerCase(),
    scopeType: (scope_type || "global").toLowerCase(), scopeId: scope_id || "global",
    action: (action || "collect_diagnostics").toLowerCase(), target: safe,
  }));
}

function policy_for_action(action: string): { maxAttempts: number; windowSeconds: number } {
  if (action === RETRY_POLICY) return { maxAttempts: 2, windowSeconds: 86400 };
  if (action === "restart_app_server_idle" || action === "force_restart_app_server") {
    return { maxAttempts: action.startsWith("force_") ? 1 : 2, windowSeconds: 1800 };
  }
  return { maxAttempts: action === "interrupt_turn" ? 1 : 2, windowSeconds: 7200 };
}

export function cooldown_after_attempt(action: string, attempt_count: number, {
  now, failed_forced,
}: { now?: string | null; failed_forced?: boolean } = {}): string {
  const seconds = failed_forced || attempt_count > 2 ? policy_for_action(action).windowSeconds
    : attempt_count <= 1 ? 300 : 900;
  const timestamp = now_iso((parse_iso(now) ?? Date.now()) + seconds * 1000);
  const micros = now?.match(/\.(\d+)/)?.[1].padEnd(6, "0").slice(3, 6) ?? "000";
  return timestamp.replace("000+", micros + "+").replace(".000000+", "+");
}

export function loop_guard_state({ guard_key, scope_type, scope_id, action, attempt_row, now }: Scope & {
  guard_key: string; attempt_row?: Payload | null; now?: string | null;
}): Payload {
  const policy = policy_for_action(action);
  const current = parse_iso(now) ?? Date.now();
  let count = Number(attempt_row?.attempt_count || 0);
  const last = parse_iso(attempt_row?.last_attempt_at);
  if (last != null && current - last > policy.windowSeconds * 1000) count = 0;
  const cooldownUntil = optional_string(attempt_row?.cooldown_until);
  const cooldown = parse_iso(cooldownUntil);
  const blockedReason = cooldown != null && cooldown > current ? "cooldown_active"
    : count >= policy.maxAttempts ? "max_attempts_reached" : null;
  return {
    guardKey: guard_key, scopeType: scope_type, scopeId: scope_id, action, attemptCount: count,
    ...policy, cooldownUntil, allowed: blockedReason == null, blockedReason,
    escalationAction: "collect_diagnostics_and_ask_human",
  };
}

function expected_for_action(action: string): string {
  switch (action) {
    case "answer_pending_interaction": return "Codex receives the missing answer and the same turn can continue.";
    case RETRY_POLICY: return "A replacement workflow starts with safer runtime policy and lineage back to the failed workflow.";
    case "poll_existing_operation": return "The client observes the existing durable operation instead of duplicating work.";
    case "collect_diagnostics": return "Diagnostics explain the safe next recovery step.";
    default: return "The agent verifies state before continuing orchestration.";
  }
}

function risk_for_action(action: string): string {
  return ["force_restart_app_server", "interrupt_turn", "mark_orphaned_after_exit", RETRY_POLICY].includes(action) ? "medium" : "low";
}

function guide_flow(kind: string, tool: string | null): string {
  switch (tool) {
    case "codex_get_operation_status": case "codex_get_queue_status": case "codex_get_concurrency_status":
    case "codex_list_pending_interactions": case "codex_answer_pending_interaction":
      return "long_running_poll";
    case "codex_get_workflow_status": case "codex_approve_plan": return "plan_mode";
    case DIAGNOSTIC_TOOL: case "codex_analyze_issue": case "codex_repair_issue": return "diagnostics_recovery";
    case "codex_interrupt_turn": return "interrupt";
  }
  if (kind === "interrupt_turn") return "interrupt";
  if (kind === "no_action") return "diagnostics_recovery";
  return kind.startsWith("retry_") ? "new_task" : "startup";
}

function instruction(kind: string, toolName: string | null, args: Payload, options: {
  reason: string; expected: string; risk?: string; dryRunFirst?: boolean; requiresHuman?: boolean;
  recommendedPollAfterSeconds?: number; stopIf?: string; continueIf?: string;
}): Payload {
  return {
    kind, guideAction: kind, guideFlow: guide_flow(kind, toolName), toolName,
    arguments: redact_payload(Object.fromEntries(Object.entries(args).filter(([, v]) => v != null && v !== ""))),
    reason: redact_text(options.reason, { max_chars: 500 }), expectedOutcome: redact_text(options.expected, { max_chars: 500 }),
    risk: options.risk ?? "low", dryRunFirst: options.dryRunFirst ?? false, requiresHuman: options.requiresHuman ?? false,
    recommendedPollAfterSeconds: options.recommendedPollAfterSeconds ?? 0,
    stopIf: options.stopIf || "loopGuard.allowed=false or the tool returns a terminal unrecoverable error",
    continueIf: options.continueIf || "the tool result is ok and loopGuard.allowed remains true",
  };
}

function build_guidance(context: Payload, { attempt_lookup, now }: GuidanceOptions = {}): Payload {
  const category = String(context.category || "unknown");
  const scope_type = String(context.scopeType || "global");
  const scope_id = String(context.scopeId || "global");
  const action = String(context.action || "collect_diagnostics");
  const target = isObject(context.target) ? context.target : {};
  const guardCategory = String(context.guardCategory || (REPAIR_ACTIONS.has(action) ? "action:" + action : category));
  const guard_key = guard_key_for({ category: guardCategory, scope_type, scope_id, action, target });
  const loopGuard = loop_guard_state({ guard_key, scope_type, scope_id, action, attempt_row: attempt_lookup?.(guard_key), now });
  const instructions = Array.isArray(context.instructions) ? context.instructions.filter(isObject) : [];
  if (!loopGuard.allowed) {
    instructions.unshift(instruction("stop_and_ask_human", DIAGNOSTIC_TOOL, diagnostic_args(context), {
      reason: "The loop guard blocked more automatic recovery attempts for this scope.",
      expected: "A human reviews diagnostics and decides whether to force recovery.",
      requiresHuman: true, risk: "medium",
    }));
  }
  return redact_payload({
    schemaVersion: SCHEMA_VERSION,
    problemState: loopGuard.allowed ? String(context.problemState || "recoverable") : "blocked",
    summary: redact_text(context.summary || "MCP detected a state that needs agent attention.", { max_chars: 500 }),
    instructions, loopGuard, evidenceRefs: redact_payload(context.evidenceRefs || []),
    reason: redact_text(context.reason || context.summary || "", { max_chars: 500 }),
    expectedOutcome: redact_text(context.expectedOutcome || expected_for_action(action), { max_chars: 500 }),
    risk: String(context.risk || risk_for_action(action)),
    dryRunFirst: Boolean(context.dryRunFirst ?? (action.startsWith("retry_") || REPAIR_ACTIONS.has(action))),
    requiresHuman: Boolean(context.requiresHuman) || !loopGuard.allowed,
    recommendedPollAfterSeconds: Number(context.recommendedPollAfterSeconds || 0),
  });
}

export function guidance_text(guidance: Payload): string {
  const summary = redact_text(guidance.summary, { max_chars: 300 });
  const blocked = guidance.loopGuard?.allowed === false;
  const first = Array.isArray(guidance.instructions) ? guidance.instructions.find(isObject) : null;
  const tool = first?.toolName || first?.kind || "the recommended action";
  const parts = [
    summary ? summary.replace(/\.+$/, "") + "." : "MCP found a state that needs attention.",
    blocked ? "Do not retry this recovery automatically now; the loop guard is blocking more attempts for this scope."
      : `Next, run ${tool} with the provided arguments.`,
  ];
  if (first?.dryRunFirst) parts.push("Use dry_run=true first, then execute only if the dry run is clean and the guard still allows it.");
  if (guidance.recommendedPollAfterSeconds) parts.push(`Poll again in about ${guidance.recommendedPollAfterSeconds} seconds if the state is still active.`);
  parts.push(guidance.requiresHuman || blocked
    ? "If the condition repeats, collect diagnostics and ask a human instead of minting a new write request."
    : "Do not create a new turn unless the instruction explicitly says to retry or start a replacement workflow.");
  return parts.map(part => redact_text(part, { max_chars: 500 })).join(" ");
}

export function build_guidance_for_error(error: Payload, options: GuidanceOptions & { tool_name?: string | null } = {}): Payload | null {
  const code = String(error.code || "UNKNOWN");
  const details = isObject(error.details) ? error.details : {};
  const ids = ids_from(details, true);
  const evidenceRefs = evidence_refs(ids);
  const context = { ...best_scope(ids), evidenceRefs };
  const client_request_id = optional_string(details.client_request_id) ?? optional_string(details.clientRequestId);
  if (code === "CODEX_DUPLICATE_PROMPT_ACTIVE" || code === "CODEX_TIMEOUT") {
    const timeout = code === "CODEX_TIMEOUT";
    const operation_id = timeout ? ids.operation : optional_string(details.existingOperationId) ?? ids.operation;
    return build_guidance({
      ...context, problemState: timeout && !client_request_id ? "recoverable" : "wait",
      category: timeout ? "timeout" : "duplicate_prompt", action: "poll_existing_operation",
      summary: timeout ? "A timeout is not proof that Codex did nothing. Poll first, and retry only with the same client_request_id."
        : "An active duplicate prompt already exists. Poll it instead of submitting a new turn.",
      instructions: [instruction("poll_existing_operation", "codex_get_operation_status", { operation_id }, timeout ? {
        reason: "The write may already have been accepted before the client timed out.",
        expected: "Confirm current operation state before deciding on retry.",
        stopIf: "operation is found and is active or terminal",
        continueIf: "operation is not found and the same client_request_id can be retried",
      } : {
        reason: "A matching active prompt already owns the Codex turn.",
        expected: "Reuse the existing operation instead of creating another turn.",
        stopIf: "operation reaches a terminal status or asks for interaction",
      })],
      recommendedPollAfterSeconds: 5,
    }, options);
  }
  if (["CODEX_PROJECT_NOT_FOUND", "CODEX_THREAD_NOT_FOUND", "CODEX_TURN_NOT_FOUND", "INVALID_ARGUMENT"].includes(code)) {
    return build_guidance({
      ...context, problemState: "fatal", category: "invalid_target", action: "fix_payload_or_config",
      summary: "The request target or arguments are invalid. Fix the payload or configuration before retrying.",
      instructions: [instruction("stop_and_ask_human", null, {}, {
        reason: "Retrying the same payload will fail again.",
        expected: "A human or orchestrator corrects the project, thread, turn, or argument values.",
        requiresHuman: true,
      })],
    }, options);
  }
  if (code === "CODEX_STATE_BUSY") {
    return build_guidance({
      ...context, problemState: "wait", category: "state_busy", action: "retry_same_client_request_id",
      summary: "The MCP state DB is busy. Retry the same request identity instead of minting a new turn.",
      instructions: [instruction("retry_write_same_id", options.tool_name ?? null, { client_request_id }, {
        reason: "The durable write may have been partially recorded while SQLite was busy.",
        expected: "The same client_request_id either returns the existing operation or creates one durable operation.",
        stopIf: "a durable operationId is returned", continueIf: "CODEX_STATE_BUSY repeats after the cooldown",
      })],
      recommendedPollAfterSeconds: 5,
    }, options);
  }
  if (["CODEX_APP_SERVER_UNAVAILABLE", "CODEX_SEND_FAILED", "CODEX_BUSY"].includes(code)) {
    if (!evidenceRefs.length && options.tool_name) evidenceRefs.push({ type: "tool", id: options.tool_name });
    return build_guidance({
      ...context, problemState: code === "CODEX_BUSY" ? "wait" : "recoverable", category: code.toLowerCase(),
      summary: redact_text(error.message || "Codex app-server cannot complete this request yet.", { max_chars: 300 }),
      instructions: [instruction("collect_diagnostics", DIAGNOSTIC_TOOL, diagnostic_args({ ...details, scopeType: null }), {
        reason: "The next action depends on active work, auth, and app-server state.",
        expected: "Diagnostics identify whether to wait, answer an interaction, repair, or restart.", dryRunFirst: true,
      })],
      recommendedPollAfterSeconds: code === "CODEX_BUSY" ? 10 : 0,
    }, options);
  }
  return null;
}

export function build_post_repair_guidance(result: Payload, {
  action, scope_type, scope_id, loop_guard,
}: Scope & { loop_guard?: Payload | null }): Payload {
  const changed = Boolean(result.changed || result.newWorkflowId || result.interrupted || result.restarted || result.started);
  const next = result.newWorkflowId ? "poll_workflow" : changed ? "poll_status" : "collect_diagnostics";
  const tool = result.newWorkflowId ? "codex_get_workflow_status" : DIAGNOSTIC_TOOL;
  const scope = { scopeType: scope_type, scopeId: scope_id };
  const args = result.newWorkflowId ? { workflow_id: result.newWorkflowId } : diagnostic_args(scope);
  const guidance = build_guidance({
    ...scope, problemState: changed ? "wait" : "recoverable", category: "post_repair:" + action, action: next,
    summary: "Repair action completed. Verify the new state before starting any new write request.",
    instructions: [instruction(next, tool, args, {
      reason: "Repair results must be verified before the client continues orchestration.",
      expected: "The status endpoint confirms whether work is active, terminal, or still blocked.",
    })],
    evidenceRefs: [{ type: scope_type, id: scope_id }, { type: "repair_action", id: action }],
    recommendedPollAfterSeconds: changed ? 5 : 0,
  });
  if (loop_guard != null) guidance.loopGuard = loop_guard;
  return guidance;
}

function diagnostic(problemState: string, category: string, summary: string, ids: Ids): Payload {
  const args = { operation_id: ids.operation, workflow_id: ids.workflow, thread_id: ids.thread, turn_id: ids.turn, include_logs: false };
  return {
    problemState, category, summary, ...best_scope(ids), action: "collect_diagnostics",
    instructions: [instruction("collect_diagnostics", DIAGNOSTIC_TOOL, args, {
      reason: "The status is not enough to choose a safe recovery path.",
      expected: "Diagnostics provide concrete dry-run repair arguments or a stop condition.", dryRunFirst: true,
    })],
    evidenceRefs: evidence_refs(ids),
  };
}

function repair(problemState: string, category: string, summary: string, action: string,
  scope: PublicScope, args: Payload, ids: Ids = {}): Payload {
  return {
    problemState, category, summary, action, ...scope,
    instructions: [instruction("run_repair_dry_run", "codex_repair_issue", { ...args, action, dry_run: true }, {
      reason: "MCP can test this recovery path without changing state first.",
      expected: "The dry run shows whether the repair is still safe and useful.", dryRunFirst: true, risk: risk_for_action(action),
    })],
    evidenceRefs: evidence_refs(ids),
  };
}

function pending_context(payload: Payload): Payload {
  const ids = ids_from(payload);
  return {
    problemState: "needs_input", category: "pending_interaction", ...best_scope(ids), action: "answer_pending_interaction",
    summary: "Codex is waiting for an approval or user answer. Do not restart the turn.",
    instructions: [instruction("answer_pending_interaction", "codex_list_pending_interactions", {
      thread_id: ids.thread, turn_id: ids.turn,
    }, {
      reason: "The active turn is blocked waiting for MCP client input.",
      expected: "The client answers or expires the pending interaction, then continues polling.",
      recommendedPollAfterSeconds: 5,
    })],
    evidenceRefs: evidence_refs(ids), recommendedPollAfterSeconds: 5,
  };
}

function runtime_policy_failure(payload: Payload): boolean {
  const text = JSON.stringify(redact_payload(payload)).toLowerCase();
  return ["createprocessasuserw failed: 5", "windows sandbox", "access is denied"].some(marker => text.includes(marker));
}

function stale(payload: Payload): boolean {
  if (payload.executionObservation?.state === "current") return false;
  const value = payload.stalenessSeconds;
  if (typeof value === "string" && !/^[+-]?\d+$/.test(value.trim())) return false;
  return (typeof value === "number" || typeof value === "string") && Math.trunc(Number(value)) > ACTIVE_STALE_SECONDS;
}

function operation_context(payload: Payload): Payload | null {
  const status = String(payload.status || "");
  const ids = ids_from(payload);
  if (payload.configRecoveryState?.state === "mismatch") {
    return diagnostic("blocked", "query_config_mismatch",
      "This querying MCP uses a different configuration from the operation. Check the original binding before recovery.", ids);
  }
  if (status === "queued" && payload.queueState?.workerCompatibility?.compatibleWorkerAvailable === false
      && payload.queueState.workerCompatibility.reason !== "unknown_submitter_config") {
    return diagnostic("blocked", "worker_unavailable",
      "No compatible worker is confirmed for this queued operation. Inspect worker health and keep the original operation ID.", ids);
  }
  if (ids.workflow && runtime_policy_failure(payload)) {
    return repair("recoverable", "plan_runtime_failure",
      "The workflow failed with sandbox/runtime evidence. Retry the workflow with an adjusted runtime policy, starting with dry_run=true.",
      RETRY_POLICY, best_scope(ids), { workflow_id: ids.workflow }, ids);
  }
  if (TERMINAL_PROBLEM_STATUSES.has(status)) {
    return diagnostic(status === "failed" ? "blocked" : "recoverable", "operation_" + status,
      `Operation ${ids.operation || ""} is ${status}. Diagnose before any retry.`, ids);
  }
  if (status === "waiting_for_approval" || status === "waiting_for_user_input") return pending_context(payload);
  if (["running", "starting_turn", "starting_thread", "queued"].includes(status) && stale(payload)) {
    return repair("recoverable", "stale_operation",
      "The operation has been active without recent updates. Run diagnostics and a dry-run stale operation repair before retrying.",
      "recover_stale_operations", best_scope(ids), { operation_id: ids.operation }, ids);
  }
  return null;
}

function workflow_context(payload: Payload): Payload | null {
  const status = String(payload.status || payload.phase || "");
  const { thread, workflow } = ids_from(payload);
  const turn = optional_string(payload.executionTurnId) ?? optional_string(payload.planTurnId) ?? optional_string(payload.reviewTurnId);
  const ids = { thread, workflow, turn };
  if (status === "plan_candidate_found" || payload.workflowObservation?.recoverableCandidateFound) {
    return {
      problemState: "recoverable", category: "workflow_plan_candidate_found", action: "adopt_workflow_plan",
      summary: "A newer valid plan candidate exists in the thread. Review or adopt it instead of retrying the workflow blindly.",
      ...best_scope(ids), evidenceRefs: evidence_refs(ids),
      instructions: [instruction("run_repair_dry_run", DIAGNOSTIC_TOOL, { workflow_id: workflow }, {
        reason: "Diagnostics show the candidate plan and official workflow drift.",
        expected: "The agent can decide whether to adopt the candidate or ask a human.", dryRunFirst: true,
      })],
    };
  }
  if (TERMINAL_PROBLEM_STATUSES.has(status)) {
    if (runtime_policy_failure(payload)) {
      return repair("recoverable", "workflow_runtime_failure",
        "The workflow failed with runtime/sandbox evidence. Use retry_workflow_with_runtime_policy with dry_run=true first.",
        RETRY_POLICY, best_scope(ids), { workflow_id: workflow }, ids);
    }
    return diagnostic("blocked", "workflow_" + status,
      `Workflow ${workflow || ""} is ${status}. Diagnose before creating replacement work.`, ids);
  }
  if (payload.pollRecommended && stale(payload)) {
    return diagnostic("recoverable", "stale_workflow",
      "The workflow is still pollable but has no recent activity. Collect diagnostics before retrying.", ids);
  }
  return null;
}

function turn_context(payload: Payload): Payload | null {
  const status = String(payload.status || "");
  const { thread, turn } = ids_from(payload);
  if (TERMINAL_PROBLEM_STATUSES.has(status)) {
    return diagnostic(status === "unknown_after_app_server_exit" ? "recoverable" : "blocked", "turn_" + status,
      `Turn ${turn || ""} is ${status}. Diagnose before retrying or replacing it.`, { thread, turn });
  }
  if (["running", "started", "first_message_received"].includes(status) && stale(payload)) {
    return diagnostic("recoverable", "stale_turn",
      "The turn is active but stale. Collect diagnostics before interrupting or restarting anything.", { thread, turn });
  }
  return null;
}

function health_or_diagnostics_context(payload: Payload, health: boolean): Payload | null {
  const overall = String(payload.overallStatus || "");
  if (!["broken", "degraded"].includes(overall)) return null;
  const problemState = overall === "degraded" ? "recoverable" : "blocked";
  const filters = isObject(payload.filters) ? payload.filters : {};
  const scope = best_scope(ids_from(filters, false, true));
  if (health) {
    const active = payload.activeWork?.activeTurnCount || payload.activeWork?.activeTurns?.length;
    const action = active ? "collect_diagnostics" : String(payload.nextRecommendedAction || "collect_diagnostics");
    return {
      problemState, category: "health_" + overall, ...scope, action,
      summary: "MCP health is degraded or broken. Follow diagnostics before any restart or retry.",
      instructions: [instruction("collect_diagnostics", DIAGNOSTIC_TOOL, diagnostic_args({ ...scope, ...filters }), {
        reason: "Health summary is compact. Diagnostics provide the specific repair path.",
        expected: "The agent gets a prioritized recovery plan and dry-run repair arguments.", dryRunFirst: true,
      })],
      evidenceRefs: [{ type: "health", id: overall }], recommendedPollAfterSeconds: Number(payload.recommendedPollAfterSeconds || 0),
    };
  }
  const checks: unknown[] = Array.isArray(payload.checks) ? payload.checks : [];
  const issue = checks.filter(isObject).find(item => item.status === "error" || item.status === "warning");
  const category = issue ? String(issue.details?.category || issue.name || "diagnostic_check") : "diagnostics_" + overall;
  const actions = payload.recommendedActions;
  const action = Array.isArray(actions) && actions.length ? String(actions[0]) : "validate_paths_and_config";
  return repair(problemState, category,
    "Diagnostics found a problem. Run the recommended repair as dry-run first and stop if the guard blocks it.",
    action, scope, diagnostic_args(filters));
}

function analysis_context(payload: Payload): Payload | null {
  if (!Array.isArray(payload.findings) || !payload.findings.length) return null;
  const root = isObject(payload.likelyRootCause) ? payload.likelyRootCause : {};
  const category = String(root.category || (payload.findings[0]?.category ?? "None"));
  const actions: unknown[] = Array.isArray(payload.recommendedRepairActions) ? payload.recommendedRepairActions : [];
  const first = actions.find(item => isObject(item) ? item.action : typeof item === "string" && item);
  const action = String((isObject(first) ? first.action : first) || "collect_diagnostics");
  const scope = { scopeType: "diagnosis", scopeId: String(payload.diagnosisId || "latest") };
  if (action === "no_action" || category === "no_obvious_issue") {
    return {
      problemState: "no_action", category, ...scope, action: "no_action",
      summary: redact_text(root.title || "No automated recovery is recommended from the available diagnostics.", { max_chars: 300 }),
      instructions: [instruction("no_action", null, {}, {
        reason: "Diagnostics did not find a concrete recoverable MCP/Codex fault.",
        expected: "The agent does not start repair loops and continues only if new evidence appears.",
      })],
    };
  }
  return repair(REPAIR_ACTIONS.has(action) ? "recoverable" : "blocked", category,
    redact_text(root.title || "Diagnostics found a likely MCP/Codex problem.", { max_chars: 300 }), action, scope, {});
}

function preflight_context(payload: Payload): Payload | null {
  if (payload.status === "ok") return null;
  const project_id = optional_string(payload.projectId) ?? optional_string(payload.project_id);
  const failed = payload.status === "error";
  return {
    problemState: failed ? "blocked" : "recoverable", category: "preflight_failed", action: "fix_payload_or_config",
    summary: "Project preflight is not clean. Fix the failing checks before starting or retrying a workflow.",
    scopeType: project_id ? "project" : "preflight", scopeId: project_id || "latest",
    instructions: [instruction(failed ? "stop_and_ask_human" : "collect_diagnostics", DIAGNOSTIC_TOOL, { project_id }, {
      reason: "Preflight checks are designed to catch failures before Codex starts a long turn.",
      expected: "The agent corrects config/auth/path/runtime policy, then reruns preflight.", requiresHuman: failed,
    })],
    evidenceRefs: project_id ? [{ type: "project", id: project_id }] : [],
  };
}

function problem_context(payload: Payload, surface: string): Payload | null {
  if (payload.executionObservation?.state === "unknown" && !TERMINAL_PROBLEM_STATUSES.has(payload.status)
    && payload.configRecoveryState?.state !== "mismatch") {
    return diagnostic("recoverable", "execution_unconfirmed",
      "The last recorded status is not a current observation. Keep the original operation and inspect its owner before any retry.", ids_from(payload));
  }
  if (Array.isArray(payload.pendingInteractions) && payload.pendingInteractions.length) return pending_context(payload);
  switch (surface) {
    case "operation_status": return operation_context(payload);
    case "workflow_status": return workflow_context(payload);
    case "turn_status": return turn_context(payload);
    case "health_summary": return health_or_diagnostics_context(payload, true);
    case "collect_diagnostics": return health_or_diagnostics_context(payload, false);
    case "analyze_issue": return analysis_context(payload);
    case "preflight_project_run": return preflight_context(payload);
    default: return null;
  }
}

export function build_guidance_for_payload(payload: Payload, options: GuidanceOptions & { surface: string }): Payload | null {
  const context = problem_context(payload, options.surface);
  return context && build_guidance(context, options);
}
