import { bounded_int, canonical_json, isObject, type Payload, sha256, truncate_text } from "./common.js";
import { type ChatHistorySplit, MEANINGFUL_SUMMARY_ROLES, split_before_latest_user } from "./chat_summarizer.js";
import type { ServerConfig } from "./config.js";
import { load_deepseek_settings } from "./deepseek_client.js";
import { invalid_argument } from "./errors.js";
import { type Chat, TranscriptMessage, type TranscriptTurn } from "./models.js";

export { last_line as last_source_line } from "./chat_summarizer.js";

export function chat_to_tool(chat: Chat, { include_preview, title_max_chars, preview_max_chars }: {
  include_preview: boolean; title_max_chars: number; preview_max_chars: number;
}): Payload {
  const payload = chat.to_tool();
  const [title, meta] = output_title(payload.title, title_max_chars);
  Object.assign(payload, { title }, meta);
  if (include_preview) {
    const [preview, preview_meta] = truncate_text(payload.last_message_preview, preview_max_chars);
    payload.last_message_preview = preview;
    payload.preview_truncated = preview_meta.truncated;
  } else {
    payload.last_message_preview = null;
    payload.preview_available = !!chat.last_message_preview;
  }
  return payload;
}

export function message_to_tool(item: TranscriptMessage, include_metadata: boolean, include_items: boolean): Payload {
  const payload = item.to_tool(include_metadata);
  if (!include_items) {
    payload.items = [];
    payload.items_available = item.items.length > 0;
  }
  return payload;
}

export function limit_tail(messages: TranscriptMessage[], { max_messages, max_chars }: {
  max_messages: number; max_chars: number;
}): [TranscriptMessage[], Payload] {
  const lengths = messages.map(item => Array.from(item.text || "").length);
  let start = Math.max(0, messages.length - max_messages);
  let omitted_chars = 0;
  let returned_chars = 0;
  for (const [i, length] of lengths.entries()) {
    if (i < start) omitted_chars += length;
    else returned_chars += length;
  }
  while (start < messages.length && returned_chars > max_chars) {
    omitted_chars += lengths[start];
    returned_chars -= lengths[start++];
  }
  const selected = messages.slice(start);
  if (!selected.length && messages.length) {
    const last = truncate_transcript_message(messages[messages.length - 1], max_chars);
    selected.push(last);
    omitted_chars = Math.max(0, omitted_chars - Array.from(last.text || "").length);
  }
  const omitted_messages = messages.length - selected.length;
  const truncated = omitted_messages > 0 || omitted_chars > 0;
  return [selected, {
    tail_truncated: truncated, tail_omitted_messages: omitted_messages, tail_omitted_chars: omitted_chars,
    has_more_tail: truncated,
  }];
}

export function truncate_transcript_message(message: TranscriptMessage, limit: number): TranscriptMessage {
  const chars = Array.from(message.text || "");
  if (chars.length <= limit) return message;
  const marker = "\n[message truncated by tail_max_chars]";
  const text = chars.slice(0, Math.max(0, limit - marker.length)).join("").trimEnd() + marker;
  return new TranscriptMessage({
    ...message, text, items: [],
    metadata: { ...message.metadata, truncated: true, original_chars: chars.length, returned_chars: Array.from(text).length },
  });
}

interface BudgetOptions {
  tool_name: string;
  deepseek_calls?: number;
  estimated_chars_sent_to_deepseek?: number;
  cache_hit?: boolean;
  truncated_fields?: string[];
}

export function with_budget(result: Payload, options: BudgetOptions): Payload {
  result.budget = budget_for_result(result, options.tool_name, options, options.truncated_fields ?? []);
  return result;
}

export function budget_for_result(result: Payload, tool_name: string, history_summary: Payload | null, truncated_fields: string[]): Payload {
  return {
    tool_name, estimated_chars_returned: Array.from(canonical_json(result, true)).length,
    estimated_chars_sent_to_deepseek: Number(history_summary?.estimated_chars_sent_to_deepseek || 0),
    deepseek_calls: Number(history_summary?.deepseek_calls || 0), cache_hit: !!history_summary?.cache_hit, truncated_fields,
  };
}

export function summary_filter_version(config: ServerConfig): string {
  return "v4-meaningful-recent-single:recent=" + config.deepseek_recent_messages_limit
    + ":chars=" + config.deepseek_max_input_chars_per_chunk + ":smalln=" + config.deepseek_small_history_message_limit
    + ":smallc=" + config.deepseek_small_history_chars;
}

export function summary_cache_key(thread_id: string, transcript_path: string, transcript_size: number,
  transcript_mtime_ns: bigint | number, boundary_line: number | null, config: ServerConfig): string {
  const payload = {
    thread_id, transcript_path, transcript_size, transcript_mtime_ns, boundary_line,
    recent_limit: config.deepseek_recent_messages_limit, char_budget: config.deepseek_max_input_chars_per_chunk,
    model: load_deepseek_settings(config).model, filter_version: summary_filter_version(config),
  };
  // Keep legacy json.dumps(sort_keys=True) spacing and decimal nanoseconds.
  // JSON.stringify cannot encode a bigint, and rounding it would invalidate existing cache keys.
  const fields = Object.entries(payload).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ": " + (typeof value === "bigint" ? value.toString() : JSON.stringify(value)));
  return sha256("{" + fields.join(", ") + "}");
}

