import { statSync } from "node:fs";
import type { ProjectChatCatalog } from "./catalog.js";
import {
  budget_for_result, chat_to_tool, compact_message, filter_output_messages, last_message_by_role, last_source_line,
  latest_turn, limit_tail, message_to_tool, messages_to_markdown, output_title, select_messages, split_selected_messages,
  summary_cache_key, summary_filter_version, summary_to_markdown, with_budget,
} from "./chat_payloads.js";
import { summarize_chat_history } from "./chat_summarizer.js";
import { bounded_int, now_iso, optional_string, type Payload, required_string, truncate_text } from "./common.js";
import { normcase, path_key, type ServerConfig } from "./config.js";
import { redact_text } from "./diagnostics.js";
import { invalid_argument, project_not_found, thread_not_found, transcript_not_found } from "./errors.js";
import { get_logger } from "./logging_utils.js";
import { type Chat, type Project, TranscriptMessage, TranscriptSummary, TranscriptTurn } from "./models.js";
import { pending_interaction_summary, plan_row_to_tool, stable_mtime_ns } from "./operation_payloads.js";
import { SearchIndex, SearchIndexStatus } from "./search.js";
import type { McpStorage } from "./storage.js";
import { HOOK_HISTORY_PREFIX, type ThreadResolver, TRACKED_TURN_HISTORY_PREFIX } from "./thread_resolver.js";
import { import_transcript_to_tracking } from "./transcript_importer.js";
import { mtime_iso, type ParseOptions, parse_transcript } from "./transcripts.js";
import { latest_plan_item } from "./turn_tracker.js";

const LOG = get_logger("tools");
const ACTIVE = new Set(["running", "waiting_for_approval", "waiting_for_user", "waiting_for_user_input", "failed"]);

export interface ChatContext {
  config: ServerConfig;
  catalog: ProjectChatCatalog;
  storage: McpStorage;
  thread_resolver: ThreadResolver;
}

export interface ChatSource {
  source: "transcript" | "tracked_turn" | "hook_history" | "kb_history";
  path: string;
  size: number;
  mtime_ns: bigint;
  mtime: string | null;
}

function cursor_offset(cursor: unknown): number {
  return cursor == null || cursor === "" ? 0 : bounded_int(cursor, 0, Number.MAX_SAFE_INTEGER);
}

export function project_to_tool(project: Project, { compact, include_private_details }: {
  compact: boolean; include_private_details: boolean;
}): Payload {
  const { project_id, name, last_activity_at, source } = project.to_tool();
  const payload: Payload = {
    project_id, projectId: project_id, name, last_activity_at, lastActivityAt: last_activity_at, source,
  };
  if (include_private_details || !compact) {
    payload.path = project.path;
    payload.normalizedPathKey = project.normalized_path_key;
  }
  return payload;
}

export class ChatService {
  constructor(readonly ctx: ChatContext) {}

  codex_list_projects(args: Payload = {}): Payload {
    const { catalog } = this.ctx;
    const compact = Boolean(args.compact ?? true);
    const limit = bounded_int(args.limit ?? 200, 1, 1000);
    const refresh = !!args.refresh;
    const include_private_details = !!args.include_private_details;
    const roots: unknown = args.roots ?? [];
    if (!Array.isArray(roots)) throw invalid_argument("roots must be an array");
    const filters = roots.filter(item => String(item || "").trim()).map(item => path_key(String(item)));
    const started = performance.now();
    const time_budget_seconds = bounded_int(args.time_budget_seconds ?? 5, 1, 60);
    const skip_refresh = refresh && compact && filters.length > 0 && !include_private_details;
    let cache_hit = false;
    let projects: Project[];
    if (refresh && !skip_refresh) {
      catalog.refresh();
      projects = catalog.list_projects();
    } else {
      projects = catalog.load_cached_projects();
      cache_hit = projects.length > 0;
      if (!cache_hit) projects = catalog.list_projects();
    }
    if (filters.length) projects = projects.filter(project => filters.some(filter =>
      project.normalized_path_key.startsWith(filter) || path_key(project.path).startsWith(filter)));
    const page = projects.slice(0, limit).map(project => project_to_tool(project, { compact, include_private_details }));
    LOG.info("list_projects count=%d returned=%d compact=%s cache_hit=%s", projects.length, page.length, compact, cache_hit);
    return with_budget({
      projects: page, totalCount: projects.length, returnedCount: page.length, truncated: projects.length > page.length, compact,
      cacheState: {
        hit: cache_hit, source: cache_hit ? "storage_cache" : "catalog_refresh", refreshRequested: refresh,
        refreshSkippedReason: skip_refresh ? "scoped_compact_refresh_uses_cache" : null, timeBudgetSeconds: time_budget_seconds,
        timeBudgetExhausted: performance.now() - started > time_budget_seconds * 1000,
      },
    }, { tool_name: "codex_list_projects" });
  }

