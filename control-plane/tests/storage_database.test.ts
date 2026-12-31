import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpStorage } from "../src/storage.js";
import { is_sqlite_busy } from "../src/storage_database.js";

let path: string;
let storage: McpStorage;

beforeEach(() => {
  path = mkdtempSync(join(tmpdir(), "mcp-db-"));
  storage = new McpStorage(join(path, "nested", "mcp.sqlite"));
});

afterEach(() => {
  storage.close();
  rmSync(path, { recursive: true });
});

it("initializes WAL, foreign keys, Unicode full-text search and 64-bit checkpoints", () => {
  expect(storage.get("PRAGMA journal_mode")).toEqual({ journal_mode: "wal" });
  expect(storage.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
  expect(storage.get("PRAGMA busy_timeout")).toEqual({ timeout: 30000 });
  storage.run("INSERT INTO chat_search_fts (title, preview, text) VALUES (?, ?, ?)", ["T", "", "résumé"]);
  expect(storage.get("SELECT title FROM chat_search_fts WHERE chat_search_fts MATCH ?", ["resume"])).toEqual({ title: "T" });
  const ns = 1779667205000000123n;
  storage.run("INSERT INTO chat_search_transcripts (transcript_path, thread_id, size, mtime_ns, indexed_at) VALUES (?,?,?,?,?)",
    ["transcript", "thread", 112, ns, "now"]);
  storage.close();
  expect(storage.get("SELECT size, mtime_ns FROM chat_search_transcripts")).toEqual({ size: 112, mtime_ns: ns });
});

it("does not provision retired tables or remove data from older databases", () => {
  const tables = ["transcript_files", "turns", "messages", "active_state", "codex_thread_index", "codex_turn_state", "schema_migrations"];
  expect(storage.all("SELECT name FROM sqlite_schema WHERE type='table'").filter(row => tables.includes(row.name))).toEqual([]);
  storage.connection.exec("CREATE TABLE messages(text TEXT); INSERT INTO messages VALUES ('legacy')");
  storage.close();
  expect(storage.get("SELECT * FROM messages")).toEqual({ text: "legacy" });
});

it("indexes the latest snapshot by type and time on fresh and legacy databases", () => {
  const latest = () => storage.all(
    "EXPLAIN QUERY PLAN SELECT * FROM codex_status_snapshots WHERE snapshot_type = ? ORDER BY created_at DESC LIMIT 1",
    ["worker"],
  ).map(row => row.detail).join(" ");
  expect(latest()).toContain("idx_codex_status_snapshots_latest");
  expect(latest()).not.toContain("TEMP B-TREE");
  storage.connection.exec(`
    DROP INDEX idx_codex_status_snapshots_latest;
    CREATE INDEX idx_codex_status_snapshots_type ON codex_status_snapshots(snapshot_type, scope_id, created_at);
    INSERT INTO codex_status_snapshots(snapshot_key, snapshot_type, scope_id, payload_json, created_at)
    VALUES ('older', 'worker', 'z', '{}', '1'), ('newer', 'worker', 'a', '{}', '2');
  `);
  storage.close();
  expect(storage.get_latest_status_snapshot("worker")).toMatchObject({ snapshot_key: "newer", scope_id: "a" });
  expect(latest()).toContain("idx_codex_status_snapshots_latest");
  expect(latest()).not.toContain("TEMP B-TREE");
  expect(storage.get("SELECT 1 FROM sqlite_schema WHERE name = 'idx_codex_status_snapshots_type'")).toBeNull();
});

it("migrates legacy columns, indices and transcript output exactly once", () => {
  storage.connection.exec(`
    ALTER TABLE tracked_turns DROP COLUMN result_source;
    ALTER TABLE pending_interactions DROP COLUMN response_redacted;
    ALTER TABLE codex_workers DROP COLUMN runners_json;
    INSERT INTO codex_workers(worker_id, role, status, started_at, last_heartbeat_at)
      VALUES ('legacy', 'worker', 'running', 'then', 'then');
    DROP INDEX idx_codex_operations_lease;
    ALTER TABLE codex_operations DROP COLUMN lease_expires_at;
    ALTER TABLE codex_operations DROP COLUMN max_attempts;
    ALTER TABLE codex_workflows DROP COLUMN goal_sync_state;
    DROP INDEX idx_codex_workflows_review_thread;
    ALTER TABLE codex_workflows DROP COLUMN review_thread_id;
    INSERT INTO tracked_turns (turn_id, thread_id, status, last_assistant_message, source) VALUES
      ('one', 'th', 'completed', 'request', 'transcript'),
      ('two', 'th', 'completed', 'request', 'transcript'),
      ('three', 'th', 'completed', 'from runtime', 'app_server');
    INSERT INTO tracked_turn_messages (event_hash, turn_id, thread_id, role, text) VALUES
      ('e1','one','th','user','request'),
      ('e2','two','th','assistant','answer'),
      ('e3','two','th','user','request'),
      ('e4','two','th','assistant',char(9,10,13,32)),
      ('e5','two','wrong-thread','assistant','unrelated');
    INSERT INTO codex_workflows(workflow_id, project_id, thread_id, plan_turn_id, phase, status, created_at, updated_at)
      VALUES ('wf', 'project', 'th', 'one', 'planning', 'planning', 'then', 'then');
    INSERT INTO codex_operations(operation_id, operation_type, status, phase, request_json, created_at, updated_at)
      VALUES ('op', 'start_chat', 'queued', 'queued', '{}', 'then', 'then');
  `);
  storage.close();
  storage.connect();
  expect(storage.all("SELECT last_assistant_message, result_source FROM tracked_turns ORDER BY rowid")).toEqual([
    { last_assistant_message: null, result_source: null },
    { last_assistant_message: "answer", result_source: null },
    { last_assistant_message: "from runtime", result_source: null },
  ]);
  expect(storage.get("SELECT goal_sync_state, review_thread_id FROM codex_workflows"))
    .toEqual({ goal_sync_state: "not_configured", review_thread_id: null });
  expect(storage.get("SELECT lease_expires_at, max_attempts FROM codex_operations"))
    .toEqual({ lease_expires_at: null, max_attempts: 3 });
  expect(storage.get("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name IN ('idx_codex_operations_lease', 'idx_codex_workflows_review_thread')"))
    .toEqual({ n: 2 });
  expect(storage.get("SELECT response_redacted FROM pending_interactions")).toBeNull();
  expect(storage.get_worker("legacy")).toMatchObject({ status: "running", runners_json: null });
  storage.run("UPDATE tracked_turns SET last_assistant_message='new answer' WHERE turn_id='one'");
  storage.close();
  expect(storage.get("SELECT last_assistant_message FROM tracked_turns WHERE turn_id='one'"))
    .toEqual({ last_assistant_message: "new answer" });
});

it("retains existing project identity and creation time during a catalog refresh", () => {
  const project = {
    project_id: "p1", name: "old", path: "/tmp/p", normalized_path_key: "/tmp/p",
    created_at: "t1", updated_at: "t1", source: "state",
  };
  storage.upsert_project(project);
  storage.upsert_project({ ...project, name: "new", project_id: "p2", created_at: "t2", updated_at: "t2" });
  expect(storage.all("SELECT project_id, name, created_at, updated_at FROM projects"))
    .toEqual([{ project_id: "p1", name: "new", created_at: "t1", updated_at: "t2" }]);
  const chat = {
    chat_id: "c", thread_id: "th", project_id: "p1", archived: false, created_at: "t1",
    status: "running", status_confidence: "high", source: "state", updated_at_local: "t1",
  };
  storage.upsert_chat(chat);
  storage.upsert_chat({ ...chat, status: "completed", archived: true, created_at: "t3" });
  expect(storage.all("SELECT status, archived, created_at FROM chats"))
    .toEqual([{ status: "completed", archived: 1, created_at: "t1" }]);
});

it("rolls back failures and distinguishes lock contention from permanent errors", () => {
  storage.run("CREATE TABLE scratch(name TEXT PRIMARY KEY, applied_at TEXT)");
  const other = new McpStorage(storage.path);
  try {
    other.connect();
    other.connection.exec("PRAGMA busy_timeout=0");
    expect(() => storage.transaction(() => {
      storage.run("INSERT INTO scratch VALUES ('test','now')");
      expect(other.get("SELECT * FROM scratch")).toBeNull();
      let error: unknown;
      try {
        other.execute_write_with_retry("DELETE FROM scratch");
      } catch (cause) {
        error = cause;
      }
      expect(is_sqlite_busy(error)).toBe(true);
      storage.run("INSERT INTO scratch VALUES ('test','later')");
    })).toThrow(/UNIQUE/);
    expect(storage.connection.isTransaction).toBe(false);
    expect(storage.get("SELECT * FROM scratch")).toBeNull();
    expect(is_sqlite_busy(new Error("database table is locked"))).toBe(true);
    expect(is_sqlite_busy({ errcode: 517 })).toBe(true);
    expect(is_sqlite_busy(new Error("no such column"))).toBe(false);
    expect(is_sqlite_busy(new Error("syntax error"))).toBe(false);
  } finally {
    other.close();
  }
});

it("retries busy writes without replaying committed data and leaves outer transactions in control", () => {
  const peer = new McpStorage(storage.path);
  try {
    peer.connect();
    storage.run("CREATE TABLE scratch(name TEXT PRIMARY KEY)");
    const run = vi.spyOn(storage, "run").mockImplementationOnce(() => { throw new Error("database is locked"); });
    const insert = "INSERT INTO scratch VALUES (?)";
    storage.execute_write_with_retry(insert, ["a"]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(peer.all("SELECT * FROM scratch")).toEqual([{ name: "a" }]);
    expect(() => storage.execute_write_with_retry(insert, ["a"])).toThrow(/UNIQUE/);
    expect(run).toHaveBeenCalledTimes(3);
    run.mockRestore();
    expect(() => storage.transaction(() => {
      storage.create_worker_command({
        command_id: "cmd", command_type: "start", status: "queued", request: {}, created_at: "a", updated_at: "a",
      });
      storage.record_app_server_event("out", { id: "id" }, "a");
      expect(peer.get_worker_command("cmd")).toBeNull();
      throw new Error("abort");
    })).toThrow("abort");
    expect(storage.get_worker_command("cmd")).toBeNull();
    expect(storage.list_app_server_events()).toEqual([]);
  } finally {
    peer.close();
  }
});
