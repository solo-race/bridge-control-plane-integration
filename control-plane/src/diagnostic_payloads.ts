import { canonical_json, now_iso, sha256, staleness_seconds, type Payload } from "./common.js";
import { config_path, type ServerConfig } from "./config.js";
import { visible_turn_last_error } from "./turn_tracker.js";

export function since_iso(minutes: number): string {
  return now_iso(Date.now() - minutes * 60_000);
}

// Diagnostics expose an explicit subset of each persisted row, never its raw
// request, response or prompt. Missing fields must still serialize as null.
function project(row: Payload, fields: string[]): Payload {
  return Object.fromEntries(fields.map(key => [
    key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), row[key] ?? null,
  ]));
}

export function workflow_summary_to_tool(row: Payload): Payload {
  return project(row, [
    "workflow_id", "project_id", "thread_id", "plan_turn_id", "execution_turn_id", "phase",
    "status", "last_error", "updated_at", "app_server_generation",
  ]);
}

export function operation_summary_to_tool(row: Payload | null): Payload | null {
  if (!row) return null;
  return {
    ...project(row, [
      "operation_id", "client_request_id", "operation_type", "status", "phase", "project_id", "chat_id",
      "thread_id", "turn_id", "workflow_id", "attempt_count", "max_attempts", "lease_owner", "lease_expires_at",
      "next_attempt_at", "created_at", "updated_at", "last_heartbeat_at", "last_error",
    ]),
    stalenessSeconds: staleness_seconds(row.updated_at),
  };
}

export function prompt_submission_summary_to_tool(row: Payload): Payload {
  return project(row, [
    "prompt_submission_id", "project_id", "project_path_key", "operation_type", "prompt_hash", "operation_id",
    "chat_id", "thread_id", "turn_id", "workflow_id", "status", "duplicate_of_submission_id", "similarity",
    "created_at", "updated_at",
  ]);
}

export function tracked_turn_summary_to_tool(row: Payload): Payload {
  return {
    ...project(row, [
      "thread_id", "turn_id", "chat_id", "project_id", "status", "started_at", "updated_at",
      "completed_at", "process_generation",
    ]),
    lastError: visible_turn_last_error(row),
    stalenessSeconds: staleness_seconds(row.updated_at || row.started_at),
  };
}

interface TimelineOptions {
  operation_id?: unknown;
  workflow_id?: unknown;
  thread_id?: unknown;
  turn_id?: unknown;
  details?: Payload | null;
}

export function timeline_entry(when: unknown, source: string, event: string, options: TimelineOptions = {}): Payload {
  return {
    time: when ?? null, source, event, operationId: options.operation_id ?? null, workflowId: options.workflow_id ?? null,
    threadId: options.thread_id ?? null, turnId: options.turn_id ?? null, details: options.details ?? {},
  };
}

export function config_fingerprint_summary(config: ServerConfig): Payload {
  // Normalize only the path values, never the operator's IDs or root order.
  // The local CLI can construct ServerConfig without calling load().
  return {
    codexHome: config_path(config.codex_home),
    sessionsDir: config_path(config.sessions_dir),
    codexStateDb: config_path(config.codex_state_db),
    stateDbPath: config_path(config.state_db_path),
    codexBinaryPath: config_path(config.codex_binary_path),
    allowedRoots: config.allowed_roots.map(path => config_path(path)),
    // Older inheriting workers silently discarded overrides. They must not
    // claim requests from clients that now expect verified permissions.
    ...(config.inherit_permissions && { permissionMode: "inherit", permissionOverrides: true }),
    ...(config.allowed_sandboxes && { allowedSandboxes: config.allowed_sandboxes }),
    ...(config.allowed_approval_policies && { allowedApprovalPolicies: config.allowed_approval_policies }),
    // Preserve the durable identity for stock configured defaults.
    // Only effective overrides participate; neither process can silently
    // resolve a missing permission against a different default.
    ...(!config.inherit_permissions && config.default_approval_policy !== "on-request"
      && { defaultApproval: config.default_approval_policy }),
    ...(!config.inherit_permissions && config.default_sandbox_policy.type !== "readOnly"
      && { defaultSandbox: config.default_sandbox_policy.type }),
    ...(config.bound_projects !== null && {
      boundProjects: Object.fromEntries(Object.entries(config.bound_projects).map(([id, path]) => [id, config_path(path)])),
    }),
    ...(config.bridge_project_ids !== null && { bridgeProjectIds: { ...config.bridge_project_ids } }),
  };
}

export function config_fingerprint(config: ServerConfig): string {
  // Existing workers can discover a different Codex binary than stdio clients.
  // The durable lease identity excludes that field and uses spaced, sorted JSON.
  const payload = config_fingerprint_summary(config);
  delete payload.codexBinaryPath;
  return sha256(canonical_json(payload, true));
}

export function recent_error_events(events: Payload[]): Payload[] {
  return events.filter(event => /error|failed/i.test(String(event.method)));
}

export function filter_operations_for_context(context: Payload, rows: Payload[]): Payload[] {
  const { operationId, workflowId, threadId, turnId } = context;
  if (!(operationId || workflowId || threadId || turnId)) return rows;
  return rows.filter(row =>
    (operationId && operationId === row.operation_id) || (workflowId && workflowId === row.workflow_id)
    || (threadId && threadId === row.thread_id) || (turnId && turnId === row.turn_id));
}

function issue(check: Payload): boolean {
  return check.status === "warning" || check.status === "error";
}

export function recommended_actions_from_checks(checks: Payload[]): string[] {
  return checks.filter(item => issue(item) && item.suggestedAction).map(item => String(item.suggestedAction));
}

export function unique_strings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

export function health_next_action({ app_status, pending_interactions, stale_operations, recent_errors, checks }: {
  app_status: Payload; pending_interactions: Payload[]; stale_operations: Payload[]; recent_errors: Payload[]; checks: Payload[];
}): string {
  if (pending_interactions.length) return "answer_pending_interaction";
  if (stale_operations.length) return "recover_stale_operations";
  if (!app_status.running) return "restart_app_server_idle";
  if (recent_errors.length || checks.some(issue)) return "inspect_diagnostics";
  return "none";
}

export function diagnosis_confidence({ checks, correlation, timeline }: {
  checks: Payload[]; correlation: Payload; timeline: Payload[];
}): string {
  const has_operation = !!correlation.operation && Object.keys(correlation.operation).length > 0;
  const has_turn = !!correlation.trackedTurn && Object.keys(correlation.trackedTurn).length > 0;
  if (has_operation && (has_turn || timeline.length)) return "high";
  if (checks.some(issue) || has_operation || (correlation.workflow && Object.keys(correlation.workflow).length)) return "medium";
  return "low";
}

const repair_aliases = new Map([
  ["mark_stale_turns_orphaned", "mark_orphaned_after_exit"],
  ["refresh_catalog", "refresh_catalog_and_history"],
  ["rebuild_search_index", "refresh_catalog_and_history"],
  ["refresh_catalog_and_kb", "refresh_catalog_and_history"],
  ["workflow_thread_reconcile", "reconcile_workflow_from_thread"],
  ["retry_workflow", "retry_workflow_with_runtime_policy"],
]);

export function canonical_repair_action(action_name: string): string {
  return repair_aliases.get(action_name) ?? action_name;
}
