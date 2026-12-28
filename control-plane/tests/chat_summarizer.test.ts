import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  filter_meaningful_messages_for_summary, split_before_latest_user, summarize_chat_history,
} from "../src/chat_summarizer.js";
import { ServerConfig } from "../src/config.js";
import { type CompletionMessage, DeepSeekClientError } from "../src/deepseek_client.js";
import { TranscriptMessage } from "../src/models.js";

const config = new ServerConfig({
  deepseek_env_path: "/nonexistent/.env", deepseek_small_history_message_limit: 0, deepseek_small_history_chars: 0,
});
const client = { chat_completion: vi.fn<(messages: CompletionMessage[]) => Promise<{ content: string; model: string }>>(async () => ({ content: " Краткое summary ", model: "test" })) };

function message(role: string, text: string, line = 1): TranscriptMessage {
  return new TranscriptMessage({
    message_id: role + line, thread_id: "thread", turn_id: "turn", role, created_at: "date" + line,
    text, source_line_start: line, source_line_end: line,
  });
}

beforeEach(() => {
  vi.stubEnv("DEEPSEEK_API_KEY", "fixture");
  vi.stubGlobal("fetch", vi.fn());
  client.chat_completion.mockClear();
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("splits at the latest user and preserves trailing operational records", () => {
  const messages = [message("user", "first"), message("assistant", "a"), message("user", "latest"), message("tool", "t")];
  expect(split_before_latest_user(messages)).toEqual({ upper: messages.slice(0, 2), lower: messages.slice(2), latest_user_index: 2 });
  const noUser = [messages[1], messages[3]];
  expect(split_before_latest_user(noUser)).toEqual({ upper: noUser, lower: [], latest_user_index: null });
});

test("only sends meaningful roles; strips secrets before the single summary request", async () => {
  const messages = [
    message("user", "token=123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ", 1),
    message("tool", "command log", 2), message("event", "task_started", 3), message("system", " ", 4),
    message("assistant", "response", 5),
  ];
  expect(filter_meaningful_messages_for_summary(messages)).toEqual([messages[0], messages[4]]);
  const summary = await summarize_chat_history(messages, config, { client });
  expect(summary.to_tool()).toMatchObject({
    status: "ok", text: "Краткое summary", model: "test",
    messages_seen: 5, messages_summarized: 2, messages_filtered_out: 3, messages_omitted_due_to_limit: 0,
    source_line_start: 1, source_line_end: 5, deepseek_calls: 1,
  });
  expect(client.chat_completion).toHaveBeenCalledTimes(1);
  const prompt = client.chat_completion.mock.calls[0][0][1].content;
  expect(prompt).toContain("token=[redacted]");
  expect(prompt).toContain("response");
  expect(prompt).not.toMatch(/123456789|command log|task_started/);
});

test("recent limit, character budget and ordinal renumbering match rendered Unicode length", async () => {
  const messages = Array.from({ length: 13 }, (_, i) => message("user", "🙂".repeat(1000) + "msg" + i, i + 1));
  const expected = messages.slice(2).map(({ text }, index) => {
    const line = index + 3;
    return `[#${index + 1} role=user time=date${line} turn_id=turn lines=${line}-${line}]\n${text}`;
  }).join("\n\n");
  const max_chars = Array.from(expected).length;
  const cutoff = (chars: number) => summarize_chat_history(messages,
    new ServerConfig({ ...config, deepseek_max_input_chars_per_chunk: chars }), { client });
  expect(await cutoff(max_chars)).toMatchObject({
    source_line_start: 3, messages_summarized: 11, estimated_chars_sent_to_deepseek: max_chars,
  });
  expect(client.chat_completion.mock.calls[0][0][1].content.endsWith(expected)).toBe(true);
  expect(await cutoff(max_chars - 1)).toMatchObject({ source_line_start: 4, messages_summarized: 10 });
  client.chat_completion.mockClear();
  const summary = await summarize_chat_history(messages, new ServerConfig({ ...config, deepseek_recent_messages_limit: 3 }), { client });
  expect(summary).toMatchObject({ status: "ok", messages_summarized: 3, messages_omitted_due_to_limit: 10, deepseek_calls: 1 });
  const prompt = client.chat_completion.mock.calls[0][0][1].content;
  expect(prompt).toContain("msg10");
  expect(prompt).not.toContain("msg9");
});

test("local summaries avoid remote calls and suppress credentials", async () => {
  const messages = [message("user", "short\r\napi_key='private key'")];
  const summary = await summarize_chat_history(messages, new ServerConfig({ deepseek_env_path: config.deepseek_env_path }), { client });
  expect(summary).toMatchObject({ status: "skipped_small_history", text: "user: short  api_key=[redacted]", deepseek_calls: 0 });
  expect(client.chat_completion).not.toHaveBeenCalled();
});

test("missing key, disabled summaries and empty history never return raw upper messages", async () => {
  vi.stubEnv("DEEPSEEK_API_KEY", undefined);
  const messages = [message("user", "upper")];
  expect(await summarize_chat_history(messages, config)).toMatchObject({
    status: "failed", text: "", warnings: ["DeepSeek API key is not configured."],
  });
  const disabled = new ServerConfig({ ...config, deepseek_summary_enabled: false });
  for (const records of [[], [message("tool", "test")], messages]) {
    expect(await summarize_chat_history(records, disabled)).toMatchObject({ status: "skipped", text: "", deepseek_calls: 0 });
  }
  const huge = [message("user", "x".repeat(15_000))];
  expect(await summarize_chat_history(huge, new ServerConfig({ ...config, deepseek_max_input_chars_per_chunk: 10_000 })))
    .toMatchObject({ status: "skipped", messages_omitted_due_to_limit: 1 });
});

test("remote errors are warnings, not fallbacks to unsummarized history", async () => {
  client.chat_completion.mockRejectedValueOnce(new DeepSeekClientError("HTTP failed"));
  client.chat_completion.mockResolvedValueOnce({ content: "  ", model: "test" });
  const summarize = () => summarize_chat_history([message("user", "sensitive")], config, { client });
  expect(await summarize()).toMatchObject({ status: "failed", text: "", deepseek_calls: 1, warnings: ["HTTP failed"] });
  expect(await summarize()).toMatchObject({ status: "failed", text: "", warnings: ["DeepSeek returned an empty summary."] });
});

test("summary rendering truncates long messages without splitting code points", async () => {
  const text = "🙂".repeat(12_000);
  await summarize_chat_history([message("user", text + "🙂")], config, { client });
  const prompt = client.chat_completion.mock.calls[0][0][1].content;
  expect(prompt.endsWith(text + "\n[message truncated before summarization]")).toBe(true);
});

test("common credentials are removed from outgoing summary prompts", async () => {
  const raw = 'api_key="abc 123" Authorization: Bearer value+xyz/ prefixsk-' + "123456789012";
  await summarize_chat_history([
    message("user", raw),
    message("user", "password=O'Brien token='foo CANARY'"),
    message("user", "password='abc\\' secret='foo CANARY'"),
    message("user", 'db_password=\n  "token": "CANARY"'),
  ], config, { client });
  const prompt = client.chat_completion.mock.calls[0][0][1].content;
  expect(prompt).toContain("api_key=[redacted] Authorization=[redacted] prefixsk-[redacted]");
  expect(prompt).toContain("password=[redacted] token=[redacted]");
  expect(prompt).not.toContain("CANARY");
});
