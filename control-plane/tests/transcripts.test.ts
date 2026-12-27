import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  infer_transcript_tail_status, iter_transcript_files, parse_transcript, read_session_meta,
} from "../src/transcripts.js";

let dir: string, path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "transcript-"));
  path = join(dir, "rollout.jsonl");
});
afterEach(() => rmSync(dir, { force: true, recursive: true }));

const meta = { type: "session_meta", payload: { id: "thread-1", cwd: "D:\\Projects\\Example" } };
const context = { type: "turn_context", payload: { turn_id: "turn-1", model: "gpt-5.5", approval_policy: "never", sandbox_policy: { type: "read-only" } } };
function write(...rows: unknown[]) {
  writeFileSync(path, rows.map((row, i) => typeof row === "string" ? row : JSON.stringify({
    timestamp: `2026-05-24T10:00:${String(i).padStart(2, "0")}Z`, ...(row as object),
  })).join("\n"));
}
function event(type: string, fields = {}) { return { type: "event_msg", payload: { type, ...fields } }; }

it("reads session metadata and stable messages, omitting duplicate terminal output", () => {
  write(meta, context, event("task_started"), event("message", { role: "user", content: [{ text: "hello" }, "\nmore"] }),
    event("function_call", { name: "tool_a", arguments: '{"x":1}' }),
    event("message", { role: "assistant", content: [{ text: "world" }] }),
    event("task_complete", { last_agent_message: "world" }));
  expect(read_session_meta(path)).toMatchObject({ thread_id: "thread-1", cwd: "D:\\Projects\\Example", model_provider: null });
  const summary = parse_transcript(path);
  expect(summary).toMatchObject({ thread_id: "thread-1", project_path: "D:\\Projects\\Example", title: "hello", parse_errors: 0 });
  expect(summary.turns["turn-1"]).toMatchObject({ model: "gpt-5.5", status: "completed", source_line_start: 2, source_line_end: 7 });
  expect(summary.messages.map(m => m.role)).toEqual(["user", "tool", "assistant"]);
  expect(summary.messages[0].to_tool(false)).toEqual({
    message_id: "15b4b01a-30a6-55b4-8d05-b8b4d358ca88", turn_id: "turn-1", role: "user", text: "hello\nmore",
    created_at: "2026-05-24T10:00:03Z", items: [{ type: "text", text: "hello\nmore", metadata: {} }], metadata: {},
  });
  expect(summary.messages[1].to_tool(true).metadata).toEqual({ payload_type: "function_call" });
  expect(infer_transcript_tail_status(path)).toEqual(["idle", "medium", ["tail latest turn turn-1 status is completed"]]);
});

it("does not treat a malformed rollout cwd as an omitted one", () => {
  write({ type: "session_meta", payload: { id: "thread", cwd: {} } });
  expect(read_session_meta(path)).toBeNull();
  write({ type: "session_meta", payload: { id: "thread" } });
  expect(read_session_meta(path)?.cwd).toBe("");
});

it("renders structured tool arguments and inputs as JSON before truncating by code point", () => {
  const query = { query: "needle", filters: ["first", "second"] };
  const input = [{ command: "😀".repeat(4100) }];
  write(meta, context, event("tool_search_call", { arguments: query }),
    event("custom_tool_call", { name: "shell", input }), event("function_call", { arguments: "already text" }));
  const [search, shell, plain] = parse_transcript(path).messages;
  expect(search.text).toBe(JSON.stringify(query));
  expect(search.items[0].text).toBe(search.text);
  const chars = Array.from(JSON.stringify(input));
  expect(shell.text).toBe(chars.slice(0, 4000).join("") + "\n[truncated]");
  expect(shell.items[0].metadata).toEqual({
    tool_name: "shell", truncated: true, original_chars: chars.length, returned_chars: 4000,
  });
  expect(plain.text).toBe("already text");
  expect(parse_transcript(path, { include_tool_calls: false }).messages).toEqual([]);
});

it("infers status from a bounded tail, skipping the partial first row", () => {
  write(meta, context, "x".repeat(5000), event("task_started", { turnId: "turn-1" }), "{");
  expect(infer_transcript_tail_status(path, { max_bytes: 512 })).toEqual([
    "running", "medium", ["tail latest turn turn-1 status is running", "tail parse errors: 1"],
  ]);
  write(meta, context, event("turn_aborted"));
  expect(infer_transcript_tail_status(path).slice(0, 2)).toEqual(["failed", "medium"]);
  write(meta);
  expect(infer_transcript_tail_status(path)).toEqual(["idle", "low", ["transcript tail has no turns"]]);
});

it("retains evidence independent of visibility, truncates by code point and handles incomplete rows", () => {
  const output = "😀".repeat(17000);
  write(meta, context, event("function_call", { name: "tool_a" }), "{", event("function_call_output", { output }),
    event("reasoning", { text: "internal" }), event("task_complete", { last_agent_message: "done" }));
  const summary = parse_transcript(path, { include_tool_calls: false });
  expect(summary.parse_errors).toBe(1);
  expect(summary.messages.map(m => m.text)).toEqual(["done"]);
  expect(summary.turns["turn-1"].result_source).toBe("tool");
  const visible = parse_transcript(path, { include_tool_outputs: true, include_reasoning: true });
  expect(visible.messages[1].text).toEqual("😀".repeat(4000) + "\n[truncated]");
  expect(visible.messages[1].items[0].metadata).toEqual({ truncated: true, original_chars: 17000, returned_chars: 4000 });
  expect(visible.messages[2].text).toEqual("internal");
});

it("does not turn failures or empty patches into successful evidence", () => {
  write(meta, event("task_started", { turnId: "__proto__" }), event("patch_apply_end", { success: true, changes: {} }),
    event("error"), event("task_complete"), event("task_started", { turnId: "next" }),
    event("patch_apply_end", { success: true, changes: { file: {} } }));
  const { turns } = parse_transcript(path);
  expect(turns["__proto__"]).toMatchObject({ status: "failed", result_source: null });
  expect(turns.next.result_source).toBe("artifact");
});

it("distinguishes missing, active and archived rollouts", () => {
  expect(parse_transcript(path).parse_errors).toBe(1);
  expect(read_session_meta(path)).toBeNull();
  expect(infer_transcript_tail_status(path)).toEqual(["unknown", "low", ["failed to read transcript tail"]]);
  const active = join(dir, "sessions"), archived = join(dir, "archived");
  mkdirSync(join(active, "day"), { recursive: true });
  mkdirSync(archived);
  const current = join(active, "day", "session.jsonl");
  const old = join(archived, "session.jsonl");
  for (const file of [current, old, join(active, "ignore.json")]) writeFileSync(file, "");
  expect([...iter_transcript_files(active, archived)]).toEqual([[current, false], [old, true]]);
  expect([...iter_transcript_files(active, archived, false)]).toEqual([[current, false]]);
});
