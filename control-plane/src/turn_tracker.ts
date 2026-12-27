import {
  canonical_json, isObject, json_loads_dict, now_iso, optional_string, safe_codex_timestamp, sha256,
  staleness_seconds, type Payload,
} from "./common.js";
import { path_key } from "./config.js";
import { observed_action, type ObservedAction } from "./execution_evidence.js";
import { execution_json } from "./execution_observation.js";
import { interaction_row_to_tool } from "./pending_interactions.js";
import { plan_quality_payload } from "./plan_quality.js";
import { assistant_text, execution_output_source, keep_settled_turn, nonblank, tracked_result } from "./session_result.js";
import {
  TURN_ACTIVE_STATUSES as ACTIVE_STATUSES, TURN_COMPLETION_OBSERVED_STATUSES as COMPLETION_OBSERVED_STATUSES,
  TURN_TERMINAL_STATUSES as TERMINAL_STATUSES,
} from "./statuses.js";
import type { McpStorage } from "./storage.js";

const FAILURE_STATUSES = new Set([...COMPLETION_OBSERVED_STATUSES].filter(status => status !== "completed"));
export const WAITING_FOR_CLIENT_ERROR = "Waiting for MCP client response.";
const ITEM_STATUS_PROGRESS_METHODS = new Set(["item/started", "item/created", "item/updated", "item/completed", "item/failed", "item/status/updated"]);
const TOOLS = new Set(["commandExecution", "mcpToolCall", "dynamicToolCall", "collabAgentToolCall",
  "webSearch", "fileChange", "imageGeneration"]);

function progress_stage(method: string, params: Payload): string | undefined {
  if (method.startsWith("item/commandExecution/") || TOOLS.has(params.item?.type)) {
    if (method.endsWith("/completed") || method.endsWith("/failed")) return "waiting_for_model";
    if (params.background === true || params.item?.background === true) return "background";
    return "executing_tool";
  }
  if (method.startsWith("item/agentMessage/") || method.startsWith("item/reasoning/")) return "generating";
  return undefined;
}

function streamed_action(method: string, params: Payload, id: string | null) {
  const command = method.startsWith("item/commandExecution/");
  const item = command ? params : params.item;
  if (!isObject(item)) return;
  const type = command ? "commandExecution" : item.type;
  switch (method) {
    case "item/started": case "item/commandExecution/started":
      // Some runtimes send the command only at start, and only the exit at
      // completion. Keep a correlated label, never a speculative success.
      if (id) return observed_action({ id, type, command: item.command });
      return;
    case "item/completed": case "item/commandExecution/completed":
    case "item/failed": case "item/commandExecution/failed":
      return observed_action({ ...item, id, type }, method.endsWith("/failed"));
  }
}

function normalize_status(raw: unknown): string {
  const value = isObject(raw) ? raw.type || raw.status || raw.state : raw;
  const status = String(value || "").trim().toLowerCase();
  switch (status) {
    case "idle": case "complete": case "done": return "completed";
    case "in_progress": case "inprogress": case "started": return "running";
    case "canceled": return "cancelled";
    case "interrupt": return "interrupted";
    case "error": return "failed";
    default: return status || "unknown";
  }
}

function event_status(method: string, params: Payload): string | null {
  const status = params.status ?? params.turn?.status;
  switch (method) {
    case "turn/completed": return normalize_status(status || "completed");
    case "turn/aborted": case "turn/cancelled": case "turn/canceled": return "aborted";
    case "turn/interrupted": return "interrupted";
    case "turn/error": case "turn/failed": return "failed";
    case "item/tool/requestUserInput": case "tool/requestUserInput": return "waiting_for_user_input";
    case "turn/started": case "turn/start": return "running";
    case "turn/updated": case "turn/status/updated": return status ? normalize_status(status) : null;
    default: return method.includes("requestApproval") || method === "mcpServer/elicitation/request" ? "waiting_for_approval" : null;
  }
}

function error_text(...candidates: unknown[]): string | null {
  for (const error of candidates) {
    const text = isObject(error) ? error.message : error;
    if (typeof text === "string" && text) return text;
  }
  return null;
}

function item_matches(item: Payload, thread_id: string, turn_id: string): boolean {
  return (!("threadId" in item) || item.threadId === thread_id) && (!("turnId" in item) || item.turnId === turn_id);
}

function incomplete(item: Payload): boolean {
  const status = normalize_status(item.status);
  return ACTIVE_STATUSES.has(status) || FAILURE_STATUSES.has(status);
}

function ms_to_iso(value: unknown): string | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n > 1e17 ? n / 1e6 : n > 1e14 ? n / 1e3 : n > 1e11 ? n : n * 1e3;
  return ms < Date.UTC(10000, 0, 1) ? now_iso(ms).replace(".000000+", "+") : null;
}

function stable_hash(value: unknown) { return sha256(canonical_json(value)); }

function safe_int(value: unknown, fallback = 0) {
  if (value == null || value === "") return fallback;
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
}

function truncate(text: string | null | undefined, max_chars: number, marker = "..."): string | null {
  if (text == null) return null;
  if (text.length <= max_chars) return text;
  const chars = Array.from(text);
  return chars.length > max_chars ? chars.slice(0, Math.max(0, max_chars - marker.length)).join("").trimEnd() + marker : text;
}

