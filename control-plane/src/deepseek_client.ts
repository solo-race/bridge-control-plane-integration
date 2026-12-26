import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isObject, type Payload } from "./common.js";
import type { ServerConfig } from "./config.js";
import { redact_text } from "./diagnostics.js";
import { get_logger } from "./logging_utils.js";

export const DEFAULT_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_MODEL = "deepseek-v4-flash";
const LOG = get_logger("deepseek_client");

export class DeepSeekSettings {
  readonly #api_key: string | null;
  base_url = DEFAULT_BASE_URL;
  model = DEFAULT_MODEL;
  timeout_seconds = 60;
  max_retries = 2;
  env_path: string | null = null;

  constructor({ api_key, ...options }: {
    api_key: string | null; base_url?: string; model?: string; timeout_seconds?: number;
    max_retries?: number; env_path?: string | null;
  }) {
    this.#api_key = api_key;
    Object.assign(this, options);
  }

  get api_key() { return this.#api_key; }
  get api_key_present() { return !!this.#api_key; }
  get chat_completions_url(): string {
    const base = this.base_url.trim().replace(/\/+$/, "");
    return base.endsWith("/chat/completions") ? base : base + "/chat/completions";
  }
}

export interface DeepSeekResponse { content: string; model: string; usage: Payload }
export interface CompletionMessage { role: string; content: string }
export interface CompletionOptions { max_tokens: number; temperature: number }

export class DeepSeekClientError extends Error {
  readonly retryable: boolean;
  readonly status_code: number | null;
  constructor(message: string, { retryable = false, status_code = null }: {
    retryable?: boolean; status_code?: number | null;
  } = {}) {
    super(message);
    this.name = "DeepSeekClientError";
    this.retryable = retryable;
    this.status_code = status_code;
  }
}

export class DeepSeekClient {
  constructor(readonly settings: DeepSeekSettings) {}

  async chat_completion(messages: CompletionMessage[], options: CompletionOptions): Promise<DeepSeekResponse> {
    const { api_key, model, max_retries, timeout_seconds, chat_completions_url } = this.settings;
    if (!api_key) throw new DeepSeekClientError("DeepSeek API key is not configured.");
    const body = JSON.stringify({ model, messages, stream: false, ...options });
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(chat_completions_url, {
          method: "POST", body, redirect: "manual",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + api_key },
          signal: AbortSignal.timeout(timeout_seconds * 1000),
        });
        if (!response.ok) {
          const code = response.status;
          const preview = await safe_error_body(response, api_key);
          throw new DeepSeekClientError(`DeepSeek HTTP error ${code}: ${preview}`, {
            status_code: code, retryable: code === 429 || code >= 500,
          });
        }
        const text = await response.text();
        try {
          return parse_response(JSON.parse(text), { fallback_model: model });
        } catch (error) {
          // Node's JSON parser may embed part of the response in its error message.
          const reason = error instanceof SyntaxError ? "invalid JSON" : (error as Error).message;
          throw new DeepSeekClientError("DeepSeek response parse failed: " + reason);
        }
      } catch (error) {
        const failure = error instanceof DeepSeekClientError ? error : new DeepSeekClientError(
          "DeepSeek request failed: " + (error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network error"),
          { retryable: true },
        );
        if (!failure.retryable || attempt >= max_retries) throw failure;
        await delay(Math.min(2 ** attempt, 8) * 1000);
      }
    }
  }
}

export function load_deepseek_settings(config: ServerConfig): DeepSeekSettings {
  const env = read_dotenv(config.deepseek_env_path);
  const value = (key: string) => process.env[key] || env[key];
  const settings = new DeepSeekSettings({
    api_key: value("DEEPSEEK_API_KEY") || null,
    base_url: value("DEEPSEEK_BASE_URL") || DEFAULT_BASE_URL,
    model: value("DEEPSEEK_SUMMARY_MODEL") || DEFAULT_MODEL,
    timeout_seconds: Math.min(positive_int(value("DEEPSEEK_TIMEOUT_SECONDS"), 60), Math.max(1, config.deepseek_summary_timeout_cap_seconds)),
    max_retries: Math.min(non_negative_int(value("DEEPSEEK_MAX_RETRIES"), 2), Math.max(0, config.deepseek_summary_max_retries_cap)),
    env_path: config.deepseek_env_path,
  });
  LOG.info("deepseek settings loaded key_present=%s model=%s timeout=%d retries=%d",
    settings.api_key_present, settings.model, settings.timeout_seconds, settings.max_retries);
  return settings;
}

export function read_dotenv(path: string): Record<string, string> {
  const values: Record<string, string> = Object.create(null);
  let data: string;
  try {
    data = readFileSync(path, "utf8");
  } catch {
    LOG.warning("deepseek env file unavailable path=%s", path);
    return values;
  }
  for (const raw of data.split(/\r\n?|\n/)) {
    const line = raw.trim();
    const equal = line.indexOf("=");
    if (line.startsWith("#") || equal < 1) continue;
    const key = line.slice(0, equal).trim();
    let value = line.slice(equal + 1).trim();
    if (value.length >= 2 && /^['"]/.test(value) && value[0] === value.at(-1)) value = value.slice(1, -1);
    values[key] = value;
  }
  return values;
}

export function parse_response(data: unknown, { fallback_model }: { fallback_model: string }): DeepSeekResponse {
  if (!isObject(data) || !Array.isArray(data.choices) || !data.choices.length) throw new Error("missing choices");
  const message = data.choices[0]?.message;
  if (!isObject(message)) throw new Error("missing message");
  if (typeof message.content !== "string") throw new Error("missing content");
  return {
    content: message.content,
    model: String(data.model || fallback_model),
    usage: isObject(data.usage) ? data.usage : {},
  };
}

export async function safe_error_body(response: Response, api_key: string, limit = 1000): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(limit);
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      size += Buffer.from(value.buffer, value.byteOffset, value.byteLength).copy(bytes, size);
    }
    return redact_text(bytes.toString("utf8", 0, size).replaceAll(api_key, "[redacted]").replace(/[\r\n]/g, " "));
  } catch {
    return "";
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function non_negative_int(value: unknown, fallback: number): number {
  const text = String(value).trim();
  return /^[+]?\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : fallback;
}

export function positive_int(value: unknown, fallback: number): number {
  return non_negative_int(value, fallback) || fallback;
}
