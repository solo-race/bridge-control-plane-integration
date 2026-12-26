import type { Payload } from "./common.js";
import type { ServerConfig } from "./config.js";
import {
  type CompletionMessage, type CompletionOptions, DeepSeekClient, DeepSeekClientError,
  DEFAULT_MODEL, load_deepseek_settings,
} from "./deepseek_client.js";
import { get_logger } from "./logging_utils.js";
import type { TranscriptMessage } from "./models.js";

const LOG = get_logger("chat_summarizer");
export const MAX_RENDERED_MESSAGE_CHARS = 12_000;
export const MEANINGFUL_SUMMARY_ROLES = new Set(["user", "assistant", "system"]);

export interface SummaryClient {
  chat_completion(messages: CompletionMessage[], options: CompletionOptions): Promise<{ content: string; model?: string }>;
}

export interface ChatHistorySplit {
  upper: TranscriptMessage[];
  lower: TranscriptMessage[];
  latest_user_index: number | null;
}

export class HistorySummaryResult {
  mode = "before_latest_user";
  provider = "deepseek";
  model = DEFAULT_MODEL;
  status: "skipped" | "skipped_small_history" | "failed" | "ok" = "skipped";
  text = "";
  messages_seen = 0;
  messages_summarized = 0;
  messages_filtered_out = 0;
  messages_omitted_due_to_limit = 0;
  messages_omitted_due_to_cache_or_rollup = 0;
  estimated_chars_sent_to_deepseek = 0;
  deepseek_calls = 0;
  cache_hit = false;
  cache_key: string | null = null;
  created_at: string | null = null;
  rolling_summary_used = false;
  source_line_start: number | null = null;
  source_line_end: number | null = null;
  warnings: string[] = [];
  chunks = 0;

  to_tool(): Payload { return { ...this }; }
}

export function split_before_latest_user(messages: TranscriptMessage[]): ChatHistorySplit {
  const index = messages.findLastIndex(message => message.role === "user");
  return index < 0 ? { upper: messages, lower: [], latest_user_index: null }
    : { upper: messages.slice(0, index), lower: messages.slice(index), latest_user_index: index };
}

export async function summarize_chat_history(messages: TranscriptMessage[], config: ServerConfig,
  { client }: { client?: SummaryClient } = {}): Promise<HistorySummaryResult> {
  const settings = load_deepseek_settings(config);
  const meaningful = filter_meaningful_messages_for_summary(messages);
  const limited = limit_recent_messages_for_single_request(meaningful, {
    max_messages: config.deepseek_recent_messages_limit, max_chars: config.deepseek_max_input_chars_per_chunk,
  });
  const result = new HistorySummaryResult();
  result.model = settings.model;
  result.messages_seen = messages.length;
  result.messages_summarized = limited.length;
  result.messages_filtered_out = messages.length - meaningful.length;
  result.messages_omitted_due_to_limit = meaningful.length - limited.length;
  result.source_line_start = first_line(limited);
  result.source_line_end = last_line(limited);

  if (!limited.length) {
    if (!messages.length) result.warnings.push("No history exists before the latest user/orchestrator message.");
    else if (!meaningful.length) result.warnings.push("No meaningful user/assistant/system messages exist before the latest user/orchestrator message.");
    else result.warnings.push("No meaningful messages fit the DeepSeek single-request input limit.");
    return result;
  }

  const rendered = render_messages_for_summary(limited);
  const chars = Array.from(rendered).length;
  if (limited.length <= config.deepseek_small_history_message_limit || chars <= config.deepseek_small_history_chars) {
    result.status = "skipped_small_history";
    result.text = local_small_history_summary(limited);
    return result;
  }
  if (!config.deepseek_summary_enabled) {
    result.warnings.push("DeepSeek summary is disabled by MCP configuration.");
    return result;
  }
  if (!settings.api_key_present) {
    result.status = "failed";
    result.warnings.push("DeepSeek API key is not configured.");
    return result;
  }

  result.chunks = 1;
  result.estimated_chars_sent_to_deepseek = chars;
  result.deepseek_calls = 1;
  LOG.info("summary start messages_seen=%d summarized=%d chars=%d model=%s", messages.length, limited.length, chars, settings.model);
  try {
    const response = await (client ?? new DeepSeekClient(settings)).chat_completion(summary_messages(rendered), {
      max_tokens: config.deepseek_max_summary_tokens, temperature: config.deepseek_temperature,
    });
    result.text = response.content.trim();
    result.model = response.model ?? settings.model;
    result.status = result.text ? "ok" : "failed";
    if (!result.text) result.warnings.push("DeepSeek returned an empty summary.");
  } catch (error) {
    result.status = "failed";
    if (error instanceof DeepSeekClientError) {
      result.warnings.push(error.message);
      LOG.warning("summary failed retryable=%s status_code=%s", error.retryable, error.status_code);
    } else {
      const reason = error instanceof Error ? error.message : String(error);
      result.warnings.push("DeepSeek summary failed: " + redact_sensitive_text(reason));
      LOG.exception("summary unexpected failure");
    }
  }
  LOG.info("summary done status=%s messages=%d warnings=%d", result.status, limited.length, result.warnings.length);
  return result;
}