function journal_text(raw: unknown, max_chars: number): string | null {
  if (raw == null || raw === "") return null;
  const text = String(raw)
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, "[redacted]")
    .replace(/\b(api[_-]?key|token|password|secret)\s*[:=]\s*\S+/gi, "$1=[redacted]");
  return truncate(text, max_chars, "\n[message truncated by hook history]");
}

function safe_metadata(value: unknown): unknown {
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !["diff", "payload", "toolCall", "toolOutput", "commandOutput"].includes(key))
      .map(([key, raw]) => [key, safe_metadata(raw)]));
  }
  if (Array.isArray(value)) return value.slice(0, 100).map(safe_metadata);
  return typeof value === "string" ? journal_text(value, 2000) : value;
}

function token_band(n?: number): string | null {
  if (n == null) return null;
  if (n <= 0) return "0";
  if (n < 1_000) return "<1k";
  if (n < 10_000) return "1k-10k";
  if (n < 100_000) return "10k-100k";
  return n < 1_000_000 ? "100k-1m" : "1m+";
}

function compact_token_usage(value: unknown): Payload | null {
  if (!isObject(value)) return null;
  if (value.precision === "coarse" && "totalTokensBand" in value) {
    // Never copy identity fields, even when a producer has marked a payload coarse.
    const { available, totalTokensBand, inputTokensBand, outputTokensBand, bucketCount } = value;
    return { available, precision: "coarse", totalTokensBand, inputTokensBand, outputTokensBand, bucketCount, identityRedacted: true };
  }
  const totals: Record<string, number> = {};
  let bucketCount = 0;
  function walk(raw: unknown) {
    if (Array.isArray(raw)) return raw.forEach(walk);
    if (!isObject(raw)) return;
    let bucket = false;
    for (const [key, count] of Object.entries(raw)) {
      if (["totalTokens", "inputTokens", "outputTokens"].includes(key)) {
        bucket = true;
        const n = safe_int(count, NaN);
        if (Number.isFinite(n)) totals[key] = Math.max(totals[key] || 0, n);
      }
      walk(count);
    }
    if (bucket) bucketCount++;
  }
  walk(value);
  return {
    available: Object.keys(totals).length > 0, precision: "coarse", totalTokensBand: token_band(totals.totalTokens),
    inputTokensBand: token_band(totals.inputTokens), outputTokensBand: token_band(totals.outputTokens),
    bucketCount, identityRedacted: true,
  };
}

function diff_stats(raw: unknown) {
  const diff = typeof raw === "string" ? raw : "";
  const lines = diff ? diff.split(/\r\n|\n|\r/) : [];
  if (lines.at(-1) === "") lines.pop();
  return {
    charCount: Array.from(diff).length, lineCount: lines.length,
    addedLineCount: lines.filter(line => line.startsWith("+") && !line.startsWith("+++")).length,
    removedLineCount: lines.filter(line => line.startsWith("-") && !line.startsWith("---")).length,
    fileMarkerCount: lines.filter(line => line.startsWith("diff --git ") || line.startsWith("+++ ")).length,
  };
}

function command_description(method: string, status: unknown) {
  const state = String(status || "").toLowerCase();
  if (method.includes("requestapproval")) return "Command requested approval.";
  if (method.includes("failed") || ["failed", "error"].includes(state)) return "Command failed.";
  if (method.includes("completed") || ["completed", "done"].includes(state)) return "Command completed.";
  return method.includes("started") || method.includes("created") ? "Command started." : "Command status updated.";
}

// A progress preview is deliberately not an execution journal. Never copy
// assistant deltas, raw diffs, tool payloads, commands or command output here.
function progress_preview(method: string, params: Payload, itemId: string | null) {
  const status = optional_string(params.status) || method.split("/").at(-1)!;
  const preview = (category: string, text: unknown, metadata: Payload, warning = false) =>
    ({ category, text, metadata, severity: warning ? "warning" : "info" });
  switch (method) {
    case "item/agentMessage/delta":
      return preview("assistant_delta_summary", "Assistant message delta received.", { itemId, deltaChars: Array.from(String(params.delta || "")).length });
    case "item/plan/delta": return preview("plan_delta", params.delta, { itemId });
    case "item/reasoning/summaryPartAdded": case "item/reasoning/summaryTextDelta":
      return preview("reasoning_summary", method.endsWith("Added") ? "Reasoning summary part added." : params.delta,
        { itemId, summaryIndex: params.summaryIndex ?? null });
    case "turn/diff/updated": return preview("diff_updated", "Turn diff updated.", diff_stats(params.diff));
    case "thread/tokenUsage/updated": return preview("token_usage", "Token usage updated.", { tokenUsage: compact_token_usage(params.tokenUsage) });
    case "model/rerouted": {
      const fromModel = optional_string(params.fromModel);
      const toModel = optional_string(params.toModel);
      const reason = optional_string(params.reason);
      return preview("model_reroute", `Model rerouted from ${fromModel || "?"} to ${toModel || "?"}: ${reason || "unknown"}`,
        { fromModel, toModel, reason });
    }
    case "warning": case "guardianWarning": return preview("warning", params.message, { warningType: method }, true);
    case "configWarning": return preview("warning", `${params.summary || ""}\n${params.details || ""}`.trim(),
      { warningType: method, path: journal_text(params.path, 1000), range: params.range ?? null }, true);
  }
  const lower = method.toLowerCase();
  if (lower.startsWith("item/command") || lower.includes("commandexecution")) {
    return preview("command_status", command_description(lower, params.status), {
      itemId: itemId || optional_string(params.item?.id), status: optional_string(params.status),
      exitCode: params.exitCode != null ? safe_int(params.exitCode) : null,
      durationMs: params.durationMs != null ? safe_int(params.durationMs) : null,
      outputBytes: typeof params.output === "string" ? Array.from(params.output).length : null,
    }, lower.includes("failed") || lower.includes("requestapproval"));
  }
  if (method.startsWith("review/") || method.startsWith("item/review")) {
    return preview("review_status", `Review event: ${status}.`, {
      itemId, status, reviewThreadId: optional_string(params.reviewThreadId), reviewTurnId: optional_string(params.reviewTurnId),
    });
  }
  if (ITEM_STATUS_PROGRESS_METHODS.has(method)) {
    const itemType = optional_string(params.item?.type) || optional_string(params.type);
    return preview("item_status", `Item ${itemType || "event"} ${status}.`, { itemId, itemType, status }, ["failed", "error"].includes(status));
  }
  return null;
}

