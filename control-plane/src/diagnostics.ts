import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { isObject, sha256, staleness_seconds, type Payload } from "./common.js";

const SECRET_FIELDS = new Set(["authorization", "auth", "bearer"]);
const ACCOUNT_PRIVATE_FIELDS = new Set([
  "accountid", "balance", "chatgptaccountid", "email", "identityid", "limitid",
  "limitname", "organizationid", "orgid", "tenantid", "userid", "workspaceid",
]);

const SEVERITY_SCORE: Record<string, number> = { error: 3, warning: 2, info: 1, ok: 0 };

const SECRET_HEADER = /(api[_-]?key|token|password|secret|authorization)(?:\\?["'])?\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?/gi;
const EMBEDDED_KEY = /sk-[A-Za-z0-9._-]{12,}/gi;
const STANDALONE_KEY = new RegExp("\\b" + EMBEDDED_KEY.source, EMBEDDED_KEY.flags);

// Find headers independently of values. In mixed shell/JSON logs an escaped
// or missing quote can make one value overlap the next credential's header.
function redact_assignments(text: string): string {
  const single = /(?:\\[\s\S]|[^'\\])*'?/y;
  const double = /(?:\\[\s\S]|[^"\\])*"?/y;
  const suffix = /(?:(?![,;&|:]["'][\w-]+["']\s*[:=])\S)*/y;
  let safe = "", end = 0;
  for (const header of text.matchAll(SECRET_HEADER)) {
    if (header.index >= end) safe += text.slice(end, header.index) + header[1] + "=[redacted]";
    let start = header.index + header[0].length;
    const quote = text[start] === "\\" ? start + 1 : start;
    const quoted = text[quote] === "'" ? single : text[quote] === '"' ? double : null;
    if (quoted) {
      // A nested opener before the same closing quote is already covered.
      if (quote + 1 < quoted.lastIndex) continue;
      quoted.lastIndex = quote + 1;
      quoted.test(text);
      start = quoted.lastIndex;
    }
    if (start >= end) {
      suffix.lastIndex = start;
      suffix.test(text);
      end = suffix.lastIndex;
    }
    if (end === text.length) break;
  }
  return safe + text.slice(end);
}

// History and prompts must catch embedded keys too; a public ID with
// a task- prefix is not a credential.
export function redact_text(value: unknown, { max_chars, embedded_keys = false }: {
  max_chars?: number | null; embedded_keys?: boolean;
} = {}): string {
  const text = redact_assignments(String(value ?? "").replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [redacted]"))
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
    .replace(embedded_keys ? EMBEDDED_KEY : STANDALONE_KEY, "sk-[redacted]")
    .replace(/\b\d{8,}:[A-Za-z0-9_-]{20,}\b/g, "[telegram-token-redacted]");
  if (max_chars != null && text.length > max_chars) {
    const chars = Array.from(text);
    if (chars.length > max_chars) return chars.slice(0, Math.max(0, max_chars - 3)).join("").trimEnd() + "...";
  }
  return text;
}

function normalized_key(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

type RedactionOptions = { max_string_chars?: number };
export function redact_payload(value: Payload[], options?: RedactionOptions): Payload[];
export function redact_payload(value: Payload, options?: RedactionOptions): Payload;
export function redact_payload(value: unknown, options?: RedactionOptions): unknown;
export function redact_payload(value: unknown, options: RedactionOptions = {}): unknown {
  if (Array.isArray(value)) return value.map(item => redact_payload(item, options));
  if (typeof value === "string") return redact_text(value, { max_chars: options.max_string_chars ?? 4000 });
  if (!isObject(value)) return value;
  const spend = Object.keys(value).map(normalized_key).some(key => key === "remainingpercent" || key === "resetsat");
  const entries: [string, unknown][] = [];
  for (const [key, item] of Object.entries(value)) {
    const name = normalized_key(key);
    if ((value.type === "image" && key === "url") || (value.type === "localImage" && key === "path")) {
      const raw = String(item ?? "");
      entries.push([key, key === "url" ? "[redacted-image-url]" : "[redacted-local-image-path]"]);
      entries.push([key + "Hash", raw ? sha256(raw).slice(0, 32) : null]);
      const extension = key === "path" && extname(raw).toLowerCase();
      if (extension) entries.push(["extension", extension]);
    } else if (name === "email") {
      entries.push([key, { present: typeof item === "string" && !!item.trim(), redacted: true }]);
    } else if (SECRET_FIELDS.has(name) || /apikey|secret|token|password/.test(name)
      || ACCOUNT_PRIVATE_FIELDS.has(name) || (spend && (name === "limit" || name === "used"))) {
      entries.push([key, "[redacted]"]);
    } else {
      entries.push([key, redact_payload(item, options)]);
    }
  }
  return Object.fromEntries(entries);
}

export function check(name: string, status: string, message: string, {
  details, suggested_action = null,
}: { details?: Payload | null; suggested_action?: string | null } = {}): Payload {
  return { name, status, message: redact_text(message, { max_chars: 1000 }), details: redact_payload(details ?? {}), suggestedAction: suggested_action };
}

export function overall_status(checks: Payload[]): string {
  if (checks.some(item => item.status === "error")) return "broken";
  return checks.some(item => item.status === "warning") ? "degraded" : "healthy";
}

function finding(category: string, severity: string, title: string, {
  evidence, recommended_actions, confidence = "medium",
}: { evidence?: unknown[] | null; recommended_actions?: Payload[] | null; confidence?: string } = {}): Payload {
  return {
    category, severity, title: redact_text(title, { max_chars: 1000 }), confidence,
    evidence: redact_payload(evidence ?? []),
    recommendedActions: recommended_actions?.length ? recommended_actions : actions_for_category(category),
  };
}

function action(name: string, options: {
  safe_to_run?: boolean; requires_force?: boolean; expected_effect: string;
  risk?: string; dry_run_default?: boolean; arguments?: Payload | null;
}): Payload {
  return {
    action: name, safeToRun: options.safe_to_run ?? true, requiresForce: options.requires_force ?? false,
    dryRunDefault: options.dry_run_default ?? true, expectedEffect: options.expected_effect,
    risk: options.risk ?? "low", arguments: options.arguments ?? {},
  };
}

export function actions_for_category(category: string): Payload[] {
  switch (category) {
    case "codex_auth_required":
      return [action("reauthenticate_codex_home", {
        safe_to_run: false, risk: "medium",
        expected_effect: "Run Codex login or provision auth.json for the configured CODEX_HOME, then retry the failed turn.",
      })];
    case "app_server_not_running":
    case "app_server_unavailable":
      return [action("restart_app_server_idle", { expected_effect: "Start or restart the MCP-owned Codex app-server when idle." })];
    case "app_server_stdout_closed":
    case "broken_pipe":
    case "app_server_exited":
      return [
        action("restart_app_server_idle", { expected_effect: "Restart app-server if no active work remains." }),
        action("mark_orphaned_after_exit", {
          safe_to_run: false, requires_force: true, risk: "medium",
          expected_effect: "Mark active durable work as unknown/orphaned after app-server exit.",
        }),
      ];
    case "stale_operation":
      return [action("recover_stale_operations", { expected_effect: "Reset recoverable queued/starting operations without starting duplicate turns." })];
    case "premature_terminal_operation":
    case "terminal_reconcile_stuck":
      return [action("reconcile_operations_with_tracked_turns", {
        expected_effect: "Recompute durable operation statuses and final reports from trusted tracked turn evidence.",
      })];
    case "stale_turn":
      return [action("reconcile_operations_with_tracked_turns", {
        expected_effect: "Check for trusted results. Silence alone does not prove that an execution stopped.",
      })];
    case "pending_interaction_stale":
    case "pending_interaction_orphaned":
    case "pending_approval":
    case "pending_user_input":
      return [action("expire_stale_pending_interactions", { expected_effect: "Move expired pending interactions to expired status." })];
    case "catalog_stale":
    case "project_path":
    case "path_casing_mismatch":
    case "kb_history_stale":
    case "hook_history":
    case "search_index":
      return [action("refresh_catalog_and_history", { expected_effect: "Refresh project/chat cache and MCP-owned history/search index." })];
    case "duplicate_prompt":
      return [action("cleanup_prompt_submissions", {
        expected_effect: "Remove old terminal prompt-submission rows; active duplicates should be polled or inspected.",
      })];
    case "turn_needs_interrupt":
      return [action("interrupt_turn", {
        safe_to_run: false, requires_force: true, risk: "medium", expected_effect: "Interrupt a specific live Codex turn.",
      })];
    default:
      return [action("validate_paths_and_config", { expected_effect: "Re-run read-only config and path diagnostics." })];
  }
}

interface Signal {
  category: string;
  severity: "error" | "warning";
  title: string;
  markers: string[];
  confidence?: string;
  validation?: string;
}

// Ordering matters: among findings of equal severity, the first is the likely cause.
const SIGNALS: Signal[] = [
  {
    category: "codex_auth_required", severity: "error", confidence: "high",
    title: "Codex app-server could not authenticate to the OpenAI API.",
    markers: ["401 unauthorized", "missing bearer", "missing basic authentication", "requiresopenaiauth"],
  },
  {
    category: "app_server_stdout_closed", severity: "error", confidence: "high",
    title: "Codex app-server transport appears closed or broken.",
    markers: ["stdout closed", "broken pipe", "transport closed"],
  },
  {
    category: "app_server_timeout", severity: "warning",
    title: "Recent evidence contains app-server or turn timeout signals.",
    markers: ["timeout", "timed out"],
    validation: "Check path/config health before restart or retry.",
  },
  {
    category: "windows_sandbox_spawn_denied", severity: "error", confidence: "high",
    title: "Codex could not spawn a Windows sandboxed process for the configured project run.",
    markers: ["createprocessasuserw failed: 5", "windows sandbox: runner error", "access is denied"],
    validation: "Run project preflight and verify sandbox/path configuration before retry.",
  },
  {
    category: "duplicate_prompt", severity: "warning", confidence: "high",
    title: "Recent evidence indicates duplicate prompt protection was triggered.",
    markers: ["duplicate prompt", "codex_duplicate_prompt_active", "duplicate_prompt_active"],
  },
  {
    category: "app_server_exited", severity: "error", confidence: "high",
    title: "Recent evidence indicates the MCP-owned Codex app-server exited.",
    markers: ["app-server exited", "app server exited", "process exited", "exit code"],
  },
  {
    category: "model_or_config_error", severity: "error",
    title: "Recent evidence indicates a model, approval policy, sandbox, or configuration error.",
    markers: ["model error", "invalid model", "model_not_found", "approval policy", "sandbox policy", "config error"],
  },
  {
    category: "old_codex_binary", severity: "warning",
    title: "Recent evidence may indicate an outdated or invalid Codex binary.",
    markers: ["old codex", "outdated codex", "unsupported codex", "codex binary"],
  },
  {
    category: "kb_history_stale", severity: "warning",
    title: "Recent evidence indicates stale KB history or search index state.",
    markers: ["kb history stale", "stale kb", "search index stale"],
  },
  {
    category: "path_casing_mismatch", severity: "warning",
    title: "Recent evidence indicates a project path casing or duplicate project mismatch.",
    markers: ["path casing", "case mismatch", "duplicate project"],
  },
];

function auth_error_in_text(text: string): boolean {
  return (text.includes("401 unauthorized") && (text.includes("missing bearer") || text.includes("basic authentication")))
    || text.includes("requiresopenaiauth") || text.includes("codex auth required");
}

export function analyze_context(problem_text: string | null, diagnostics: Payload, logs?: Payload | null): Payload {
  const findings: Payload[] = [];
  const entries: { entry: Payload; text: string }[] = [
    ...(logs?.logs ?? []).map((entry: Payload) => ({ entry, text: String(entry.message || entry.raw || "").toLowerCase() })),
    ...(logs?.events ?? []).map((entry: Payload) => ({ entry, text: JSON.stringify(entry).toLowerCase() })),
  ];
  const haystack = [problem_text?.toLowerCase(), ...entries.map(item => item.text)].join("\n");

  for (const item of diagnostics.checks ?? []) {
    if (item.status !== "warning" && item.status !== "error") continue;
    const category = String(item.details?.category || item.name || "diagnostic_check");
    if (category === "logs" || item.name === "mcp_log") continue;
    findings.push(finding(category, item.status, String(item.message || item.name || category), { evidence: [item], confidence: "high" }));
  }

  for (const signal of SIGNALS) {
    const matches = (text: string) => signal.markers.some(marker => text.includes(marker));
    if (!(signal.category === "codex_auth_required" ? auth_error_in_text(haystack) : matches(haystack))) continue;
    const category = signal.category === "app_server_timeout" && haystack.includes("client") ? "client_timeout" : signal.category;
    findings.push(finding(category, signal.severity, signal.title, {
      evidence: entries.filter(item => matches(item.text)).slice(0, 10).map(item => item.entry),
      recommended_actions: signal.validation ? [action("validate_paths_and_config", { expected_effect: signal.validation })] : undefined,
      confidence: signal.confidence,
    }));
  }

  const observation = diagnostics.workflowObservation;
  if (isObject(observation)) {
    const evidence = [redact_payload(observation)];
    const confidence = String(observation.confidence || "medium");
    if (observation.threadAdvancedAfterOfficialTurn) {
      findings.push(finding("workflow_thread_drift", "warning", "Workflow state is older than the observed Codex thread tail.", { evidence, confidence }));
    }
    if (observation.recoverableCandidateFound) {
      findings.push(finding("workflow_recoverable_candidate_found", "warning",
        "A newer valid plan/report candidate is available for workflow recovery.", { evidence, confidence }));
    }
    if (["blocker", "refusal"].includes(observation.officialPlanQuality)) {
      findings.push(finding("invalid_plan_artifact", "error",
        "The official workflow plan artifact is a blocker/refusal, not an executable plan.", { evidence, confidence: "high" }));
    }
  }

  for (const turn of diagnostics.activeWork?.activeTurns ?? []) {
    if (turn.executionObservation?.state === "current") continue;
    const age = staleness_seconds(turn.executionObservation?.lastObservedAt || turn.updated_at || turn.updatedAt);
    if (["running", "started", "first_message_received"].includes(turn.status) && age != null && age > 1800) {
      findings.push(finding("stale_turn", "warning", `Tracked turn ${turn.turn_id || turn.turnId || "None"} has been active without recent updates.`,
        { evidence: [{ turn: redact_payload(turn), stalenessSeconds: age }] }));
    }
  }
  for (const operation of diagnostics.staleOperations ?? []) {
    findings.push(finding("stale_operation", "warning", `Durable operation ${operation.operationId ?? "None"} appears stale.`,
      { evidence: [{ operation: redact_payload(operation) }], confidence: "high" }));
  }
  for (const submission of diagnostics.promptSubmissions ?? []) {
    if (submission.duplicateOfSubmissionId) {
      findings.push(finding("duplicate_prompt", "warning", "A correlated prompt submission was recorded as duplicate.",
        { evidence: [{ promptSubmission: redact_payload(submission) }], confidence: "high" }));
    }
  }

  const pending: Payload[] = diagnostics.pendingInteractions?.length
    ? diagnostics.pendingInteractions : diagnostics.activeWork?.pendingInteractions ?? [];
  const count = pending.length;
  if (count) {
    const methods = pending.map(item => item.method).join(" ").toLowerCase();
    const category = methods.includes("approval") ? "pending_approval" :
      /userinput|elicitation/.test(methods) ? "pending_user_input" : "pending_interaction_stale";
    findings.push(finding(category, "warning", `There are ${count} pending Codex interactions waiting for the MCP client.`,
      { evidence: [{ pendingInteractionCount: count }], confidence: "high" }));
  }

  if (!findings.length) {
    findings.push(finding("no_obvious_issue", "info", "No obvious MCP/Codex problem was detected from the available diagnostics.", {
      recommended_actions: [action("no_action", { expected_effect: "No automated repair is recommended from the available evidence." })],
    }));
  }
  const seen = new Set<string>();
  const unique = findings.filter(item => {
    const key = JSON.stringify([item.category, item.title]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const root = likely_root_cause(unique);
  const actions = new Map<string, Payload>();
  for (const item of unique) {
    for (const candidate of item.recommendedActions) {
      if (candidate.action && !actions.has(candidate.action)) actions.set(candidate.action, candidate);
    }
  }
  return {
    findings: unique, likelyRootCause: root,
    confidence: root.confidence ?? "low",
    diagnosisConfidence: diagnostics.diagnosisConfidence || root.confidence || "low",
    recommendedRepairActions: [...actions.values()], nextDiagnosticSteps: next_steps_for_findings(unique),
  };
}

function likely_root_cause(findings: Payload[]): Payload {
  return findings.toSorted((a, b) => (SEVERITY_SCORE[b.severity] ?? 0) - (SEVERITY_SCORE[a.severity] ?? 0))[0] ?? {};
}

function next_steps_for_findings(findings: Payload[]): string[] {
  const categories = new Set(findings.map(item => item.category));
  const has = (...names: string[]) => names.some(name => categories.has(name));
  const steps: string[] = [];
  if (has("codex_auth_required")) steps.push("Verify the configured CODEX_HOME has Codex authentication, for example auth.json or an equivalent login.");
  if (has("windows_sandbox_spawn_denied")) steps.push("Run codex_preflight_project_run for the affected cwd and sandbox before retrying the long workflow.");
  if (has("workflow_recoverable_candidate_found")) steps.push("Review workflowObservation.candidatePlans and adopt the valid candidate before approving execution.");
  if (has("app_server_stdout_closed", "app_server_not_running", "app_server_exited")) {
    steps.push("Inspect recent MCP log lines and app_server_events around the last processGeneration.");
  }
  if (has("terminal_reconcile_stuck")) {
    steps.push("Run codex_repair_issue(action='reconcile_operations_with_tracked_turns', dry_run=true) for the scoped operation, then execute once if the preview only affects that operation.");
  }
  if (has("stale_turn", "stale_operation")) steps.push("Check affected durable operation/turn status before running the recommended dry-run repair.");
  if (has("pending_interaction_stale", "pending_approval", "pending_user_input")) steps.push("List pending interactions and answer or expire the stale requests.");
  if (has("path_casing_mismatch", "kb_history_stale", "hook_history", "catalog_stale")) {
    steps.push("Refresh catalog/history and verify the project path casing used by the MCP client.");
  }
  if (!steps.length) steps.push("Collect diagnostics again with include_logs=true if the issue is still visible.");
  return steps;
}

function parse_log_line(line: string, max_chars: number): Payload {
  const text = redact_text(line, { max_chars });
  const severity = ["CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"].find(level => (" " + text + " ").includes(" " + level + " "));
  return { severity: severity?.toLowerCase() ?? "info", message: text, raw: text };
}

export function read_log_files(log_path: string, { limit, severity, max_line_chars = 4000 }: {
  limit: number; severity?: string | null; max_line_chars?: number;
}): Payload[] {
  const lines: Payload[] = [];
  for (let i = 5; i >= 0; i--) {
    const path = i ? log_path + "." + i : log_path;
    let content: string;
    try { content = readFileSync(path, "utf8"); } catch { continue; }
    const parts = content.split(/\r\n|[\r\n]/);
    if (parts.at(-1) === "") parts.pop();
    for (const line of parts) {
      const entry = parse_log_line(line, max_line_chars);
      if (!severity || entry.severity === severity) lines.push({ ...entry, path });
    }
    if (limit > 0 && lines.length > limit) lines.splice(0, lines.length - limit);
  }
  return lines;
}

export function event_to_tool(row: Payload, { include_payload, max_payload_chars = 8000 }: {
  include_payload: boolean; max_payload_chars?: number;
}): Payload {
  let payload: Payload = {};
  if (include_payload) {
    try {
      const loaded: unknown = JSON.parse(row.payload_json || "{}");
      if (isObject(loaded)) payload = redact_payload(loaded, { max_string_chars: max_payload_chars });
    } catch {
      payload = { raw: redact_text(row.payload_json, { max_chars: max_payload_chars }) };
    }
  }
  return {
    id: row.id ?? null, direction: row.direction ?? null, jsonrpcId: row.jsonrpc_id ?? null, method: row.method ?? null,
    threadId: row.thread_id ?? null, turnId: row.turn_id ?? null, processGeneration: row.process_generation ?? null,
    receivedAt: row.received_at ?? null, payload: include_payload ? payload : null,
  };
}