export function filter_meaningful_messages_for_summary(messages: TranscriptMessage[]): TranscriptMessage[] {
  return messages.filter(message => MEANINGFUL_SUMMARY_ROLES.has(message.role) && message.text?.trim());
}

export function limit_recent_messages_for_single_request(messages: TranscriptMessage[],
  { max_messages, max_chars }: { max_messages: number; max_chars: number }): TranscriptMessage[] {
  const count = Math.min(messages.length, Math.max(max_messages, 1));
  const budget = Math.max(max_chars, 10_000);
  let used = 0;
  // Adding to the front increases the total ordinal width by the width of
  // the next ordinal, independent of which message receives that ordinal.
  for (let i = 1; i <= count; i++) {
    used += Array.from(render_message(messages[messages.length - i], i)).length + (i > 1 ? 2 : 0);
    if (used > budget) return messages.slice(messages.length - i + 1);
  }
  return messages.slice(messages.length - count);
}

export function local_small_history_summary(messages: TranscriptMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    const text = redact_sensitive_text(message.text || "").trim().replace(/[\r\n]/g, " ");
    const chars = Array.from(text);
    if (text) parts.push(message.role + ": " + (chars.length > 500 ? chars.slice(0, 500).join("").trimEnd() + "..." : text));
  }
  return parts.join("\n");
}

function render_message(message: TranscriptMessage, ordinal: number): string {
  const metadata = ["#" + ordinal, "role=" + message.role];
  if (message.created_at) metadata.push("time=" + message.created_at);
  if (message.turn_id) metadata.push("turn_id=" + message.turn_id);
  if (message.source_line_start) metadata.push("lines=" + message.source_line_start + "-" + (message.source_line_end || message.source_line_start));
  let text = redact_sensitive_text(message.text || "");
  if (text.length > MAX_RENDERED_MESSAGE_CHARS) {
    const chars = Array.from(text);
    if (chars.length > MAX_RENDERED_MESSAGE_CHARS) {
      text = chars.slice(0, MAX_RENDERED_MESSAGE_CHARS).join("") + "\n[message truncated before summarization]";
    }
  }
  return "[" + metadata.join(" ") + "]\n" + text;
}

export function render_messages_for_summary(messages: TranscriptMessage[]): string {
  return messages.map((message, index) => render_message(message, index + 1)).join("\n\n");
}

export function redact_sensitive_text(value: string): string {
  return value
    .replace(/\b(api[_-]?key|token|password|secret)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'";]+)/gi, "$1=[redacted]")
    .replace(/\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Authorization: Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "sk-[redacted]")
    .replace(/\b\d{8,}:[A-Za-z0-9_-]{20,}\b/g, "[telegram-token-redacted]");
}

export function chunk_text(text: string, { max_chars }: { max_chars: number }): string[] {
  const limit = Math.max(max_chars, 10_000);
  if (Array.from(text).length <= limit) return [text];
  const chunks: string[] = [];
  let current: string[] = [];
  let used = 0;
  for (const block of text.split("\n\n")) {
    const chars = Array.from(block);
    if (current.length && used + chars.length + 2 > limit) {
      chunks.push(current.join("\n\n"));
      current = [];
      used = 0;
    }
    if (chars.length + 2 > limit) {
      for (let start = 0; start < chars.length; start += limit) chunks.push(chars.slice(start, start + limit).join(""));
    } else {
      current.push(block);
      used += chars.length + 2;
    }
  }
  if (current.length) chunks.push(current.join("\n\n"));
  return chunks;
}

export function summary_messages(history: string, { chunk_label }: { chunk_label?: string } = {}): CompletionMessage[] {
  const label = chunk_label ? "\nЭто " + chunk_label + "." : "";
  return [
    {
      role: "system",
      content: "Ты сжимаешь верхнюю часть истории Codex-чата для MCP-клиента. "
        + "Пиши по-русски, кратко и фактически. Сохрани важные решения, ошибки, команды, "
        + "измененные файлы, статусы, открытые вопросы и контекст текущей задачи. "
        + "Не выдумывай факты. Не включай секреты, токены, API keys или пароли.",
    },
    {
      role: "user",
      content: "Сожми следующую историю до короткого summary. "
        + "Формат: 5-12 bullets или компактные абзацы, только полезный контекст." + label + "\n\n" + history,
    },
  ];
}

export function reduce_messages(partials: string[]): CompletionMessage[] {
  const joined = partials.map((text, index) => "Частичное summary " + (index + 1) + ":\n" + text).join("\n\n---\n\n");
  return [
    {
      role: "system",
      content: "Ты объединяешь частичные summary истории Codex-чата. "
        + "Пиши по-русски, без повторов, только факты и текущий полезный контекст. Не включай секреты.",
    },
    { role: "user", content: "Объедини эти summary в одно короткое итоговое summary:\n\n" + joined },
  ];
}

export function first_line(messages: TranscriptMessage[]): number | null {
  return messages.find(item => item.source_line_start != null)?.source_line_start ?? null;
}

export function last_line(messages: TranscriptMessage[]): number | null {
  const last = messages.findLast(item => item.source_line_end != null || item.source_line_start != null);
  return last?.source_line_end ?? last?.source_line_start ?? null;
}