export function progress_event_to_tool(row: Payload, max_chars = 2000): Payload {
  const text = truncate(row.text, max_chars);
  const metadata = isObject(row.metadata_json) ? { ...row.metadata_json } : json_loads_dict(row.metadata_json);
  if (isObject(metadata.tokenUsage)) metadata.tokenUsage = compact_token_usage(metadata.tokenUsage);
  const originalChars = Array.from(row.text || "").length;
  return {
    id: row.id, eventHash: row.event_hash, eventType: row.event_type, category: row.category, severity: row.severity,
    threadId: row.thread_id, turnId: row.turn_id, itemId: row.item_id, sequence: row.sequence, createdAt: row.created_at,
    text, metadata, truncated: !!row.truncated || originalChars > max_chars, originalChars, returnedChars: Array.from(text || "").length,
  };
}

interface ProgressOptions { progress_events?: number; progress_max_chars?: number }

export function turn_progress_status_fields(storage: McpStorage, turn_id: string,
  { progress_events = 10, progress_max_chars = 2000, thread_id }: ProgressOptions & { thread_id?: string } = {}): Payload {
  if (progress_events <= 0) return {};
  const rows = storage.list_tracked_turn_progress_events({ turn_id, thread_id, limit: progress_events });
  const summary = storage.tracked_turn_progress_summary(turn_id, { thread_id });
  const token = json_loads_dict(summary.tokenUsageEvent?.metadata_json);
  const convert = (row: Payload) => progress_event_to_tool(row, progress_max_chars);
  return {
    progressEvents: rows.map(convert), progressEventCount: summary.eventCount, latestProgressAt: summary.latestProgressAt,
    tokenUsage: compact_token_usage(token.tokenUsage),
    modelReroutes: summary.modelReroutes.map((row: Payload) => {
      const event = convert(row);
      const { fromModel, toModel, reason } = event.metadata;
      return { createdAt: event.createdAt, fromModel, toModel, reason, event };
    }),
    warnings: summary.warnings.map(convert),
  };
}

export function visible_turn_last_error(turn: Payload): string | null {
  // Older rows retain a stale wait indicator after successful completion.
  return turn.status === "completed" && [WAITING_FOR_CLIENT_ERROR, "Waiting for OpenClaw response."].includes(turn.last_error)
    ? null : turn.last_error ?? null;
}

export function latest_plan_item(plans: Payload[]): Payload | null {
  return plans.findLast(plan => plan.status === "completed") ?? plans.at(-1) ?? null;
}

function plan_to_tool(row: Payload, max_chars: number): Payload {
  const raw = String(row.text || "");
  const text = truncate(raw, max_chars);
  const quality = plan_quality_payload(raw, row.payload_json);
  return {
    item_id: row.item_id, itemId: row.item_id, thread_id: row.thread_id, threadId: row.thread_id,
    turn_id: row.turn_id, turnId: row.turn_id, status: row.status, markdown: text, text,
    created_at: row.created_at, createdAt: row.created_at, updated_at: row.updated_at, updatedAt: row.updated_at,
    completed_at: row.completed_at, completedAt: row.completed_at, truncated: Array.from(raw).length > max_chars,
    planQuality: quality.quality, ...quality,
  };
}

export interface RegisterTurn {
  turn_id: string; thread_id: string; chat_id?: string | null; project_id?: string | null; project_path?: string | null;
  status?: string; started_at?: string | null; user_message?: string | null; model?: string | null;
  permission_mode?: string | null; request_id?: string | null; process_generation?: number | null;
}
interface EventContext {
  turn_id: string; thread_id: string; received_at: string; payload: Payload; params: Payload; method: string; attributed: boolean;
}
type Waiter = (message: Payload | null) => void;

export class TurnTracker {
  readonly hook_history_enabled: boolean;
  readonly hook_history_max_text_chars: number;
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly active = new Map<string, string>();