  private project_id(ref: string): string {
    const project = this.ctx.catalog.get_project(ref);
    if (!project) throw project_not_found(ref);
    return project.project_id;
  }

  codex_list_project_chats(args: Payload): Payload {
    const requestedProjectId = required_string(args, "project_id");
    const project_id = this.project_id(requestedProjectId);
    const limit = bounded_int(args.limit ?? 100, 1, 500);
    const offset = cursor_offset(args.cursor);
    const options = {
      include_preview: !!args.include_preview, title_max_chars: bounded_int(args.title_max_chars ?? 160, 20, 2000),
      preview_max_chars: bounded_int(args.preview_max_chars ?? 200, 20, 4000),
    };
    const chats = this.ctx.catalog.list_project_chats(project_id, !!args.include_archived);
    const page = chats.slice(offset, offset + limit).map(chat => chat_to_tool(chat, options));
    LOG.info("list_project_chats project_id=%s total=%d returned=%d", project_id, chats.length, page.length);
    return with_budget({
      project_id, projectId: project_id, requestedProjectId, chats: page,
      next_cursor: offset + limit < chats.length ? String(offset + limit) : null,
    }, { tool_name: "codex_list_project_chats", truncated_fields: ["title", "last_message_preview"] });
  }

  codex_list_active_chats(args: Payload): Payload {
    const { catalog, storage } = this.ctx;
    const active_window = bounded_int(args.active_window_minutes ?? 120, 1, 1440);
    const title_max_chars = bounded_int(args.title_max_chars ?? 160, 20, 2000);
    catalog.list_projects();
    const project_id = args.project_id ? this.project_id(String(args.project_id)) : null;
    const active: Payload[] = [];
    for (const chat of catalog.chats.values()) {
      if (project_id && chat.project_id !== project_id) continue;
      const { thread_id, chat_id } = chat;
      const [inferred, initial_confidence, evidence] = catalog.infer_chat_status(chat, active_window);
      let status = inferred;
      let confidence = initial_confidence;
      const pending = storage.list_pending_interactions({ thread_id, status: "pending", limit: 10 }).map(pending_interaction_summary);
      const pending_question = pending.find(item => item.kind === "user_input") ?? null;
      if (pending.length && !ACTIVE.has(status)) {
        status = pending_question ? "waiting_for_user_input" : "waiting_for_approval";
        confidence = "high";
      }
      if (!ACTIVE.has(status) || (status === "running" && !(args.include_running ?? true))
        || (["waiting_for_user", "waiting_for_user_input"].includes(status) && !(args.include_waiting_for_user ?? true))
        || (status === "waiting_for_approval" && !(args.include_waiting_for_approval ?? true))) continue;
      active.push({
        chat_id, thread_id, project_id: chat.project_id, title: truncate_text(chat.title || thread_id.slice(0, 16), title_max_chars)[0],
        status, last_activity_at: chat.updated_at, pending_question,
        pending_approval: pending.find(item => item.kind !== "user_input") ?? null,
        pending_interactions: pending, pendingInteractions: pending, confidence,
        evidence: args.include_evidence ? evidence : [], evidence_available: !!evidence.length,
      });
    }
    LOG.info("list_active_chats project_id=%s returned=%d", project_id, active.length);
    return with_budget({ active_chats: active }, { tool_name: "codex_list_active_chats", truncated_fields: ["title", "evidence"] });
  }

