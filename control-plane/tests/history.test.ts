import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CodexStateReader } from "../src/codex_state.js";
import { ServerConfig } from "../src/config.js";
import { HookHistoryReader } from "../src/hook_history.js";
import { KbHistoryReader } from "../src/kb_history.js";
import { McpStorage } from "../src/storage.js";

let root: string;
let project: string;
let config: ServerConfig;
let storage: McpStorage;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plane-history-"));
  project = join(root, "project");
  mkdirSync(project);
  config = new ServerConfig({ allowed_roots: [project], kb_history_projects_root: join(root, "history") });
  storage = new McpStorage(":memory:");
});
afterEach(() => {
  storage.close();
  rmSync(root, { recursive: true, force: true });
});

it("never creates or migrates the read-only Codex state database", () => {
  const file = join(root, "state.sqlite");
  const reader = new CodexStateReader(file);
  expect(reader.list_threads()).toEqual([]);
  expect(existsSync(file)).toBe(false);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE threads(id, rollout_path, cwd, title, preview, created_at_ms, updated_at_ms,
                         archived, source, thread_source, model, reasoning_effort, sandbox_policy, approval_mode);
    INSERT INTO threads VALUES('a', 'a.jsonl', 'a', NULL, NULL, 0, 1700000000000, 0, NULL, NULL, NULL, NULL, '{}', NULL);
    INSERT INTO threads VALUES('b', 'b.jsonl', 'b', 'Title', 'ok', 'invalid', 1700000000001, 1,
      'vscode', 'user', 'mock', 'low', 'bad JSON', 'never');
  `);
  db.close();
  const bytes = readFileSync(file);
  expect(reader.list_threads()).toMatchObject([
    { thread_id: "b", archived: true, created_at: null, updated_at: "2023-11-14T22:13:20.001000+00:00",
      source: "vscode", model: "mock", sandbox_policy: { raw: "bad JSON" }, approval_mode: "never" },
    { thread_id: "a", archived: false, created_at: null, updated_at: "2023-11-14T22:13:20+00:00", title: "", sandbox_policy: {} },
  ]);
  expect(readFileSync(file)).toEqual(bytes);
  writeFileSync(file, "not a database");
  expect(() => reader.list_threads()).toThrow(expect.objectContaining({
    code: "CODEX_INTERNAL_STATE_READ_ERROR", retryable: true, details: { path: file },
  }));
});

it("filters hook projects and reconstructs turns, source lines and exact message fingerprints", () => {
  const reader = new HookHistoryReader(config, storage);
  const thread_id = "th";
  const turn_id = "t1";
  const created_at = "2026-01-01T00:00:00Z";
  storage.upsert_hook_thread({ thread_id, project_path: project, created_at, updated_at: created_at });
  storage.upsert_hook_thread({ thread_id: "unrelated", project_path: root });
  storage.upsert_hook_turn({ thread_id, turn_id, project_path: project, started_at: created_at, updated_at: created_at,
    status: "completed", permission_mode: "ask" });
  for (const [role, text] of [["user", "Hi\nthere"], ["assistant", "Hello👋"], ["tool", "data"]]) {
    storage.record_hook_message({ thread_id, turn_id, project_path: project, role, text, created_at,
      message_id: role, event_hash: role, text_kind: "text" });
  }
  expect(reader.list_thread_records()).toMatchObject([{
    thread_id, title: "Hi", last_message_preview: "Hello👋", message_count: 3, turn_count: 1,
    transcript_uri: "hook_history:th", project_name: "project", status: "completed",
  }]);
  expect(reader.locate_turn_thread(turn_id)).toBe("hook_history:th");
  expect(reader.locate_thread(thread_id)).toBe("hook_history:th");
  expect(reader.thread_id_from_uri("hook_history:th")).toBe("th");
  expect(reader.thread_id_from_uri("kb:th")).toBeNull();
  expect(reader.infer_thread_status(thread_id)).toEqual(["idle", "medium", ["hook latest turn t1 status is completed"]]);
  expect(reader.infer_thread_status("unrelated")).toEqual(["unknown", "low", ["hook history has no turn rows"]]);
  const summary = reader.parse_thread(thread_id);
  expect(summary.turns.t1).toMatchObject({ source_line_start: 1, source_line_end: 3, approval_policy: "ask" });
  expect(summary.messages[1]).toMatchObject({
    source_line_start: 2, role: "assistant", metadata: { source: "hook_history", text_kind: "text" },
    items: [{ type: "text", text: "Hello👋", metadata: { source: "hook_history", textKind: "text" } }],
  });
  expect(reader.parse_bound_turn(thread_id, turn_id, project)).toEqual(summary);
  expect(reader.parse_bound_turn(thread_id, turn_id, root)).toBeNull();
  expect(reader.parse_bound_turn("unrelated", turn_id, root)).toBeNull();
  expect(reader.parse_bound_turn(thread_id, "missing", project)).toBeNull();
  expect(reader.fingerprint(thread_id)).toEqual({
    path: "hook_history:th", message_count: 3, total_size: 18, max_mtime_ns: 1767225600000000000n, mtime: created_at,
  });
  config.hook_history_enabled = false;
  expect(reader.parse_bound_turn(thread_id, turn_id, project)).toBeNull();
  expect(reader.list_thread_records()).toEqual([]);
  expect(reader.locate_turn_thread(turn_id)).toBeNull();
  expect(reader.locate_thread(thread_id)).toBeNull();
});

it("parses BOM-prefixed KB history, skipping foreign messages and retaining hidden tool evidence", () => {
  const reader = new KbHistoryReader(config);
  const dir = join(reader.root, "key", "threads", "th");
  mkdirSync(dir, { recursive: true });
  const payload = {
    ids: { thread_id: "th", turn_id: "t1" }, project: { cwd: project }, status: "done",
    timestamps: { created_at_utc: "2026-01-01T00:00:00Z", updated_at_utc: "2026-01-02T00:00:00Z" },
    environment: { model: "mock", permission_mode: "readOnly" },
    messages: [
      { role: "assistant", text: "response", sequence: 3 },
      { role: "user", text: "title\nbody", sequence: 1 },
      { role: "tool", text: "output", type: "tool_result", sequence: 2 },
      { role: "reasoning", text: "reason", sequence: 4 },
      { role: "tool", text: "foreign", turn_id: "wrong" },
      { role: "tool", text: "foreign", thread_id: "wrong" },
    ],
  };
  writeFileSync(join(dir, "1.json"), "\ufeff" + JSON.stringify(payload));
  writeFileSync(join(dir, "2.json"), "bad json");
  const elsewhere = join(reader.root, "key", "threads", "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "1.json"), JSON.stringify({ ...payload, project: { cwd: root } }));
  expect(reader.locate_thread_dir("th")).toBe(dir);
  expect(reader.locate_thread_dir("..")).toBeNull();
  expect(reader.list_thread_records()).toMatchObject([{
    thread_id: "th", project_key: "key", thread_dir: dir, project_name: "project", status: "completed",
    title: "title", last_message_preview: "response", turn_count: 1, message_count: 6,
  }]);
  const summary = reader.parse_thread_dir(dir);
  expect(summary).toMatchObject({
    title: "title", parse_errors: 1, created_at: "2026-01-01T00:00:00+00:00", updated_at: "2026-01-02T00:00:00+00:00",
    messages: [{ message_id: "35a93069-05e3-57f1-bd76-0bc1f963bf81", role: "user" }, { role: "assistant" }],
    turns: { t1: { status: "completed", result_source: "tool", model: "mock", source_line_end: 2 } },
  });
  expect(reader.parse_thread_dir(dir, { include_reasoning: true, include_tool_outputs: true }).messages.map(row => row.role))
    .toEqual(["user", "tool", "assistant", "event"]);
  expect(reader.fingerprint(dir)).toMatchObject({ file_count: 2, total_size: statSync(join(dir, "1.json")).size + 8 });
  expect(reader.infer_thread_status(dir)).toEqual(["idle", "medium", ["kb latest turn t1 status is done"]]);
  expect(reader.infer_thread_status(join(dir, "missing"))).toEqual(["unknown", "low", ["kb history has no readable turn files"]]);
});

it("filters KB files by their own recorded project before accumulating metadata, turns and tool evidence", () => {
  const reader = new KbHistoryReader(config);
  const dir = join(reader.root, "key", "threads", "th");
  mkdirSync(dir, { recursive: true });
  for (const [id, cwd] of [["own", project], ["foreign", root], ["missing", null]]) {
    const own = id === "own";
    writeFileSync(join(dir, id + ".json"), JSON.stringify({
      ids: { thread_id: "th", turn_id: id }, project: { cwd }, status: "completed",
      timestamps: {
        created_at_utc: own ? "2026-01-02T00:00:00Z" : "2026-01-01T00:00:00Z",
        updated_at_utc: own ? "2026-01-02T00:00:00Z" : "2026-01-03T00:00:00Z",
      },
      messages: [{ role: "user", text: id }, { role: "tool", type: "tool_result", text: id }],
    }));
  }
  const summary = reader.parse_thread_dir(dir, { project_path: project });
  expect(summary).toMatchObject({
    title: "own", project_path: project, created_at: "2026-01-02T00:00:00+00:00", updated_at: "2026-01-02T00:00:00+00:00",
    messages: [{ role: "user", text: "own" }], turns: { own: { result_source: "tool" } },
  });
  expect(Object.keys(summary.turns)).toEqual(["own"]);
  expect(Object.keys(reader.parse_thread_dir(dir).turns)).toEqual(["foreign", "missing", "own"]);
});
