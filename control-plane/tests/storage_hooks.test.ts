import { afterEach, beforeEach, expect, it } from "vitest";
import { McpStorage } from "../src/storage.js";

let db: McpStorage;
const ids = { turn_id: "turn", thread_id: "thread" };
beforeEach(() => { db = new McpStorage(":memory:"); });
afterEach(() => db.close());

it("keeps hook messages, corrections, hashes and the full-text index consistent", () => {
  const query = (word: string) => db.all("SELECT * FROM codex_hook_messages_fts WHERE codex_hook_messages_fts MATCH ?", [word]);
  const message = { ...ids, message_id: "m", event_hash: "h", role: "assistant", text: "old", created_at: "c" };
  expect(db.record_hook_message(message)).toBe(true);
  expect(query("old")).toMatchObject([{ ...ids, message_id: "m" }]);
  expect(db.record_hook_message({ ...message, text: "different", message_id: "other" })).toBe(false);
  expect(db.record_hook_message({ ...message, text: "corrected", event_hash: "new" })).toBe(false);
  expect(query("old")).toEqual([]);
  expect(query("different")).toEqual([]);
  expect(query("corrected")).toMatchObject([{ ...ids, message_id: "m" }]);
  expect(db.list_hook_messages(ids)).toMatchObject([{ ...ids, message_id: "m", event_hash: "new", text: "corrected" }]);
  expect(db.count_hook_messages({ thread_id: ids.thread_id, turn_id: "wrong" })).toBe(0);
  expect(db.count_hook_messages()).toBe(1);
  expect(db.hook_history_status()).toEqual({ threadCount: 0, turnCount: 0, messageCount: 1, lastHookEventAt: "c" });
  db.connection.exec("DROP TABLE codex_hook_messages_fts");
  expect(() => db.record_hook_message({ ...message, event_hash: "another" })).toThrow();
  expect(db.list_hook_messages()[0].text).toBe("corrected");
});

it("preserves hook history metadata across replays, except explicit error clearing", () => {
  db.upsert_hook_thread({ ...ids, updated_at: "b", title: "title" });
  db.upsert_hook_thread({ ...ids, updated_at: "a" });
  db.upsert_hook_turn({ ...ids, status: "running", updated_at: "c", last_error: "error", model: "model" });
  db.upsert_hook_turn({ ...ids, status: "completed", updated_at: "b", clear_last_error: true });
  expect(db.find_hook_thread_by_turn(ids.turn_id)).toMatchObject({ title: "title", updated_at: "b", source: "hook_history" });
  expect(db.list_hook_threads()).toEqual([db.get_hook_thread(ids.thread_id)]);
  expect(db.get_hook_turn(ids.turn_id)).toMatchObject({ status: "completed", updated_at: "c", last_error: null, model: "model" });
  expect(db.list_hook_turns(ids.thread_id)).toEqual([db.get_hook_turn(ids.turn_id)]);
  expect(db.hook_history_status()).toEqual({ threadCount: 1, turnCount: 1, messageCount: 0, lastHookEventAt: "c" });
});

it("preserves cache timestamps, exact transcript identity, strict summary boundaries and budget audits", () => {
  const summary = {
    cache_key: "k", thread_id: "thread", transcript_path: "/transcript", transcript_size: 10,
    transcript_mtime_ns: 1782222222123456789n, model: "test", filter_version: "one",
    summary_json: '{"text":"summary"}', created_at: "a", last_used_at: "a",
  };
  expect(db.has_summary_cache_for_thread("thread")).toBe(false);
  expect(db.get_summary_cache("k", "b")).toBeNull();
  db.upsert_summary_cache(summary);
  db.upsert_summary_cache({ ...summary, created_at: "b", summary_json: '{"text":"fresh"}' });
  expect(db.has_summary_cache_for_thread("thread")).toBe(true);
  expect(db.get_summary_cache("k", "c")).toEqual({ text: "fresh", created_at: "a" });
  expect(db.get("SELECT * FROM summary_cache")).toMatchObject({ last_used_at: "c", transcript_mtime_ns: summary.transcript_mtime_ns });
  db.upsert_rolling_summary({ ...summary, source_line_end: 10, summary_text: "cached", updated_at: "d" });
  for (const boundary of [null, 9, 10]) expect(db.get_rolling_summary("thread", "/transcript", boundary)).toBeNull();
  expect(db.get_rolling_summary("thread", "/other", 11)).toBeNull();
  expect(db.get_rolling_summary("thread", "/transcript", 11)?.summary_text).toBe("cached");
  db.record_budget_audit("tool", "thread", { words: 12 }, "d");
  expect(db.get("SELECT * FROM budget_audit")).toMatchObject({ tool_name: "tool", budget_json: '{"words":12}' });
});