  codex_search_chats(args: Payload): Payload {
    const { config, storage, catalog } = this.ctx;
    const query = required_string(args, "query");
    const query_chars = Array.from(query).length;
    if (query_chars > 1000) throw invalid_argument("query must be at most 1000 characters");
    const project_id = args.project_id ? this.project_id(String(args.project_id)) : null;
    const include_archived = !!args.include_archived;
    const limit = bounded_int(args.limit ?? 10, 1, 50);
    const offset = cursor_offset(args.cursor);
    const snippets_per_chat = bounded_int(args.snippets_per_chat ?? 2, 0, 5);
    const snippet_max_chars = bounded_int(args.snippet_max_chars ?? 240, 80, 1000);
    const time_budget_seconds = bounded_int(args.index_time_budget_seconds ?? 8, 1, 60);
    const started = performance.now();
    const index = new SearchIndex(config, storage, catalog);
    let status = new SearchIndexStatus();
    if (args.refresh_index ?? true) {
      if (!project_id && time_budget_seconds <= 3) status.time_budget_exhausted = true;
      else status = index.refresh({ include_archived, time_budget_seconds });
    } else catalog.list_projects();
    const [parsed, total, results] = index.search(query, {
      project_id, include_archived, limit, offset, match_mode: String(args.match_mode || "auto"),
      include_snippets: Boolean(args.include_snippets ?? project_id), snippets_per_chat, snippet_max_chars,
    });
    const index_status = status.to_tool();
    if (performance.now() - started > time_budget_seconds * 1000) {
      index_status.time_budget_exhausted = true;
      index_status.end_to_end_time_budget_exhausted = true;
    }
    LOG.info("search_chats query_chars=%d mode=%s total=%d returned=%d offset=%d", query_chars, parsed.match_mode, total, results.length, offset);
    return with_budget({
      query, normalized_query: parsed.normalized, match_mode: parsed.match_mode, total_results: total, returned_count: results.length,
      next_cursor: offset + limit < total ? String(offset + limit) : null, results, index_status, source: "chat_search_fts_index",
      nextRecommendedAction: index_status.time_budget_exhausted ? "retry_without_refresh_or_increase_budget" : "none",
      recommendedPollAfterSeconds: 0, pollRecommended: false,
    }, { tool_name: "codex_search_chats", truncated_fields: ["snippets", "title", "last_message_preview"] });
  }

  codex_get_chat_status(args: Payload): Payload {
    const chat_id = required_string(args, "chat_id");
    const limit = bounded_int(args.preview_max_chars ?? 300, 20, 4000);
    const chat = this.resolve_chat_for_read(chat_id, args.project_id ? String(args.project_id) : null);
    if (!chat) throw thread_not_found(chat_id);
    const [parsed, source] = this.load_chat_summary(chat);
    const [status, status_confidence, evidence] = this.ctx.catalog.infer_chat_status(chat);
    const preview = (role: string) => truncate_text(last_message_by_role(parsed.messages, role)?.text, limit)[0];
    return this.finalize_read_result({
      chat_id: chat.chat_id, thread_id: chat.thread_id, project_id: chat.project_id,
      title: output_title(chat.title || parsed.title, 160)[0], status, status_confidence,
      updated_at: chat.updated_at || parsed.updated_at, latest_turn: latest_turn(parsed.turns),
      last_user_preview: preview("user"), last_assistant_preview: preview("assistant"),
      transcript: {
        path: source.path, size: source.size, mtime: source.mtime, messages: parsed.messages.length,
        turns: Object.keys(parsed.turns).length, parse_errors: parsed.parse_errors, source: source.source,
      },
      summary_cache_available: this.ctx.storage.has_summary_cache_for_thread(chat.thread_id), evidence_available: !!evidence.length,
    }, "codex_get_chat_status", chat.thread_id, null, ["title", "last_user_preview", "last_assistant_preview"]);
  }