  constructor(readonly storage: McpStorage, { hook_history_enabled = true, hook_history_max_text_chars = 20_000 } = {},
    private readonly current_generation?: () => number | null) {
    this.hook_history_enabled = hook_history_enabled;
    this.hook_history_max_text_chars = Math.max(1000, hook_history_max_text_chars);
  }

  register_turn(options: RegisterTurn): Payload {
    const { thread_id, turn_id, chat_id, project_id, project_path } = options;
    const current = this.storage.get_tracked_turn(turn_id);
    if (current && current.thread_id !== thread_id) throw new Error("Turn is already bound to another thread.");
    const generation = options.process_generation ?? this.current_generation?.();
    if (generation != null && current?.process_generation != null && current.process_generation !== generation)
      throw new Error("Turn is already bound to another app-server generation.");
    const status = current && TERMINAL_STATUSES.has(current.status) ? current.status : options.status ?? "running";
    const started_at = options.started_at || current?.started_at || now_iso();
    const updated_at = now_iso();
    this.storage.upsert_tracked_turn({
      ...current, turn_id, thread_id, chat_id, project_id, project_path, status, started_at, updated_at,
      execution_json: current?.execution_json ?? execution_json(current, { kind: "progress", method: "turn/start" }, updated_at),
      source: "app_server", accepted_at: current?.accepted_at || started_at, request_id: options.request_id || current?.request_id,
      process_generation: generation ?? current?.process_generation,
      last_event_seq: current?.last_event_seq || 0,
    });
    this.mirror_turn_started(options, status, started_at);
    if (ACTIVE_STATUSES.has(status)) this.active.set(thread_id, turn_id);
    return this.storage.get_tracked_turn(turn_id)!;
  }

  private owns(turn: Payload): boolean {
    return !this.current_generation || turn.process_generation === this.current_generation();
  }

  // Explicit failure can correct generic success. Replays cannot replace an
  // existing result, but a late item can fill a same-attempt empty settlement.
  private ignore_update(turn: Payload, status: string | null, items: unknown): boolean {
    if (!this.owns(turn) || turn.status === "unknown_after_app_server_exit") return true;
    if (!turn.completed_at) return false;
    // An interrupt racing a delivered result cannot retroactively cancel it.
    if (turn.status === "completed" && status === "interrupted" && turn.interrupt_json
      && tracked_result(turn, this.storage.get_tracked_turn_plans(turn.turn_id)).produced) return true;
    if (turn.status === "completed" && (!status || status === "completed")) {
      if (!Array.isArray(items) || !items.some(item => isObject(item) && item_matches(item, turn.thread_id, turn.turn_id)
        && !incomplete(item) && (execution_output_source(item)
          || (["agentMessage", "assistantMessage", "plan"].includes(item.type) && nonblank(item.text))))) return true;
      return tracked_result(turn, this.storage.get_tracked_turn_plans(turn.turn_id)).produced;
    }
    return keep_settled_turn(turn, status ?? "");
  }

  record_event(payload: Payload, { received_at = now_iso() } = {}): void {
    const params = isObject(payload.params) ? payload.params : isObject(payload.result) ? payload.result : {};
    const method = String(payload.method || "");
    let thread_id = String(params.threadId || params.reviewThreadId || params.sourceThreadId || params.thread?.id || "");
    const explicit = String(params.turnId || params.reviewTurnId || params.turn?.id || "");
    const active_id = this.active.get(thread_id);
    let turn_id = explicit || active_id;
    if (!turn_id) return;
    let current = this.storage.get_tracked_turn(turn_id);
    if (active_id && turn_id !== active_id && !current && !method.startsWith("turn/")) {
      const active = this.storage.get_tracked_turn(active_id);
      if (active && ACTIVE_STATUSES.has(active.status)) {
        turn_id = active_id;
        current = active;
      }
    }
    thread_id ||= current?.thread_id || "";
    if (!thread_id || (current && current.thread_id !== thread_id)) return;
    for (const item of [params.turn, params.item, params.plan]) {
      if (isObject(item) && !item_matches(item, thread_id, turn_id)) return;
    }
    const raw_turn = isObject(params.turn) ? params.turn : {};
    if ("id" in raw_turn && raw_turn.id !== turn_id) return;
    let status = event_status(method, params);
    if (status === "completed" && (raw_turn.error || params.error)) status = "failed";
    const evidence = method === "item/completed" ? [params.item] : status === "completed" ? raw_turn.items : null;
    if (current && this.ignore_update(current, status, explicit === turn_id && evidence)) return;
    if (!current) {
      this.storage.upsert_tracked_turn({
        turn_id, thread_id, process_generation: this.current_generation?.(), status: "running",
        started_at: ms_to_iso(raw_turn.startedAt) || received_at, updated_at: received_at,
      });
      current = this.storage.get_tracked_turn(turn_id);
    }

    // Unbound progress can be displayed on the active thread, but it cannot
    // prove delivery or settle that attempt.
    const attributed = explicit === turn_id;
    const event = { turn_id, thread_id, payload, params, method, received_at, attributed };
    if (attributed) this.record_plan_event(event);
    this.record_progress_event(event, current);
    this.record_assistant_message(event, current);

    if (!status || !attributed) return;
    const after = this.storage.get_tracked_turn(turn_id)!;
    const terminal = COMPLETION_OBSERVED_STATUSES.has(status);
    if (!terminal && !ACTIVE_STATUSES.has(status)) {
      this.storage.update_tracked_turn_status(turn_id, {
        status: after.status, updated_at: received_at, execution_json: execution_json(after, {
          kind: "unknown", reason: "unrecognized_turn_status", connection: "connected",
        }, received_at),
      });
      return;
    }
    if (!terminal && after.status.startsWith("waiting_for_") && status === "running") return;
    let final_message = null;
    let actions: ObservedAction[] = [];
    let result_source = null;
    if (terminal) {
      const items = this.record_turn_items(raw_turn, thread_id, turn_id, status, received_at);
      actions = items.actions;
      final_message = items.assistant || after.last_assistant_message;
      result_source = items.result_source;
    }
    const failed = FAILURE_STATUSES.has(status);
    const fields = {
      status, updated_at: received_at, completed_at: terminal ? after.completed_at || received_at : null, final_message,
      execution_json: execution_json(after, { kind: after.execution_json && after.status === status ? "probe" : "progress", method, actions }, received_at),
      last_assistant_message: final_message, result_source,
      last_error: failed ? error_text(raw_turn.error, params.error, params.message, params.reason) : null,
      clear_last_error: terminal && !failed,
    };
    this.storage.update_tracked_turn_status(turn_id, fields);
    this.mirror_turn_status({ ...fields, turn_id, thread_id, project_path: after.project_path });
    if (terminal) this.finish(turn_id, thread_id);
    else if (ACTIVE_STATUSES.has(status)) this.active.set(thread_id, turn_id);
  }

