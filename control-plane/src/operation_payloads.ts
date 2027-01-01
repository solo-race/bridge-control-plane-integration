import {
  isObject, json_loads_dict, optional_string, parse_iso, required_string, safe_codex_timestamp,
  truncate_text, type Payload,
} from "./common.js";
import { type CodexMcpError, invalid_argument } from "./errors.js";
import { plan_quality_payload } from "./plan_quality.js";
import {
  OPERATION_STARTABLE_STATUSES, OPERATION_TERMINAL_STATUSES, TURN_ACTIVE_STATUSES,
  TURN_COMPLETION_OBSERVED_STATUSES,
} from "./statuses.js";
import { PI_SELECTION_FIELDS, runtime_policy_public_fields, safe_digest } from "./tool_inputs.js";

function hasValue(value: unknown): boolean {
  // A persisted empty list/dictionary is not evidence of an interaction or report.
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

export function normalize_turn_status(status: unknown): string {
  return String(status || "").trim().toLowerCase() || "unknown";
}

export function terminal_evidence_from_status(status: unknown, { source, observed_at, method }: {
  source: string; observed_at: unknown; method: string;
}): Payload {
  const trusted = TURN_COMPLETION_OBSERVED_STATUSES.has(normalize_turn_status(status)) && hasValue(observed_at);
  return {
    trusted, source: trusted ? source : null, method: trusted ? method : null,
    observedAt: trusted ? observed_at : null,
  };
}

export function turn_status_has_trusted_terminal_evidence(status: Payload | null | undefined): boolean {
  if (!isObject(status) || !TURN_COMPLETION_OBSERVED_STATUSES.has(normalize_turn_status(status.status))) return false;
  if (isObject(status.terminalEvidence)) return hasValue(status.terminalEvidence.trusted);
  return hasValue(status.completedAt || status.completed_at) && hasValue(status.completionObserved);
}

export function fallback_terminal_should_replace_live(
  live: Payload | null | undefined, fallback: Payload | null | undefined,
): boolean {
  if (!turn_status_has_trusted_terminal_evidence(fallback)) return false;
  if (!isObject(live)) return true;
  const status = String(live.status || "").trim().toLowerCase();
  if (["waiting_for_approval", "waiting_for_user_input"].includes(status) || hasValue(live.pendingInteractions)) {
    return false;
  }
  if (turn_status_has_trusted_terminal_evidence(live)) {
    // A hook or transcript can correct a generic completion to a failure, never vice versa.
    return status === "completed" && fallback?.status !== "completed" &&
      TURN_COMPLETION_OBSERVED_STATUSES.has(fallback?.status);
  }
  if (live.source === "live" && TURN_ACTIVE_STATUSES.has(status)) return false;
  return live.source !== "live" || ["unknown", "unknown_after_app_server_exit", "ready"].includes(status);
}

export function mark_recovered_terminal_evidence(status: Payload): void {
  if (isObject(status.terminalEvidence) && status.terminalEvidence.trusted) {
    status.terminalEvidence.recovered = true;
  }
  status.completion_observed = true;
  status.completionObserved = true;
}

export function merge_turn_messages(live: Payload, fallback: Payload, { source }: { source: string }): Payload {
  const messages = hasValue(fallback.latestMessages) ? fallback.latestMessages
    : hasValue(fallback.last_messages) ? fallback.last_messages : [];
  return {
    ...live, latestMessages: messages, last_messages: messages,
    hasMore: Object.hasOwn(fallback, "hasMore") ? fallback.hasMore : live.hasMore ?? null, source,
  };
}

// Thread setup can fail authoritatively before there is a turn to observe.
// Keep only a typed policy refusal or an explicit thread RPC rejection; a
// timeout, an error string or a failed operation label alone proves nothing.
function rejection_receipt({ code, field, method }: Payload): Payload | null {
  if (code === "CODEX_PERMISSION_DENIED") {
    return { code, ...((field === "sandbox" || field === "approval_policy") && { field }) };
  }
  if (code === "CODEX_SEND_FAILED" && ["thread/start", "thread/resume", "thread/fork"].includes(method)) {
    return { code, method };
  }
  return null;
}

export function pre_turn_rejection(error: CodexMcpError): Payload {
  const receipt = rejection_receipt({
    code: error.code, field: error.details.field, method: error.details.rpcRejected === true && error.details.method,
  });
  return receipt ? { execution_json: JSON.stringify({ preTurnRejection: receipt }) } : {};
}

export function operation_reconciliation_state(operation: Payload, turn_status: Payload | null): Payload {
  if (!turn_status && !operation.turn_id && operation.status === "failed" && operation.phase === "failed"
    && parse_iso(operation.completed_at) != null) {
    const stored = json_loads_dict(operation.execution_json).preTurnRejection;
    const rejection = isObject(stored) && rejection_receipt(stored);
    if (rejection) return {
      trustedTerminal: true, terminalEvidenceSource: "operation.pre_turn_rejection", terminalEvidenceRecovered: false,
      terminalEventAt: operation.completed_at, statusCorrected: false, preTurnRejection: rejection,
    };
  }
  const evidence = turn_status?.terminalEvidence;
  return {
    trustedTerminal: turn_status_has_trusted_terminal_evidence(turn_status),
    terminalEvidenceSource: evidence?.source ?? null,
    terminalEvidenceRecovered: hasValue(evidence?.recovered),
    terminalEventAt: evidence?.observedAt ?? null,
    statusCorrected: hasValue(operation._status_corrected),
  };
}

const requestKeys = [
  "project_id", "runner", "chat_id", "thread_id", "source_thread_id", "expected_turn_id", "workflow_id",
  "title", "cwd", "model", "reasoning_effort", ...PI_SELECTION_FIELDS, "fork_config", "ephemeral",
  "output_schema_hash", "collaboration_mode", "approval_policy", "sandbox", "force", "timeout_seconds",
  "first_message_max_chars",
].sort();

export function operation_request_payload(args: Payload, { operation_type, message }: {
  operation_type: string; message: string | null;
}): Payload {
  const payload: Payload = { operation_type };
  if (message != null && message !== "") payload.message = message;
  for (const key of requestKeys) {
    if (args[key] != null && args[key] !== "") payload[key] = args[key];
  }
  return payload;
}

function publicRequest(payload: Payload): Payload {
  return Object.fromEntries(Object.entries(payload).filter(([key]) => !key.startsWith("_")));
}

export function operation_client_request_id(payload: Payload): string {
  return "auto:" + safe_digest(publicRequest(payload));
}

export function operation_request_from_row(row: Payload): Payload {
  return json_loads_dict(row.request_json);
}

export function operation_tool_args(payload: Payload): Payload {
  const args: Payload = { ...payload };
  delete args.operation_type;
  delete args.client_request_id;
  return args;
}

const operationFields = [
  "operation_id", "client_request_id", "operation_type", "status", "phase", "project_id", "chat_id", "thread_id",
  "turn_id", "workflow_id", "cwd", "title", "attempt_count", "max_attempts", "next_attempt_at", "created_at",
  "updated_at", "started_at", "completed_at", "last_error",
];

function aliases(row: Payload, fields: string[]): Payload {
  const result: Payload = {};
  for (const key of fields) {
    const camel = key.replace(/_([a-z])/g, (_, initial: string) => initial.toUpperCase());
    result[key] = result[camel] = row[key] ?? null;
  }
  return result;
}

function roundedSimilarity(value: number): number {
  // Exact half-way cases at 4 decimal places have denominator 32 in binary.
  // Match round-to-even rather than toFixed's rounding away from zero.
  const scaled = value * 10_000;
  if (Number.isInteger(value * 32) && Math.abs(scaled % 1) === 0.5) return Math.round(scaled / 2) * 2 / 10_000;
  return Number(value.toFixed(4));
}

export function operation_row_to_tool(row: Payload): Payload {
  const request = operation_request_from_row(row);
  const stored = json_loads_dict(row.result_json);
  const result: Payload = {
    ok: true, ...aliases(row, operationFields),
    latestReportHash: row.latest_report_hash ?? null,
    appServerGeneration: row.app_server_generation ?? null,
    request: publicRequest(request),
  };
  if (isObject(request._output_schema_state)) {
    result.outputSchemaState = { ...request._output_schema_state };
  } else if (request.output_schema_hash) {
    result.outputSchemaState = {
      provided: true, applied: true, source: "request", parseStatus: "pending",
      schemaHash: request.output_schema_hash,
    };
  }
  if (isObject(request._input_item_state)) result.inputItemState = { ...request._input_item_state };
  if (isObject(request._runtime_policy)) Object.assign(result, runtime_policy_public_fields(request._runtime_policy));
  if (request.original_operation_type) result.originalOperationType = request.original_operation_type;
  const dedup = request._dedup_metadata;
  if (isObject(dedup) && hasValue(dedup)) {
    Object.assign(result, {
      deduplicated: true, dedupAction: "continued_existing_chat",
      duplicateOfSubmissionId: dedup.duplicateOfSubmissionId ?? null,
      similarity: roundedSimilarity(Number(dedup.similarity || 0)),
      existingOperationId: dedup.existingOperationId ?? null,
      existingChatId: dedup.existingChatId ?? null,
      existingThreadId: dedup.existingThreadId ?? null,
      existingTurnId: dedup.existingTurnId ?? null,
      existingStatus: dedup.existingStatus ?? null,
    });
    result.originalOperationType ??= dedup.originalOperationType ?? null;
  }
  if (row.operation_type === "steer_turn") {
    const state = isObject(stored.steerState) ? stored.steerState : {};
    result.steerState = {
      accepted: Boolean(state.accepted || row.result_json),
      targetThreadId: state.targetThreadId || row.thread_id || (request.thread_id ?? null),
      targetTurnId: state.targetTurnId || row.turn_id || (request.expected_turn_id ?? null),
      clientUserMessageId: state.clientUserMessageId || request._client_user_message_id || (request.client_user_message_id ?? null),
      dispatchingAt: request._steer_dispatching_at ?? null,
      sentAt: request._steer_sent_at ?? null,
      acknowledgedAt: state.acknowledgedAt ?? null,
      rejectedAt: request._steer_rejected_at ?? null,
    };
  }
  if (row.operation_type === "fork_thread") {
    const state = isObject(stored.forkState) ? stored.forkState : {};
    result.forkState = {
      accepted: Boolean(state.accepted || row.thread_id),
      sourceThreadId: state.sourceThreadId || (request.source_thread_id ?? null),
      forkedThreadId: state.forkedThreadId || (row.thread_id ?? null),
      hasInitialMessage: Boolean(state.hasInitialMessage || optional_string(request.message)),
      cwd: state.cwd || row.cwd || (request.cwd ?? null),
      model: state.model || (request.model ?? null),
      ephemeral: Boolean(state.ephemeral || request.ephemeral),
      turnId: state.turnId || (row.turn_id ?? null),
      startAttempted: Boolean(state.startAttempted || request._fork_start_attempted),
      startAttemptedAt: state.startAttemptedAt || (request._fork_start_attempted_at ?? null),
      ambiguous: Boolean(state.ambiguous) ||
        (Boolean(request._fork_start_attempted) && !row.thread_id && row.status === "unknown_after_app_server_exit"),
    };
  }
  if (row.operation_type === "review_start") {
    const state = isObject(stored.reviewState) ? stored.reviewState : {};
    const target = isObject(state.target) ? state.target : request._review_target;
    result.reviewState = {
      accepted: Boolean(state.accepted || row.turn_id),
      sourceThreadId: state.sourceThreadId || request._review_source_thread_id || (request.thread_id ?? null),
      reviewThreadId: row.thread_id || (state.reviewThreadId ?? null),
      reviewTurnId: row.turn_id || (state.reviewTurnId ?? null),
      target: isObject(target) ? target : null,
      delivery: state.delivery || request._review_delivery || (request.delivery ?? null),
      startAttempted: Boolean(request._review_start_attempted),
    };
  }
  return result;
}

export function stable_mtime_ns(updated_at: string | null | undefined): bigint {
  const ms = parse_iso(updated_at);
  if (ms == null) return 0n;
  // Preserve the legacy cache fingerprint: timestamp() rounds to a double
  // number of seconds *before* converting to nanoseconds.
  const fraction = updated_at?.match(/\.(\d+)/)?.[1] ?? "";
  const us = ms * 1000 + Number(fraction.padEnd(6, "0").slice(3, 6));
  return BigInt(Math.trunc((us / 1e6) * 1e9));
}

export function operation_next_action(payload: Payload): string {
  const { status } = payload;
  if (status === "queued") return "wait_for_background_worker";
  if (status === "waiting_for_approval" || status === "waiting_for_user_input") return "answer_pending_interaction";
  if (status === "running") return payload.runner === "pi_rpc" ? "poll_operation_status" : "poll_turn_status";
  if (status === "completed") {
    if (payload.operationType === "fork_thread" && !payload.turnId) return "read_forked_thread";
    if (hasValue(payload.finalReport)) return "read_final_report";
    if (payload.sessionResult?.source === "plan") return "read_plan_artifact";
    return hasValue(payload.sessionResult) ? "inspect_session_result" : "none";
  }
  if (status === "orphaned" && (payload.turnId || payload.threadId)) return "poll_history";
  return OPERATION_TERMINAL_STATUSES.has(status) ? "inspect_diagnostics" : "poll_operation_status";
}

export function operation_poll_after({ status }: Payload): number {
  if (OPERATION_STARTABLE_STATUSES.has(status)) return 2;
  if (status === "waiting_for_approval" || status === "waiting_for_user_input") return 10;
  return status === "running" ? 15 : 0;
}

export function extract_turn_id(result: Payload): string | null {
  return result.turnId || (result.turn?.id ?? null);
}

export function extract_thread_id(result: Payload): string | null {
  return result.threadId || result.id || (result.thread?.id ?? null);
}

export function extract_review_thread_id(result: Payload): string | null {
  return result.reviewThreadId || result.review_thread_id || extract_thread_id(result);
}

export function extract_review_turn_id(result: Payload): string | null {
  const id = result.reviewTurnId || result.review_turn_id ||
    result.reviewTurn?.id || result.reviewTurn?.turnId || result.review_turn?.id || result.review_turn?.turnId ||
    result.review?.turn?.id || result.review?.turnId;
  return id ? String(id) : extract_turn_id(result);
}

export function review_target_from_args(args: Payload): Payload {
  const target_type = required_string(args, "target_type");
  switch (target_type) {
    case "uncommitted_changes": return { type: "uncommittedChanges" };
    case "base_branch": return { type: "baseBranch", branch: required_string(args, "base_branch") };
    case "commit": {
      const title = optional_string(args.commit_title);
      return { type: "commit", sha: required_string(args, "commit_sha"), ...(title ? { title } : {}) };
    }
    case "custom": return { type: "custom", instructions: required_string(args, "instructions") };
    default: throw invalid_argument("Unsupported review target_type.", { target_type });
  }
}

export function review_turn_initial_status(turn: Payload | null): string {
  const status = normalize_turn_status(turn?.status?.type ?? turn?.status);
  if (["completed", "complete", "done"].includes(status)) return "completed";
  if (["failed", "error"].includes(status)) return "failed";
  return ["interrupted", "cancelled", "canceled", "aborted"].includes(status) ? status : "running";
}

export function review_target_label(target: Payload): string {
  switch (target.type) {
    case "baseBranch": return ("Code review against base branch " + (target.branch || "")).trim();
    case "commit": {
      const title = optional_string(target.title);
      return ("Code review for commit " + (target.sha || "") + (title ? ": " + title : "")).trim();
    }
    case "custom": return "Code review with custom instructions";
    default: return "Code review for uncommitted changes";
  }
}

export function operation_review_start_attempted(operation: Payload): boolean {
  return hasValue(operation_request_from_row(operation)._review_start_attempted);
}

export function plans_to_tool(rows: Payload[], max_chars: number) {
  const plans = rows.map(row => plan_row_to_tool(row, max_chars));
  // A chat page can span turns. Keep its last completed turn, then use
  // the same per-turn plan as approval, regardless of preview insertion order.
  const turn = rows.findLast(row => row.status === "completed") ?? rows.at(-1);
  const latestIndex = rows.findIndex(row => row.turn_id === turn?.turn_id && row.is_latest);
  return { plans, latestPlan: plans[latestIndex] ?? null, latestIndex };
}

function plan_row_to_tool(row: Payload, max_chars: number): Payload {
  const raw = String(row.text || "");
  const [text, meta] = truncate_text(raw, max_chars);
  const [created_at, created] = safe_codex_timestamp(row.created_at);
  const [updated_at, updated] = safe_codex_timestamp(row.updated_at);
  const [completed_at, completed] = safe_codex_timestamp(row.completed_at);
  const quality = plan_quality_payload(raw, row.payload_json);
  return {
    ...aliases(row, ["item_id", "thread_id", "turn_id", "status"]),
    markdown: text, text, created_at, createdAt: created_at, updated_at, updatedAt: updated_at,
    completed_at, completedAt: completed_at, timestampCorrected: created || updated || completed,
    truncated: Boolean(meta.truncated), originalChars: meta.original_chars, planQuality: quality.quality, ...quality,
  };
}