export function latest_turn(turns: Record<string, TranscriptTurn>): Payload | null {
  let latest: TranscriptTurn | undefined;
  for (const turn of Object.values(turns)) {
    if (!latest || (turn.completed_at || turn.started_at || "") > (latest.completed_at || latest.started_at || "")) latest = turn;
  }
  if (!latest) return null;
  const { turn_id, status, started_at, completed_at } = latest;
  return { turn_id, status, started_at, completed_at };
}

export function last_message_by_role(messages: TranscriptMessage[], role: string): TranscriptMessage | null {
  return messages.findLast(message => message.role === role) ?? null;
}

export function select_messages(messages: TranscriptMessage[], range_args: Payload): [TranscriptMessage[], Payload] {
  if (!isObject(range_args)) throw invalid_argument("range must be an object");
  const mode = range_args.mode || "last_messages";
  const limit = bounded_int(range_args.limit ?? 50, 1, 1000);
  let selected: TranscriptMessage[];
  switch (mode) {
    case "last_messages": selected = messages.slice(-limit); break;
    case "last_turns": {
      const seen = new Set<string>();
      for (const item of messages) if (item.turn_id) seen.add(item.turn_id);
      const allowed = new Set(Array.from(seen).slice(-limit));
      selected = messages.filter(item => item.turn_id != null && allowed.has(item.turn_id));
      break;
    }
    case "line_range": {
      const start = bounded_int(range_args.from || 1, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      const end = bounded_int(range_args.to || 2 ** 31, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      selected = messages.filter(item => (item.source_line_start || 0) >= start && (item.source_line_end || 0) <= end);
      break;
    }
    case "time_range": {
      const { from, to } = range_args;
      selected = messages.filter(item => (!from || (item.created_at || "") >= from) && (!to || (item.created_at || "") <= to));
      break;
    }
    case "token_budget": {
      const chars = bounded_int(range_args.token_budget || 12000, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) * 4;
      let total = 0;
      let index = messages.length;
      do {
        if (index === 0) break;
        total += Array.from(messages[--index].text || "").length;
      } while (total < chars);
      selected = messages.slice(index);
      break;
    }
    case "all": selected = messages; break;
    default: throw invalid_argument("Unsupported range mode", { mode });
  }
  const first = selected.length ? messages.indexOf(selected[0]) : 0;
  const last = selected.length ? messages.indexOf(selected[selected.length - 1]) : -1;
  return [selected, {
    range_used: Object.keys(range_args).length ? range_args : { mode: "last_messages", limit },
    has_more_before: first > 0, has_more_after: last < messages.length - 1,
    next_cursor: null, prev_cursor: null,
  }];
}

export function split_selected_messages(all_messages: TranscriptMessage[], selected: TranscriptMessage[]): [ChatHistorySplit, boolean] {
  const split = split_before_latest_user(selected);
  if (split.latest_user_index != null || !selected.length) return [split, false];
  const first = message_index(all_messages, selected[0]);
  const last = message_index(all_messages, selected[selected.length - 1]);
  if (first != null && last != null) {
    for (let index = first - 1; index >= 0; index--) {
      if (all_messages[index].role === "user") {
        return [{
          upper: all_messages.slice(0, index), lower: all_messages.slice(index, last + 1), latest_user_index: index,
        }, true];
      }
    }
  }
  return [split, false];
}

export function message_index(messages: TranscriptMessage[], target: TranscriptMessage): number | null {
  let index = messages.indexOf(target);
  if (index < 0 && target.message_id) index = messages.findIndex(message => message.message_id === target.message_id);
  return index < 0 ? null : index;
}

export function output_title(value: string | null, limit = 240): [string | null, Payload] {
  const [title, meta] = truncate_text(value, limit);
  return [title, { title_truncated: meta.truncated, title_original_chars: meta.original_chars }];
}

export function filter_output_messages(messages: TranscriptMessage[], { include_operational }: { include_operational: boolean }): TranscriptMessage[] {
  return include_operational ? messages : messages.filter(item => MEANINGFUL_SUMMARY_ROLES.has(item.role));
}

export function messages_to_markdown(messages: TranscriptMessage[]): string {
  return messages.flatMap(item => [
    "### " + item.role + (item.turn_id ? " (" + item.turn_id + ")" : ""), item.text || "",
  ]).join("\n\n");
}

export function summary_to_markdown(history_summary: Payload): string {
  const { status, model, text, warnings } = history_summary;
  const parts = [
    "## Сжатая предыдущая история (" + (status || "unknown") + ", " + (model || "unknown") + ")",
    String(text || "").trim() || "[summary unavailable]",
  ];
  if (Array.isArray(warnings) && warnings.length) parts.push("Warnings: " + warnings.join("; "));
  parts.push("## Последний участок без обработки");
  return parts.join("\n\n");
}

export function compact_message(item: TranscriptMessage): Payload {
  const { message_id, turn_id, role, created_at } = item;
  const chars = Array.from(item.text || "");
  const text = chars.length > 500 ? chars.slice(0, 500).join("") + "\n[truncated]" : item.text || "";
  return { message_id, turn_id, role, created_at, text };
}