  record_thread_snapshot(payload: unknown, { received_at = now_iso(), method = "thread_snapshot" } = {}): boolean {
    if (!isObject(payload)) return false;
    const thread = isObject(payload.thread) ? payload.thread : payload;
    const thread_id = String(thread.id || thread.threadId || "");
    if (!thread_id || !Array.isArray(thread.turns)) return false;
    let recorded = false;
    for (const raw of thread.turns) {
      if (!isObject(raw)) continue;
      const turn_id = String(raw.id || raw.turnId || "");
      if (!turn_id || !item_matches(raw, thread_id, turn_id)) continue;
      let status = normalize_status(raw.status);
      // A generic idle indication alone does not settle an attempt. Older
      // snapshots can carry that alias alongside an actual completion time.
      if (method === "thread/read" && status === "completed" && raw.status !== "completed"
        && raw.status?.type !== "completed" && !ms_to_iso(raw.completedAt)) continue;
      if (status === "completed" && raw.error) status = "failed";
      const terminal = COMPLETION_OBSERVED_STATUSES.has(status);
      if (!terminal && !ACTIVE_STATUSES.has(status)) continue;
      const current = this.storage.get_tracked_turn(turn_id);
      if (current && (current.thread_id !== thread_id || this.ignore_update(current, status, raw.items))) continue;
      if (!terminal && current?.status.startsWith("waiting_for_")) status = current.status;
      const { assistant, result_source, actions } = this.record_turn_items(raw, thread_id, turn_id, status, received_at);
      const last_assistant_message = assistant || current?.last_assistant_message;
      const error = error_text(raw.error);
      const row = {
        ...current, turn_id, thread_id, chat_id: current?.chat_id || thread_id, status,
        started_at: ms_to_iso(raw.startedAt) || current?.started_at || received_at,
        updated_at: terminal ? received_at : current?.updated_at || received_at,
        completed_at: terminal ? current?.completed_at || ms_to_iso(raw.completedAt) || received_at : null,
        execution_json: (current || actions.length) ? execution_json(current, { kind: "probe", method, actions }, received_at) : null,
        final_message: status === "completed" ? last_assistant_message : current?.final_message,
        last_assistant_message, result_source, last_error: error || current?.last_error,
        clear_last_error: TERMINAL_STATUSES.has(status) && !error, source: "app_server", accepted_at: current?.accepted_at || received_at,
      };
      this.storage.upsert_tracked_turn(row);
      this.mirror_turn_status(row);
      if (terminal) this.finish(turn_id, thread_id);
      recorded = true;
    }
    return recorded;
  }

  // Snapshots and terminal notifications can be the only copy of an item.
  private record_turn_items(raw: Payload, thread_id: string, turn_id: string, status: string, received_at: string) {
    const actions: ObservedAction[] = [];
    let assistant: string | null = null;
    let result_source: string | null = null;
    if (Array.isArray(raw.items)) {
      for (const item of raw.items) {
        if (!isObject(item) || !item_matches(item, thread_id, turn_id)) continue;
        if (!ACTIVE_STATUSES.has(normalize_status(item.status)) && (TERMINAL_STATUSES.has(status) || item.status)) {
          const action = observed_action(item);
          if (action) actions.push(action);
        }
        if (incomplete(item)) continue;
        const completed = TERMINAL_STATUSES.has(status) || normalize_status(item.status) === "completed";
        if (completed) result_source = execution_output_source(item) || result_source;
        if (!nonblank(item.text)) continue;
        if (["agentMessage", "assistantMessage"].includes(item.type) && completed) assistant = item.text;
        if (item.type !== "plan") continue;
        this.storage.upsert_tracked_plan_item({
          item_id: String(item.id || turn_id + "-plan"), turn_id, thread_id,
          status: completed ? "completed" : "in_progress", text: item.text,
          created_at: ms_to_iso(raw.startedAt) || received_at, updated_at: received_at,
          completed_at: completed ? ms_to_iso(item.completedAt || raw.completedAt) || received_at : null,
          sequence: 0, payload_json: JSON.stringify(item),
        });
      }
    }
    return { assistant, result_source, actions };
  }