  async codex_get_chat(args: Payload): Promise<Payload> {
    const { config, storage, catalog } = this.ctx;
    const chat_id = required_string(args, "chat_id");
    const chat = this.resolve_chat_for_read(chat_id, args.project_id ? String(args.project_id) : null);
    if (!chat) throw thread_not_found(chat_id);
    const [summary, source] = this.load_chat_summary(chat, {
      include_tool_calls: !!args.include_tool_calls, include_tool_outputs: !!args.include_tool_outputs,
      include_command_outputs: !!args.include_command_outputs, include_reasoning: !!args.include_reasoning,
    });
    const [selected, pagination] = select_messages(summary.messages, args.range ?? {});
    const [split, expanded] = split_selected_messages(summary.messages, selected);
    const max_messages = bounded_int(args.tail_max_messages ?? config.default_tail_max_messages, 1, 1000);
    const max_chars = bounded_int(args.tail_max_chars ?? config.default_tail_max_chars, 1000, 200_000);
    const response_budget = bounded_int(args.response_budget_chars ?? 50_000, 2000, 300_000);
    const history = await this.history_summary(chat.thread_id, source, split.upper, !!args.force_refresh_summary);
    if (expanded || (split.latest_user_index == null && selected.length)) {
      history.warnings ??= [];
      if (Array.isArray(history.warnings)) history.warnings.push(expanded
        ? "Selected range did not contain a user message; raw tail was expanded back to the previous user message."
        : "No user boundary found; selected range was summarized as history and raw tail is empty.");
    }
    const [status] = catalog.infer_chat_status(chat);
    const [title, title_meta] = output_title(chat.title || summary.title);
    const plans = storage.get_thread_plans(chat.thread_id, 50)
      .filter(row => config.bound_projects === null || Object.hasOwn(summary.turns, row.turn_id))
      .map(row => plan_row_to_tool(row, Math.min(response_budget, 50_000)));
    const summary_chars = Array.from(String(history.text || "")).length;
    const lower = filter_output_messages(split.lower, { include_operational: !!args.include_tool_calls });
    const [messages, tail_info] = limit_tail(lower, {
      max_messages, max_chars: Math.max(1000, Math.min(max_chars, response_budget - summary_chars - 2000)),
    });
    LOG.info("get_chat split chat_id=%s selected=%d upper=%d lower=%d summary_status=%s summary_chars=%d",
      chat_id, selected.length, split.upper.length, split.lower.length, history.status, summary_chars);
    const result: Payload = {
      chat_id: chat.chat_id, thread_id: chat.thread_id, project_id: chat.project_id, title, ...title_meta,
      status, history_summary: history, pagination,
      source: source.source + (history.status === "ok" ? "+deepseek_summary" : "+summary_warning"),
      plans, latestPlan: latest_plan_item(plans), ...tail_info,
    };
    const truncated_fields = ["title", "messages"];
    if (args.format === "compact") result.messages = messages.map(compact_message);
    else {
      truncated_fields.push("items");
      if (args.format === "markdown") result.markdown = summary_to_markdown(history) + "\n\n" + messages_to_markdown(messages);
      else result.messages = messages.map(item => message_to_tool(item, Boolean(args.include_metadata ?? true), !!args.include_items));
    }
    return this.finalize_read_result(result, "codex_get_chat", chat.thread_id, history, truncated_fields);
  }

