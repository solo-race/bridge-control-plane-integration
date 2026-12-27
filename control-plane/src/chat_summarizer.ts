import { truncate_text, type Payload } from "./common.js";
import type { ServerConfig } from "./config.js";
import {
  type CompletionMessage, type CompletionOptions, DeepSeekClient, DeepSeekClientError,
  DEFAULT_MODEL, load_deepseek_settings,
} from "./deepseek_client.js";
import { get_logger } from "./logging_utils.js";
import type { TranscriptMessage } from "./models.js";

const LOG = get_logger("chat_summarizer");
const MAX_RENDERED_MESSAGE_CHARS = 12_000;
export const MEANINGFUL_SUMMARY_ROLES = new Set(["user", "assistant", "system"]);

interface SummaryClient {
  chat_completion(messages: CompletionMessage[], options: CompletionOptions): Promise<{ content: string; model?: string }>;
}

export interface ChatHistorySplit {
  upper: TranscriptMessage[];
  lower: TranscriptMessage[];
  latest_user_index: number | null;
}

class HistorySummaryResult {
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
  const { limited, chars, rendered } = render_recent_history(meaningful, config);
  const result = new HistorySummaryResult();
  result.model = settings.model;
  result.messages_seen = messages.length;
  result.messages_summarized = limited.length;
  result.messages_filtered_out = messages.length - meaningful.length;
  result.messages_omitted_due_to_limit = meaningful.length - limited.length;
  result.source_line_start = first_line(limited);
  result.source_line_end = last_source_line(limited);

  if (!limited.length) {
    if (!messages.length) result.warnings.push("No history exists before the latest user/orchestrator message.");
    else if (!meaningful.length) result.warnings.push("No meaningful user/assistant/system messages exist before the latest user/orchestrator message.");
    else result.warnings.push("No meaningful messages fit the DeepSeek single-request input limit.");
    return result;
  }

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

function render_recent_history(messages: TranscriptMessage[], config: ServerConfig) {
  const count = Math.min(messages.length, Math.max(config.deepseek_recent_messages_limit, 1));
  const budget = Math.max(config.deepseek_max_input_chars_per_chunk, 10_000);
  const bodies: string[] = [];
  const prefix = (ordinal: number) => "[#" + ordinal + " ";
  let chars = 0;
  // Select newest first. The combined width of ordinals 1..n is the same
  // in either order, so each body only needs to be redacted and rendered once.
  for (let i = 1; i <= count; i++) {
    const body = render_message_body(messages[messages.length - i]);
    const size = prefix(i).length + Array.from(body).length + (i > 1 ? 2 : 0);
    if (chars + size > budget) break;
    chars += size;
    bodies.push(body);
  }
  const limited = messages.slice(messages.length - bodies.length);
  const rendered = bodies.reverse().map((body, i) => prefix(i + 1) + body).join("\n\n");
  return { limited, chars, rendered };
}

function local_small_history_summary(messages: TranscriptMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    const text = redact_sensitive_text(message.text || "").trim().replace(/[\r\n]/g, " ");
    if (text) parts.push(message.role + ": " + truncate_text(text, 500)[0]);
  }
  return parts.join("\n");
}

function render_message_body(message: TranscriptMessage): string {
  const metadata = ["role=" + message.role];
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
  return metadata.join(" ") + "]\n" + text;
}

export function redact_sensitive_text(value: string): string {
  return value
    .replace(/\b(api[_-]?key|token|password|secret)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'";]+)/gi, "$1=[redacted]")
    .replace(/\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Authorization: Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, "sk-[redacted]")
    .replace(/\b\d{8,}:[A-Za-z0-9_-]{20,}\b/g, "[telegram-token-redacted]");
}

function summary_messages(history: string): CompletionMessage[] {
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
        + "Формат: 5-12 bullets или компактные абзацы, только полезный контекст.\n\n" + history,
    },
  ];
}

function first_line(messages: TranscriptMessage[]): number | null {
  return messages.find(item => item.source_line_start != null)?.source_line_start ?? null;
}

export function last_source_line(messages: TranscriptMessage[]): number | null {
  const last = messages.findLast(item => item.source_line_end != null || item.source_line_start != null);
  return last?.source_line_end ?? last?.source_line_start ?? null;
}