  private record_plan_event({ payload, params, method, turn_id, thread_id, received_at }: EventContext): void {
    const row = {
      turn_id, thread_id, created_at: received_at, sequence: safe_int(params.sequence), payload_json: JSON.stringify(payload),
      item_id: String(params.itemId || turn_id + "-plan"),
    };
    if (method === "item/plan/delta") {
      if (typeof params.delta === "string") {
        this.storage.append_tracked_plan_delta({ ...row, event_hash: stable_hash(payload), event_type: method, delta: params.delta });
      }
      return;
    }
    if (method === "turn/plan/updated") {
      const plan = isObject(params.plan) ? params.plan : {};
      const text = typeof params.plan === "string" ? params.plan : Object.keys(plan).length ? plan.text : params.text || params.markdown;
      if (typeof text === "string") {
        this.storage.upsert_tracked_plan_item({
          ...row, item_id: String(plan.id || row.item_id), status: normalize_status(params.status || plan.status || "in_progress"),
          text, updated_at: received_at, completed_at: null,
        });
      }
      return;
    }
    const item = params.item;
    if (!isObject(item) || item.type !== "plan" || typeof item.text !== "string") return;
    const completed = method === "item/completed" && !incomplete(item);
    this.storage.upsert_tracked_plan_item({
      ...row, item_id: String(item.id || row.item_id), status: completed ? "completed" : "in_progress",
      text: item.text, updated_at: received_at, completed_at: completed ? received_at : null,
    });
  }

  private record_progress_event({ payload, params, method, turn_id, thread_id, received_at, attributed }: EventContext,
    current: Payload | null): void {
    const item_id = optional_string(params.itemId || params.item?.id);
    const preview = progress_preview(method, params, item_id);
    if (!preview) return;
    let result_source: string | null = null;
    if (attributed) {
      if (method === "turn/diff/updated" && nonblank(params.diff)) result_source = "artifact";
      else if (method === "item/completed" && isObject(params.item)) result_source = execution_output_source(params.item);
      else if (method === "item/commandExecution/completed") result_source = execution_output_source({ ...params, type: "commandExecution" });
    }
    const action = attributed && !current?.completed_at ? streamed_action(method, params, item_id) : undefined;
    const sequence = safe_int(params.sequence);
    this.storage.record_tracked_turn_progress_event({
      event_hash: stable_hash({ payload, received_at }), turn_id, thread_id, event_type: method, item_id,
      execution_json: attributed && !current?.completed_at
        ? execution_json(current, { kind: "progress", stage: progress_stage(method, params), method, actions: action && [action] }, received_at) : null,
      category: preview.category, severity: preview.severity, result_source, created_at: received_at,
      sequence: preview.category === "reasoning_summary" ? safe_int(params.summaryIndex, sequence) : sequence,
      text: journal_text(preview.text, this.hook_history_max_text_chars),
      metadata_json: canonical_json(safe_metadata(preview.metadata), true),
      truncated: Array.from(String(preview.text ?? "")).length > this.hook_history_max_text_chars,
    });
  }

  private record_assistant_message({ payload, params, method, turn_id, thread_id, received_at, attributed }: EventContext, prior: Payload | null) {
    const item = params.item;
    if (!isObject(item) || !["agentMessage", "assistantMessage"].includes(item.type) ||
        !["item/created", "item/completed"].includes(method) || !nonblank(item.text) || incomplete(item)) return;
    const message = {
      event_hash: stable_hash(payload), turn_id, thread_id, role: "assistant", text: item.text,
      created_at: String(params.createdAt || params.created_at || received_at), sequence: safe_int(params.sequence),
      event_type: item.type, payload_json: JSON.stringify(payload),
    };
    if (!this.storage.record_tracked_turn_message(message, { attributed })) return;
    if (attributed && this.hook_history_enabled) {
      this.record_hook_message({
        message_id: `app-server:${turn_id}:assistant:${message.event_hash.slice(0, 16)}`,
        event_hash: message.event_hash, thread_id, turn_id, project_path: prior?.project_path, role: "assistant", text: item.text,
        created_at: message.created_at, sequence: message.sequence, hook_event_name: item.type, text_kind: "assistant_visible",
      });
      this.storage.commit();
    }
    if (attributed && ["accepted", "started", "running", ""].includes(prior?.status || "")) {
      this.storage.update_tracked_turn_status(turn_id, { status: "first_message_received", updated_at: received_at });
    }
    this.resolve_first_message(turn_id, message);
  }