  private async history_summary(thread_id: string, source: ChatSource, upper: TranscriptMessage[], force: boolean): Promise<Payload> {
    const { storage, config } = this.ctx;
    const [input, rolling] = this.summary_input_with_rolling(thread_id, source.path, upper);
    const boundary_line = last_source_line(input);
    const cache_key = summary_cache_key(thread_id, source.path, source.size, source.mtime_ns, boundary_line, config);
    const now = now_iso();
    const cached = force ? null : storage.get_summary_cache(cache_key, now);
    if (cached) return { ...cached, cache_hit: true, cache_key, deepseek_calls: 0, estimated_chars_sent_to_deepseek: 0 };

    const result = await summarize_chat_history(input, config);
    result.cache_key = cache_key;
    result.created_at = now;
    result.rolling_summary_used = rolling;
    if (rolling) result.messages_omitted_due_to_cache_or_rollup = Math.max(0, upper.length - input.length);
    const history = result.to_tool();
    if (result.status === "ok") {
      storage.upsert_summary_cache({
        cache_key, thread_id, transcript_path: source.path, transcript_size: source.size, transcript_mtime_ns: source.mtime_ns,
        boundary_line, model: result.model, filter_version: summary_filter_version(config), summary_json: JSON.stringify(history),
        created_at: now, last_used_at: now,
      });
      const source_line_end = last_source_line(upper);
      if (config.rolling_summary_enabled && source_line_end != null) {
        storage.upsert_rolling_summary({
          thread_id, transcript_path: source.path, source_line_end, summary_text: result.text, model: result.model, updated_at: now,
        });
      }
    }
    return history;
  }

  load_chat_summary(chat: Chat, options: ParseOptions = {}): [TranscriptSummary, ChatSource] {
    const { catalog } = this.ctx;
    const path = catalog.locate_transcript(chat);
    if (!path) throw transcript_not_found(chat.chat_id);
    if (path.startsWith(TRACKED_TURN_HISTORY_PREFIX)) {
      const thread_id = path.slice(TRACKED_TURN_HISTORY_PREFIX.length) || chat.thread_id;
      const summary = this.tracked_turn_transcript_summary(thread_id, { chat });
      const size = summary.messages.reduce((sum, item) => sum + Array.from(item.text || "").length, 0);
      return [summary, { path, size, mtime_ns: stable_mtime_ns(summary.updated_at), mtime: summary.updated_at, source: "tracked_turn" }];
    }
    if (path.startsWith(HOOK_HISTORY_PREFIX)) {
      const thread_id = catalog.hook_history.thread_id_from_uri(path) || chat.thread_id;
      const summary = catalog.hook_history.parse_thread(thread_id);
      const fp = catalog.hook_history.fingerprint(thread_id);
      return [summary, { path, size: fp.total_size, mtime_ns: fp.max_mtime_ns, mtime: fp.mtime, source: "hook_history" }];
    }
    const stat = statSync(path, { bigint: true });
    if (stat.isDirectory()) {
      const summary = catalog.kb_history.parse_thread_dir(path, options);
      const fp = catalog.kb_history.fingerprint(path);
      return [summary, { path, size: fp.total_size, mtime_ns: fp.max_mtime_ns, mtime: fp.mtime, source: "kb_history" }];
    }
    const summary = parse_transcript(path, { archived: chat.archived, ...options });
    return [summary, { path, size: Number(stat.size), mtime_ns: stat.mtimeNs, mtime: mtime_iso(stat.mtimeNs), source: "transcript" }];
  }

  resolve_chat_for_read(chat_id: string, project_id: string | null = null): Chat | null {
    return this.ctx.thread_resolver.resolve(chat_id, project_id, { refresh_catalog: false })?.chat ?? null;
  }

  refresh_thread_tracking_from_transcript(thread_id: string, { chat }: { chat?: Chat | null } = {}): Payload {
    if (!thread_id) return { imported: false, reason: "missing_thread_id" };
    const target = chat ?? this.resolve_chat_for_read(thread_id);
    if (!target) return { imported: false, reason: "chat_not_found" };
    const path = this.ctx.catalog.locate_transcript(target);
    if (!path) return { imported: false, reason: "transcript_not_found" };
    if (path.startsWith(HOOK_HISTORY_PREFIX) || path.startsWith(TRACKED_TURN_HISTORY_PREFIX)) {
      return { imported: false, reason: "virtual_history_source", source: path.split(":", 1)[0] };
    }
    try {
      if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return { imported: false, reason: "transcript_not_readable" };
      return import_transcript_to_tracking(this.ctx.storage, path, { archived: target.archived });
    } catch (err) {
      const error = redact_text(err instanceof Error ? err.message : String(err), { max_chars: 500 });
      LOG.warning("transcript import failed thread_id=%s error=%s", thread_id, error);
      return { imported: false, reason: "transcript_import_failed", error };
    }
  }

