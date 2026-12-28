import { afterEach, beforeEach, expect, it } from "vitest";
import { McpStorage } from "../src/storage.js";

let db: McpStorage;
const ids = { turn_id: "turn", thread_id: "thread" };
beforeEach(() => {
  db = new McpStorage(":memory:");
  db.upsert_tracked_turn({ ...ids, status: "accepted", started_at: "a", updated_at: "a", last_error: "temporary" });
});
afterEach(() => db.close());

it("attributes only non-empty matching assistant messages and deduplicates events", () => {
  const message = { ...ids, event_hash: "hash", created_at: "b", text: "answer", role: "assistant" };
  expect(db.record_tracked_turn_message(message)).toBe(true);
  expect(db.record_tracked_turn_message({ ...message, text: "replayed" })).toBe(false);
  db.record_tracked_turn_message({ ...message, event_hash: "b", text: "request", role: "user" });
  db.record_tracked_turn_message({ ...message, event_hash: "c", text: "  \n" });
  db.record_tracked_turn_message({ ...message, event_hash: "d", text: "other", created_at: "c" }, { attributed: false });
  db.record_tracked_turn_message({ ...message, event_hash: "e", text: "wrong", thread_id: "other", created_at: "d" });
  expect(db.get_running_tracked_turns()).toMatchObject([{
    ...ids, last_assistant_message: "answer", first_message_at: "b", accepted_at: "a", updated_at: "c",
  }]);
  expect(db.count_tracked_turn_messages("turn")).toBe(5);
  expect(db.get_last_tracked_turn_messages("turn", 2).map(m => m.text)).toEqual(["other", "wrong"]);
  db.upsert_tracked_turn({ ...ids, status: "started", started_at: "e", updated_at: "e", last_event_seq: 1 });
  const row = db.get_latest_tracked_turn_for_thread("thread");
  expect(row).toMatchObject({ started_at: "a", accepted_at: "a", first_message_at: "b", last_error: "temporary" });
  expect(row?.last_event_seq).toBeGreaterThan(1);
  db.update_tracked_turn_status("turn", {
    status: "completed", updated_at: "f", final_message: "answer", completed_at: "f", clear_last_error: true,
  });
  expect(db.get_running_tracked_turns()).toEqual([]);
  expect(db.list_tracked_turns_for_thread("thread", { limit: 1 })).toMatchObject([{
    status: "completed", last_assistant_message: "answer", final_message: "answer", last_error: null,
  }]);
});

it("keeps scoped progress events chronological and summarizes the latest token and reroute evidence", () => {
  expect(db.tracked_turn_progress_summary("turn")).toEqual({
    eventCount: 0, latestProgressAt: null, tokenUsageEvent: null, warnings: [], modelReroutes: [],
  });
  const categories = ["warning", "token_usage", "model_reroute", "warning", "token_usage", "execution"];
  for (const [i, category] of categories.entries()) {
    const event = {
      ...ids, category, event_type: "progress", event_hash: String(i), created_at: "t" + i,
      result_source: category === "execution" ? "execution" : null,
    };
    expect(db.record_tracked_turn_progress_event(event)).toBe(true);
    expect(db.record_tracked_turn_progress_event(event)).toBe(false);
  }
  expect(db.count_tracked_turn_progress_events({ thread_id: "other" })).toBe(0);
  expect(db.list_tracked_turn_progress_events({ ...ids, categories: ["token_usage", "warning"], since: "t2" })
    .map(row => row.event_hash)).toEqual(["3", "4"]);
  expect(db.tracked_turn_progress_summary("turn", { warning_limit: 1 })).toMatchObject({
    eventCount: 6, latestProgressAt: "t5", tokenUsageEvent: { event_hash: "4" },
    warnings: [{ event_hash: "3" }], modelReroutes: [{ event_hash: "2" }],
  });
  expect(db.get_tracked_turn("turn")).toMatchObject({ updated_at: "t5", result_source: "execution" });
});

it("applies each plan delta once and never overwrites completed plans with replayed previews", () => {
  const delta = { ...ids, item_id: "i", event_hash: "e", delta: "One", created_at: "a", event_type: "plan" };
  expect(db.append_tracked_plan_delta(delta)).toBe(true);
  expect(db.append_tracked_plan_delta(delta)).toBe(false);
  expect(db.append_tracked_plan_delta({ ...delta, delta: " Two", sequence: 4, event_hash: "f" })).toBe(true);
  expect(db.get_tracked_turn_plans("turn", "thread")).toMatchObject([{ text: "One Two", sequence: 4 }]);
  const result = { ...ids, item_id: "i", status: "completed", text: "Done", updated_at: "b", completed_at: "b" };
  db.upsert_tracked_plan_item(result);
  db.append_tracked_plan_delta({ ...delta, event_hash: "g" });
  db.upsert_tracked_plan_item({ ...result, text: " " });
  db.upsert_tracked_plan_item({ ...result, text: "partial", status: "in_progress" });
  db.upsert_tracked_plan_item({ ...ids, item_id: "j", status: "in_progress", text: "new", updated_at: "c" });
  expect(db.get_latest_plan_for_turn("turn")).toMatchObject({ status: "completed", text: "Done", sequence: 4 });
  db.upsert_tracked_plan_item({ ...result, text: "Updated" });
  expect(db.get_thread_plans("thread").map(row => row.text)).toEqual(["Updated", "new"]);
});