  async wait_first_message(turn_id: string, timeout_seconds: number): Promise<[Payload | null, boolean]> {
    const turn = this.storage.get_tracked_turn(turn_id);
    const message = this.storage.get_last_tracked_turn_messages(turn_id, 1, turn?.thread_id).at(-1);
    if (message) return [message, false];
    if (TERMINAL_STATUSES.has(turn?.status)) return [null, false];
    return new Promise(resolve => {
      const waiters = this.waiters.get(turn_id) ?? new Set<Waiter>();
      this.waiters.set(turn_id, waiters);
      const waiter = (message: Payload | null) => { clearTimeout(timer); resolve([message, false]); };
      const timer = setTimeout(() => {
        waiters.delete(waiter);
        if (!waiters.size) this.waiters.delete(turn_id);
        resolve([null, true]);
      }, timeout_seconds * 1000);
      waiters.add(waiter);
    });
  }

  private resolve_first_message(turn_id: string, message: Payload | null) {
    const waiters = this.waiters.get(turn_id);
    this.waiters.delete(turn_id);
    waiters?.forEach(resolve => resolve(message));
  }

  private finish(turn_id: string, thread_id: string) {
    if (this.active.get(thread_id) === turn_id) this.active.delete(thread_id);
    this.resolve_first_message(turn_id, null);
  }

  get_turn_status(turn_id: string, options: ProgressOptions & { last_messages: number; message_max_chars: number }): Payload | null {
    const turn = this.storage.get_tracked_turn(turn_id);
    if (!turn) return null;
    const { last_messages, message_max_chars } = options;
    const messages = this.storage.get_last_tracked_turn_messages(turn_id, last_messages, turn.thread_id).map(row => ({
      role: row.role, created_at: row.created_at, createdAt: row.created_at, eventType: row.event_type,
      sequence: row.sequence, text: truncate(row.text, message_max_chars),
    }));
    const status = normalize_status(turn.status);
    const completion_observed = COMPLETION_OBSERVED_STATUSES.has(status);
    const [completed_at, completed_corrected] = safe_codex_timestamp(turn.completed_at);
    const [updated_at, updated_corrected] = safe_codex_timestamp(turn.updated_at);
    const [started_at, started_corrected] = safe_codex_timestamp(turn.started_at);
    const trusted = completion_observed && !!completed_at;
    const final_message = trusted && status === "completed" ? truncate(assistant_text(turn), message_max_chars) : null;
    const pending = this.storage.pending_for_turn(turn).map(interaction_row_to_tool);
    const raw_plans = this.storage.get_tracked_turn_plans(turn_id);
    const plans = raw_plans.map(row => plan_to_tool(row, message_max_chars));
    return {
      ok: true, thread_id: turn.thread_id, threadId: turn.thread_id, turn_id, turnId: turn_id,
      chat_id: turn.chat_id, chatId: turn.chat_id, project_id: turn.project_id, projectId: turn.project_id,
      status, completion_observed, completionObserved: completion_observed,
      terminalEvidence: {
        trusted, source: trusted ? "app_server" : null, method: trusted ? "turn_lifecycle_event" : null,
        observedAt: trusted ? completed_at : null, timestampCorrected: completed_corrected,
      },
      started_at, startedAt: started_at, updated_at, updatedAt: updated_at, completed_at, completedAt: completed_at,
      timestampCorrected: completed_corrected || updated_corrected || started_corrected,
      last_messages: messages, latestMessages: messages,
      hasMore: this.storage.count_tracked_turn_messages(turn_id, turn.thread_id) > messages.length,
      lastEventSeq: turn.last_event_seq || 0, requestId: turn.request_id, processGeneration: turn.process_generation,
      lastError: visible_turn_last_error(turn), final_message, finalMessage: final_message, plans, latestPlan: latest_plan_item(plans),
      pending_interactions: pending, pendingInteractions: pending, source: turn.source || "storage",
      appServerGeneration: turn.process_generation, stalenessSeconds: staleness_seconds(turn.updated_at),
      ...(trusted ? { sessionResult: tracked_result(turn, raw_plans) } : {}),
      ...turn_progress_status_fields(this.storage, turn_id, { ...options, thread_id: turn.thread_id }),
    };
  }

  running_turns(generation?: number) { return this.storage.get_running_tracked_turns(generation); }

  mark_active_turns_unknown({ process_generation, reason, disconnected = false, exitCode = null, signal = null }: {
    process_generation: number; reason: string; disconnected?: boolean; exitCode?: number | null; signal?: string | null;
  }): void {
    const { storage } = this;
    const at = now_iso(), status = "unknown_after_app_server_exit";
    const event = disconnected
      ? { kind: "unknown", reason: "app_server_disconnected", connection: "disconnected" } as const
      : { kind: "exit", reason: "app_server_exit", exitCode, signal } as const;
    const turns = storage.transaction(() => {
      const active = storage.get_running_tracked_turns(process_generation);
      for (const turn of active) {
        storage.update_tracked_turn_status(turn.turn_id, {
          status: disconnected ? turn.status : status, updated_at: at, completed_at: disconnected ? null : at,
          last_error: reason, execution_json: execution_json(turn, event, at),
        });
      }
      // A disconnect alone does not free any claim. On actual exit this
      // generation also owns requests lost between turn/start and its receipt.
      const operations = storage.all(`SELECT * FROM codex_operations WHERE app_server_generation = ?
        AND status IN (${[...ACTIVE_STATUSES].map(() => "?")})`, [process_generation, ...ACTIVE_STATUSES]);
      for (const row of operations) {
        const unbound = !row.turn_id && json_loads_dict(row.execution_json).requestId != null;
        if (!unbound && (disconnected || !active.some(t => t.turn_id === row.turn_id && t.thread_id === row.thread_id))) continue;
        const { operation_id } = row;
        storage.update_operation(operation_id, {
          updated_at: at, last_error: reason,
          ...(unbound ? { execution_json: execution_json(row, event, at) } : {}),
          ...(!disconnected ? { status, phase: status, completed_at: at, lease_owner: null, lease_expires_at: null } : {}),
        });
        if (disconnected) continue;
        storage.update_prompt_submission_by_operation(operation_id, { status, updated_at: at });
        storage.update_operation_scheduling(operation_id, {
          queue_status: status, queued_reason: null, updated_at: at, slot_claim: { claimed: false },
        });
        storage.release_resource_locks_for_operation(operation_id);
      }
      return active;
    });
    if (!disconnected) for (const turn of turns) this.finish(turn.turn_id, turn.thread_id);
  }

