import { existsSync, globSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { bounded_int, isObject, now_iso, optional_string, required_string, truncate_text, type Payload } from "./common.js";
import { clean_windows_path, normcase } from "./config.js";
import { redact_text } from "./diagnostics.js";
import { turn_not_found } from "./errors.js";
import type { Project, TranscriptSummary } from "./models.js";
import {
  fallback_terminal_should_replace_live, mark_recovered_terminal_evidence, merge_turn_messages,
  pending_interaction_summary, plan_row_to_tool, terminal_evidence_from_status,
  turn_status_has_trusted_terminal_evidence, turn_status_with_final_message,
} from "./operation_payloads.js";
import { assistant_text, NO_SESSION_RESULT, session_result, tracked_result } from "./session_result.js";
import { normalize_public_status_payload } from "./status_assembler.js";
import type { ToolService } from "./tools.js";
import { latest_plan_item, turn_progress_status_fields, visible_turn_last_error } from "./turn_tracker.js";
import { min_staleness } from "./workflow_payloads.js";

interface TurnOptions {
  last_messages: number;
  message_max_chars: number;
  progress_events: number;
  progress_max_chars: number;
}

export function turn_options(args: Payload): TurnOptions {
  const { last_messages = 10, message_max_chars = 8000, progress_events = 10, progress_max_chars = 2000 } = args;
  return {
    last_messages: bounded_int(last_messages, 1, 50), message_max_chars: bounded_int(message_max_chars, 500, 200000),
    progress_events: bounded_int(progress_events, 0, 100), progress_max_chars: bounded_int(progress_max_chars, 200, 20000),
  };
}

function tracked_status(ctx: ToolService, turn: Payload, options: TurnOptions): Payload | null {
  const { app_server, storage } = ctx;
  const { turn_id } = turn;
  if (app_server?.tracker) {
    const status = app_server.tracker.get_turn_status(turn_id, options);
    if (!status) return null;
    status.source = app_server.running && status.processGeneration === app_server.process_generation ? "live" : "storage";
    const messages = status.latestMessages?.length ? status.latestMessages : status.last_messages;
    status.latestMessages = status.last_messages = Array.isArray(messages)
      ? messages.filter(isObject).filter(m => optional_string(m.text)).map(m => ({ ...m, text: optional_string(m.text) }))
      : [];
    if (status.status !== "completed") status.final_message = status.finalMessage = null;
    return status;
  }
  const { last_messages, message_max_chars } = options;
  const messages = storage.get_last_tracked_turn_messages(turn_id, last_messages)
    .filter(m => optional_string(m.text)).map(m => ({
      role: m.role, created_at: m.created_at, text: truncate_text(m.text, message_max_chars)[0],
    }));
  const status = turn_status_with_final_message(turn.status);
  const terminalEvidence = terminal_evidence_from_status(status, {
    source: "app_server", observed_at: turn.completed_at, method: "turn_lifecycle_event",
  });
  const final_message = terminalEvidence.trusted && status === "completed"
    ? truncate_text(assistant_text(turn), message_max_chars)[0] : null;
  const raw_plans = storage.get_tracked_turn_plans(turn_id);
  const plans = raw_plans.map(row => plan_row_to_tool(row, message_max_chars));
  const pending = storage.list_pending_interactions({ turn_id, status: "pending", limit: 20 }).map(pending_interaction_summary);
  return {
    ok: true, thread_id: turn.thread_id, threadId: turn.thread_id, turn_id, turnId: turn_id,
    chat_id: turn.chat_id, chatId: turn.chat_id, project_id: turn.project_id, projectId: turn.project_id,
    status, completion_observed: terminalEvidence.trusted, completionObserved: terminalEvidence.trusted, terminalEvidence,
    started_at: turn.started_at, startedAt: turn.started_at, updated_at: turn.updated_at, updatedAt: turn.updated_at,
    completed_at: turn.completed_at, completedAt: turn.completed_at, last_messages: messages, latestMessages: messages,
    hasMore: false, lastEventSeq: turn.last_event_seq || 0, requestId: turn.request_id, processGeneration: turn.process_generation,
    lastError: visible_turn_last_error(turn), final_message, finalMessage: final_message, plans, latestPlan: latest_plan_item(plans),
    pending_interactions: pending, pendingInteractions: pending, source: "storage", appServerGeneration: turn.process_generation,
    stalenessSeconds: min_staleness([turn.updated_at]),
    ...(terminalEvidence.trusted ? { sessionResult: tracked_result(turn, raw_plans) } : {}),
  };
}

type HistoryOptions = TurnOptions & { project?: Project };

function history_status(ctx: ToolService, summary: TranscriptSummary, turn_id: string, thread_id: string,
  source: "hook_history" | "kb_history", { last_messages, message_max_chars, project }: HistoryOptions): Payload | null {
  const turn = summary.turns[turn_id];
  if (!turn || turn.thread_id !== thread_id || summary.thread_id !== thread_id) return null;
  const assistant = summary.messages.filter(m => m.turn_id === turn_id && m.thread_id === thread_id
    && m.role === "assistant" && optional_string(m.text));
  const messages = assistant.slice(-last_messages).map(m => ({
    role: m.role, created_at: m.created_at, text: truncate_text(m.text, message_max_chars)[0],
  }));
  const chat = ctx.catalog.get_chat(thread_id);
  const chat_id = chat?.chat_id ?? thread_id, project_id = project?.project_id ?? chat?.project_id ?? null;
  const hook = source === "hook_history";
  const terminalEvidence = terminal_evidence_from_status(turn.status, {
    source: hook ? "hook_stop" : "transcript_terminal", observed_at: turn.completed_at,
    method: hook ? "hook_stop" : "transcript_terminal_record",
  });
  const final_message = terminalEvidence.trusted && turn.status === "completed" ? messages.at(-1)?.text ?? null : null;
  const raw_plans = ctx.storage.get_tracked_turn_plans(turn_id).filter(p => p.thread_id === thread_id);
  const plans = raw_plans.map(row => plan_row_to_tool(row, message_max_chars));
  const raw = assistant.at(-1)?.text ?? null;
  const updated_at = turn.completed_at || summary.updated_at;
  return {
    ok: true, thread_id, threadId: thread_id, turn_id, turnId: turn_id, chat_id, chatId: chat_id, project_id, projectId: project_id,
    status: turn.status, completion_observed: terminalEvidence.trusted, completionObserved: terminalEvidence.trusted, terminalEvidence,
    started_at: turn.started_at, startedAt: turn.started_at, updated_at, updatedAt: updated_at,
    completed_at: turn.completed_at, completedAt: turn.completed_at, last_messages: messages, latestMessages: messages,
    hasMore: (hook ? ctx.storage.count_hook_messages({ turn_id }) : assistant.length) > messages.length,
    lastEventSeq: null, final_message, finalMessage: final_message, plans, latestPlan: latest_plan_item(plans),
    pending_interactions: [], pendingInteractions: [], source, appServerGeneration: null,
    sessionResult: tracked_result({ thread_id, final_message: raw, result_source: turn.result_source }, raw_plans),
    _rawFinalMessage: final_message ? raw : null, stalenessSeconds: min_staleness([turn.completed_at, summary.updated_at]),
  };
}

function hook_status(ctx: ToolService, turn_id: string, thread_id: string | null, options: HistoryOptions): Payload | null {
  const reader = ctx.catalog.hook_history;
  const uri = (thread_id && reader.locate_thread(thread_id)) || reader.locate_turn_thread(turn_id);
  const id = uri && reader.thread_id_from_uri(uri);
  if (!id || (thread_id && thread_id !== id)) return null;
  if (options.project && normcase(ctx.storage.get_hook_thread(id)?.project_path || "") !== normcase(options.project.path)) return null;
  const status = history_status(ctx, reader.parse_thread(id), turn_id, id, "hook_history", options);
  if (status?.status === "failed") {
    const row = ctx.storage.get_hook_turn(turn_id);
    if (row?.thread_id === id && row.last_error) status.lastError = redact_text(row.last_error, { max_chars: 2000 });
  }
  return status;
}

function kb_status(ctx: ToolService, turn_id: string, thread_id: string | null, options: HistoryOptions): Payload | null {
  const reader = ctx.catalog.kb_history;
  let dir = thread_id ? reader.locate_thread_dir(thread_id) : null;
  // Do not interpolate a caller's turn ID into a glob or allow it to name a path.
  if (!thread_id && !/[\\/]/.test(turn_id) && existsSync(reader.root)) {
    const match = globSync("*/threads/*", { cwd: reader.root })
      .find(candidate => existsSync(join(reader.root, candidate, turn_id + ".json")));
    if (match) dir = join(reader.root, match);
  }
  if (!dir) return null;
  const summary = reader.parse_thread_dir(dir, {
    include_tool_calls: false, include_tool_outputs: false, include_command_outputs: false, include_reasoning: false,
  });
  if (!summary.turns[turn_id]) return null;
  if (options.project) {
    // The thread-level cwd comes from its last file. Only the specific turn's
    // file can establish its own cwd when the thread spans several projects.
    const files = new Set(summary.messages.filter(m => m.turn_id === turn_id).map(m => m.metadata.turn_file));
    if (files.size > 1 || /[\\/]/.test(turn_id)) return null;
    const file = files.values().next().value ?? join(dir, turn_id + ".json");
    try {
      const cwd = JSON.parse(readFileSync(file, "utf8")).project?.cwd;
      if (normcase(clean_windows_path(cwd)) !== normcase(options.project.path)) return null;
    } catch { return null; }
  }
  return history_status(ctx, summary, turn_id, thread_id || basename(dir), "kb_history", options);
}

function persist_recovered_terminal(ctx: ToolService, turn_id: string, status: Payload): void {
  if (!status.terminalEvidence?.trusted) return;
  const completed_at = optional_string(status.completedAt) || optional_string(status.completed_at)
    || optional_string(status.terminalEvidence.observedAt);
  try {
    ctx.storage.update_tracked_turn_status(turn_id, {
      status: status.status || "completed", updated_at: completed_at || now_iso(), completed_at,
      final_message: status._rawFinalMessage, last_assistant_message: status._rawFinalMessage,
      result_source: status.sessionResult.source, last_error: status.lastError, clear_last_error: status.status === "completed",
    });
  } catch { /* A later poll can persist the same history if the store is temporarily locked. */ }
}

/** Read one attempt. Raw output is only for persisting the full report, never the public preview. */
export function turn_status_with_history_text(ctx: ToolService, args: Payload): [Payload, string | null] {
  const turn_id = required_string(args, "turn_id");
  const thread_id = optional_string(args.thread_id);
  const options: HistoryOptions = turn_options(args);
  const record = ctx.storage.get_tracked_turn(turn_id);
  if (record && thread_id && record.thread_id !== thread_id) throw turn_not_found(turn_id);
  if (ctx.config.bound_projects !== null) {
    // Check this attempt's receipt against the current grant. A newer turn on
    // the same thread or an ambient hook/KB entry cannot prove its origin.
    if (!record) throw turn_not_found(turn_id);
    options.project = ctx.catalog.require_recorded_project(record.project_id, record.project_path);
  }
  const live = record && tracked_status(ctx, record, options);
  const lookup = thread_id || record?.thread_id;
  const hook = hook_status(ctx, turn_id, lookup, options);
  const kb = kb_status(ctx, turn_id, lookup || hook?.threadId, options);
  let status = live || hook || kb;
  if (!status) throw turn_not_found(turn_id);
  // Live activity outranks historical completion. A trusted failure, even
  // from the secondary history, outranks a generic success.
  for (const fallback of [hook, kb]) {
    if (fallback && fallback_terminal_should_replace_live(status, fallback)) {
      status = fallback;
      if (live) {
        status.source = "storage+" + fallback.source;
        mark_recovered_terminal_evidence(status);
      }
    }
  }
  if (turn_status_has_trusted_terminal_evidence(status)) {
    if (live && status !== live) {
      const row = ctx.storage.get_tracked_turn(turn_id);
      if (row && row.thread_id === status.threadId) {
        live.sessionResult = tracked_result(row, ctx.storage.get_tracked_turn_plans(turn_id));
        live._rawFinalMessage = assistant_text(row);
      }
    }
    let result = [status, live, hook, kb].find(c => c?.sessionResult?.produced)?.sessionResult ?? session_result(null);
    if (status.status === "completed" && !status.finalMessage) {
      const raw = [live, hook, kb].find(c => c?._rawFinalMessage)?._rawFinalMessage;
      if (raw) {
        status._rawFinalMessage = raw;
        status.finalMessage = status.final_message = truncate_text(raw, options.message_max_chars)[0];
        result = session_result("assistant");
      }
    }
    const recovered = result.produced && !status.sessionResult?.produced;
    status.sessionResult = result;
    if (live && (status !== live || recovered)) persist_recovered_terminal(ctx, turn_id, status);
    if (status.status === "completed" && !result.produced) {
      status.status = "failed";
      status.lastError = NO_SESSION_RESULT;
    }
  } else {
    delete status.sessionResult;
    status.completion_observed = status.completionObserved = false;
    if (status.status === "completed") status.status = "running";
  }
  const raw = status._rawFinalMessage ?? null;
  delete status._rawFinalMessage;
  if (!status.last_messages?.length) {
    const fallback = [hook, kb].find(c => c?.last_messages?.length);
    if (fallback) status = merge_turn_messages(status, fallback, { source: "app_server+" + fallback.source });
  }
  if (options.progress_events > 0 && !("progressEvents" in status)) {
    Object.assign(status, turn_progress_status_fields(ctx.storage, turn_id, options));
  }
  const surface = "turn_status";
  return [ctx.attach_agent_guidance(normalize_public_status_payload(status, { surface }), { surface }), raw];
}
