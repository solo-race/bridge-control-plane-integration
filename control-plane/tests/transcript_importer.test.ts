import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { TranscriptMessage, TranscriptSummary, TranscriptTurn } from "../src/models.js";
import { McpStorage } from "../src/storage.js";
import { import_transcript_summary_to_tracking, import_transcript_to_tracking, message_event_hash } from "../src/transcript_importer.js";

const ids = { turn_id: "turn", thread_id: "thread" };
const timestamp = "2026-01-01T00:00:00Z";
const message = new TranscriptMessage({
  ...ids, role: "assistant", text: "🌊".repeat(201), message_id: "msg", created_at: timestamp,
});
let db: McpStorage;
beforeEach(() => { db = new McpStorage(":memory:"); });
afterEach(() => db.close());

it("preserves the legacy message identity, including the 200-code-point boundary", () => {
  expect(message_event_hash("rollout.jsonl", message, 2)).toBe("0e767c5c877b474d5bc44adea7fa7fde08b109d7f3156d1aed7db7522cc008f9");
});

it("imports only conversation messages while preserving independent tool and artifact evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "plane-import-"));
  try {
    const path = join(dir, "rollout.jsonl");
    const rows = [{ type: "session_meta", payload: { id: "thread" }, timestamp },
      ...Object.entries({
        previous: [{ type: "agent_message", message: "Done" }],
        repeated: [{ type: "agent_message", message: "Done" }],
        empty: [{ type: "user_message", message: "request" }, { type: "function_call_output", output: " " }],
        tool: [{ type: "function_call_output", output: "private output" }],
        artifact: [{ type: "patch_apply_end", success: true, changes: { file: {} } }],
        plan: [{ type: "agent_message", message: "<proposed_plan>Steps</proposed_plan>" }],
        compact: [], error: [{ type: "agent_message", message: "partial" }, { type: "error" }],
        aborted: [{ type: "turn_aborted" }],
      }).flatMap(([turn_id, events]) => [
        { type: "turn_context", payload: { turn_id }, timestamp },
        ...[...events, { type: "task_complete", last_agent_message: turn_id === "compact" ? "plain answer" : null }]
          .map(payload => ({ type: "event_msg", payload, timestamp })),
      ])];
    writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\ninvalid");
    expect(import_transcript_to_tracking(db, path)).toEqual({
      imported: true, threadId: "thread", turnsImported: 9, messagesImported: 6, plansImported: 1, parseErrors: 1, source: "transcript",
    });
    expect(import_transcript_to_tracking(db, path)).toMatchObject({ messagesImported: 0 });
    expect(db.get_tracked_turn("tool")).toMatchObject({ status: "completed", result_source: "tool", final_message: null });
    expect(db.get_last_tracked_turn_messages("tool", 10)).toEqual([]);
    expect(db.get_tracked_turn("artifact")).toMatchObject({ result_source: "artifact" });
    expect(db.get_tracked_turn("empty")).toMatchObject({ result_source: null, last_assistant_message: null });
    expect(db.get_tracked_turn("repeated")).toMatchObject({ final_message: "Done" });
    expect(db.get_tracked_turn("compact")).toMatchObject({ final_message: "plain answer" });
    expect(db.get_tracked_turn("error")).toMatchObject({ status: "failed", final_message: null, last_assistant_message: "partial" });
    expect(db.get_tracked_turn("aborted")).toMatchObject({ status: "aborted" });
    expect(db.get_thread_plans("thread")).toMatchObject([{ status: "completed", text: "<proposed_plan>Steps</proposed_plan>" }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("does not reattribute foreign messages or overwrite an explicit runtime failure", () => {
  const turn = new TranscriptTurn({ ...ids, status: "completed", completed_at: timestamp });
  const summary = new TranscriptSummary({
    thread_id: null, title: null, project_path: null, created_at: timestamp, updated_at: timestamp, transcript_path: "path",
    messages: [new TranscriptMessage({ ...message, thread_id: "foreign" })], turns: { turn },
  });
  expect(import_transcript_summary_to_tracking(db, summary)).toMatchObject({ imported: false, reason: "missing_thread_id" });
  summary.thread_id = "thread";
  expect(import_transcript_summary_to_tracking(db, summary)).toMatchObject({ turnsImported: 1, messagesImported: 0 });
  db.update_tracked_turn_status("turn", { status: "failed", last_error: "runtime stopped", updated_at: timestamp });
  summary.messages.push(message);
  expect(import_transcript_summary_to_tracking(db, summary)).toMatchObject({ turnsImported: 0, messagesImported: 0 });
  expect(db.get_tracked_turn("turn")).toMatchObject({ status: "failed", last_error: "runtime stopped" });
  turn.thread_id = summary.thread_id = "other";
  expect(import_transcript_summary_to_tracking(db, summary)).toMatchObject({ turnsImported: 0 });
});