  mark_pending_interaction(method: string, params: Payload): void {
    const turn_id = String(params.turnId || this.active.get(params.threadId) || "");
    if (!turn_id) return;
    const turn = this.storage.get_tracked_turn(turn_id);
    if (!turn || !this.owns(turn) || (params.threadId && turn.thread_id !== params.threadId) || TERMINAL_STATUSES.has(turn.status)) return;
    const status = ["item/tool/requestUserInput", "tool/requestUserInput"].includes(method) ? "waiting_for_user_input" : "waiting_for_approval";
    const at = now_iso();
    this.storage.update_tracked_turn_status(turn_id, {
      status, updated_at: at, last_error: WAITING_FOR_CLIENT_ERROR,
      execution_json: execution_json(turn, { kind: "progress", method, stage: status }, at),
    });
  }

  mark_interaction_resolved(_method: string, params: Payload): void {
    const turn_id = String(params.turnId || this.active.get(params.threadId) || "");
    if (!turn_id) return;
    const turn = this.storage.get_tracked_turn(turn_id);
    if (turn && this.owns(turn) && (!params.threadId || turn.thread_id === params.threadId) &&
        ["waiting_for_approval", "waiting_for_user_input"].includes(turn.status)) {
      const at = now_iso();
      this.storage.update_tracked_turn_status(turn_id, {
        status: "running", updated_at: at, clear_last_error: true,
        execution_json: execution_json(turn, { kind: "progress", method: "interaction_resolved", stage: "waiting_for_model" }, at),
      });
    }
  }

  mark_approval_auto_declined(params: Payload, _options: { reason: string }): void {
    void _options; // The historical API accepts a reason but records the generic waiting message.
    this.mark_pending_interaction("item/commandExecution/requestApproval", params);
  }

  private mirror_turn_started(options: RegisterTurn, status: string, timestamp: string) {
    if (!this.hook_history_enabled) return;
    const { thread_id, turn_id, project_path, user_message, model, permission_mode } = options;
    const current = this.storage.get_hook_turn(turn_id);
    if (current && current.thread_id !== thread_id) return;
    // A Stop hook may arrive before app-server acknowledges starting the turn.
    if (!this.storage.upsert_hook_turn({
      turn_id, thread_id, project_path, status: current && keep_settled_turn(current, status) ? current.status : status,
      started_at: timestamp, updated_at: timestamp, model, permission_mode,
    })) return;
    this.storage.upsert_hook_thread({
      thread_id, session_id: thread_id, project_path, project_path_key: project_path ? path_key(project_path) : null,
      created_at: timestamp, updated_at: timestamp, source: "app_server_journal",
    });
    if (user_message) {
      this.record_hook_message({
        message_id: `app-server:${turn_id}:user-prompt`, thread_id, turn_id, project_path, role: "user", text: user_message,
        created_at: timestamp, sequence: 0, hook_event_name: "AppServerTurnStart", text_kind: "prompt",
      });
    }
    this.storage.commit();
  }

  private mirror_turn_status(row: Payload) {
    if (!this.hook_history_enabled) return;
    const current = this.storage.get_hook_turn(row.turn_id);
    // A start notification can race the RPC acknowledgement that supplies cwd.
    if (!current && !row.project_path) return;
    if (current && (current.thread_id !== row.thread_id || keep_settled_turn(current, row.status))) return;
    this.storage.upsert_hook_turn({
      turn_id: row.turn_id, thread_id: row.thread_id, project_path: row.project_path, status: row.status,
      started_at: current?.started_at || row.updated_at, updated_at: row.updated_at, completed_at: row.completed_at,
      model: current?.model, permission_mode: current?.permission_mode, last_assistant_message: row.final_message,
      last_error: row.last_error, clear_last_error: row.clear_last_error,
    });
    this.storage.commit();
  }

  private record_hook_message(message: Payload) {
    const text = journal_text(message.text, this.hook_history_max_text_chars);
    const { message_id, thread_id, turn_id, role, hook_event_name, text_kind } = message;
    const event_hash = message.event_hash || stable_hash({ message_id, thread_id, turn_id, role, text, hook_event_name, text_kind });
    this.storage.record_hook_message({ ...message, event_hash, text });
  }
}