  tracked_turn_transcript_summary(thread_id: string, { chat }: { chat: Chat }): TranscriptSummary {
    const { storage } = this.ctx;
    const rows = storage.list_tracked_turns_for_thread(thread_id);
    if (!rows.length) {
      const latest = storage.get_latest_tracked_turn_for_thread(thread_id);
      if (latest) rows.push(latest);
    }
    const turns: Record<string, TranscriptTurn> = Object.create(null);
    const messages: TranscriptMessage[] = [];
    let created_at: string | null = null;
    let updated_at: string | null = null;
    for (const turn of rows) {
      const turn_id = String(turn.turn_id || "");
      if (!turn_id) continue;
      // A recorded grant for the latest turn does not reattribute older rows
      // to a new project after a binding change.
      if (this.ctx.config.bound_projects !== null && (turn.project_id !== chat.project_id
        || !turn.project_path || !chat.project_path || normcase(turn.project_path) !== normcase(chat.project_path))) continue;
      if (turn.started_at && (!created_at || turn.started_at < created_at)) created_at = turn.started_at;
      if (turn.updated_at && (!updated_at || turn.updated_at > updated_at)) updated_at = turn.updated_at;
      turns[turn_id] = new TranscriptTurn({
        turn_id, thread_id, started_at: optional_string(turn.started_at), completed_at: optional_string(turn.completed_at),
        status: String(turn.status || "unknown"),
      });
      for (const row of storage.get_last_tracked_turn_messages(turn_id, 10_000)) {
        if (row.thread_id !== thread_id) continue;
        messages.push(new TranscriptMessage({
          message_id: String(row.id || row.event_hash || ""), thread_id, turn_id, role: String(row.role || "assistant"),
          created_at: optional_string(row.created_at), text: optional_string(row.text), metadata: { source: "tracked_turn" },
        }));
      }
    }
    messages.sort((a, b) => (a.created_at || "") < (b.created_at || "") ? -1 : (a.created_at || "") > (b.created_at || "") ? 1 : 0);
    return new TranscriptSummary({
      thread_id, title: chat.title, project_path: chat.project_path,
      created_at: created_at ?? chat.created_at, updated_at: updated_at ?? chat.updated_at,
      transcript_path: TRACKED_TURN_HISTORY_PREFIX + thread_id, messages, turns,
    });
  }

  summary_input_with_rolling(thread_id: string, transcript_path: string, upper: TranscriptMessage[]): [TranscriptMessage[], boolean] {
    const { config, storage } = this.ctx;
    if (!config.rolling_summary_enabled || !upper.length) return [upper, false];
    const rolling = storage.get_rolling_summary(thread_id, transcript_path, last_source_line(upper));
    if (!rolling) return [upper, false];
    const end = Number(rolling.source_line_end || 0);
    const recent = upper.filter(message => (message.source_line_start || 0) > end);
    if (!recent.length) return [upper, false];
    const synthetic = new TranscriptMessage({
      message_id: thread_id + ":rolling-summary:" + end, thread_id, turn_id: null, role: "system",
      created_at: rolling.updated_at, text: "Rolling summary before recent messages:\n" + (rolling.summary_text || ""),
      metadata: { source: "rolling_summary", source_line_end: end }, source_line_start: end, source_line_end: end,
    });
    return [[synthetic, ...recent.slice(-Math.max(1, config.deepseek_recent_messages_limit - 1))], true];
  }

  private finalize_read_result(result: Payload, tool_name: string, thread_id: string, history_summary: Payload | null,
    truncated_fields: string[]): Payload {
    result.budget = budget_for_result(result, tool_name, history_summary, truncated_fields);
    try { this.ctx.storage.record_budget_audit(tool_name, thread_id, result.budget, now_iso()); }
    catch { LOG.exception("budget audit failed tool=%s", tool_name); }
    return result;
  }
}
