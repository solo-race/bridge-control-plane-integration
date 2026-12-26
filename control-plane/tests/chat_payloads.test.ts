import { afterEach, expect, test, vi } from "vitest";
import {
  budget_for_result, chat_to_tool, compact_message, filter_output_messages, latest_turn, limit_tail,
  message_to_tool, messages_to_markdown, output_title, select_messages, split_selected_messages,
  summary_cache_key, summary_to_markdown,
} from "../src/chat_payloads.js";
import { ServerConfig } from "../src/config.js";
import { Chat, TranscriptMessage, TranscriptTurn } from "../src/models.js";

const messages = ["user", "assistant", "user", "assistant", "tool"].map((role, i) => new TranscriptMessage({
  role, message_id: String(i + 1), thread_id: "thread", turn_id: i < 2 ? "old" : "new",
  created_at: "2026-12-26T01:02:0" + i + "Z", text: role + i, source_line_start: i + 1, source_line_end: i + 1,
  items: [{ type: "text" }], metadata: { origin: "transcript" },
}));

afterEach(() => vi.unstubAllEnvs());

test("legacy summary cache keys retain sub-millisecond precision and Unicode budgets", () => {
  vi.stubEnv("DEEPSEEK_SUMMARY_MODEL", "mock");
  const config = new ServerConfig({ deepseek_env_path: "/nonexistent/.env" });
  const key = (ns: bigint) => summary_cache_key("thread✨", "路径/🗂️", 14, ns, 7, config);
  expect(key(1755500100200300400n)).toBe("bd0cf18621ce0db2ccd3238603899e7ff90221556af4c729d3467183d1365aa6");
  expect(key(1755500100200300401n)).not.toBe(key(1755500100200300400n));
  expect(budget_for_result({ key: [1, "数😊", true, null], another: { foo: "bar" } }, "tool", null, ["x"])).toEqual({
    tool_name: "tool", estimated_chars_returned: 57, estimated_chars_sent_to_deepseek: 0,
    deepseek_calls: 0, cache_hit: false, truncated_fields: ["x"],
  });
});

test("all six range modes expose pagination only at actual boundaries", () => {
  expect(select_messages(messages, {})).toEqual([messages, {
    range_used: { mode: "last_messages", limit: 50 }, has_more_before: false, has_more_after: false, next_cursor: null, prev_cursor: null,
  }]);
  expect(select_messages(messages, { mode: "all" })[0]).toEqual(messages);
  expect(select_messages(messages, { limit: 1 })[0]).toEqual(messages.slice(-1));
  expect(select_messages(messages, { mode: "last_turns", limit: 1 })[0]).toEqual(messages.slice(2));
  const [between, page] = select_messages(messages, { mode: "line_range", from: 2, to: 4 });
  expect(between).toEqual(messages.slice(1, 4));
  expect(page).toMatchObject({ has_more_before: true, has_more_after: true });
  expect(select_messages(messages, { mode: "time_range", from: messages[1].created_at, to: messages[3].created_at })[0]).toEqual(between);
  expect(select_messages(messages, { mode: "token_budget", token_budget: 2 })[0]).toEqual(messages.slice(-2));
  expect(() => select_messages(messages, { mode: "bogus" })).toThrow("Unsupported range mode");
  expect(() => select_messages(messages, { limit: 0 })).toThrow("between 1 and 1000");
});

test("range without a user expands to the preceding turn but never past the selected end", () => {
  const [split, expanded] = split_selected_messages(messages, [new TranscriptMessage({ ...messages[3] })]);
  expect(expanded).toBe(true);
  expect(split).toEqual({ upper: messages.slice(0, 2), lower: messages.slice(2, 4), latest_user_index: 2 });
  expect(split_selected_messages(messages, messages.slice(-2))[0].lower).toEqual(messages.slice(-3));
  expect(split_selected_messages(messages.slice(-2), messages.slice(-2))).toEqual([
    { upper: messages.slice(-2), lower: [], latest_user_index: null }, false,
  ]);
});

test("tail truncation tracks omitted characters and removes item payloads on oversized final messages", () => {
  const oversized = new TranscriptMessage({ ...messages[3], text: "🙂".repeat(2_000) });
  const [tail, info] = limit_tail([messages[0], oversized], { max_messages: 2, max_chars: 1_000 });
  expect(info).toEqual({ tail_truncated: true, tail_omitted_messages: 1, tail_omitted_chars: 1005, has_more_tail: true });
  expect(tail[0].metadata).toEqual({ truncated: true, original_chars: 2_000, returned_chars: 1_000, origin: "transcript" });
  expect(tail[0].text).toContain("[message truncated by tail_max_chars]");
  expect(tail[0].items).toEqual([]);
  expect(oversized.items).toHaveLength(1);
  expect(compact_message(oversized).text).toBe("🙂".repeat(500) + "\n[truncated]");
  expect(limit_tail(messages, { max_messages: 3, max_chars: 12 })[0]).toEqual(messages.slice(-1));
});

test("title, preview and item projections omit optional fields and preserve their availability", () => {
  const chat = new Chat({
    chat_id: "chat", thread_id: "thread", title: "😄 hello", last_message_preview: "latest", project_path: null, project_id: null,
  });
  const limits = { title_max_chars: 1, preview_max_chars: 3 };
  expect(chat_to_tool(chat, { ...limits, include_preview: false })).toMatchObject({
    title: "😄...", title_original_chars: 7, title_truncated: true, last_message_preview: null, preview_available: true,
  });
  expect(chat_to_tool(chat, { ...limits, include_preview: true })).toMatchObject({ last_message_preview: "lat...", preview_truncated: true });
  expect(output_title(null)).toEqual([null, { title_truncated: false, title_original_chars: 0 }]);
  expect(message_to_tool(messages[0], false, false)).toMatchObject({ metadata: {}, items: [], items_available: true });
  expect(message_to_tool(messages[0], true, true)).toMatchObject({ metadata: messages[0].metadata, items: messages[0].items });
  expect(filter_output_messages(messages, { include_operational: false })).toEqual(messages.slice(0, -1));
  expect(messages_to_markdown([messages[0]])).toEqual("### user (old)\n\nuser0");
  expect(summary_to_markdown({ warnings: ["a", "b"] })).toContain("[summary unavailable]\n\nWarnings: a; b");
});

test("latest turn compares completion or start timestamps, not key order", () => {
  expect(latest_turn({})).toBeNull();
  const turns = {
    newer: new TranscriptTurn({ thread_id: "t", turn_id: "new", started_at: "2026-12-26", status: "running" }),
    older: new TranscriptTurn({ thread_id: "t", turn_id: "old", completed_at: "2026-12-25", status: "completed" }),
  };
  expect(latest_turn(turns)).toEqual({ turn_id: "new", started_at: "2026-12-26", completed_at: null, status: "running" });
});
