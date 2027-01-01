import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpStorage } from "../src/storage.js";
import { is_sqlite_busy, LOCK_BUDGET_MS, sqlite_busy_details } from "../src/storage_database.js";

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
  expect(storage.get("PRAGMA busy_timeout")).toEqual({ timeout: 100 });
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

it("opens a current WAL database without a writer lock, but waits for a required migration", () => {
  storage.connect();
  const peer = new McpStorage(storage.path);
  const exec = vi.spyOn(DatabaseSync.prototype, "exec");
  try {
    storage.transaction(() => {
      exec.mockClear();
      expect(peer.get("SELECT COUNT(*) n FROM codex_workers")).toEqual({ n: 0 });
      expect(exec.mock.calls).toEqual([["PRAGMA busy_timeout=100"], ["PRAGMA synchronous=NORMAL"]]);
    });
    peer.close();
    storage.connection.exec("DROP INDEX idx_codex_workers_status");
    storage.transaction(() => {
      exec.mockClear();
      let error;
      try { peer.connect(); } catch (cause) { error = cause; }
      expect(error).toMatchObject({ errcode: 5 });
      expect(sqlite_busy_details(error)).toMatchObject({ category: "sqlite_busy", lockWaitMs: expect.any(Number) });
      expect(exec).toHaveBeenCalledWith("BEGIN EXCLUSIVE");
      expect(exec).not.toHaveBeenCalledWith("COMMIT");
    });
    exec.mockClear();
    peer.connect();
    expect(exec).toHaveBeenCalledWith("COMMIT");
    expect(storage.get("SELECT 1 FROM sqlite_schema WHERE name='idx_codex_workers_status'")).not.toBeNull();
  } finally {
    exec.mockRestore();
    peer.close();
  }
});

it("rechecks the schema after a competing connection finishes the migration", () => {
  storage.connection.exec("DROP INDEX idx_codex_workers_status");
  storage.close();
  const peer = new McpStorage(storage.path);
  const statements: string[] = [];
  const exec = DatabaseSync.prototype.exec;
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    // The first handle is the opener. Accessing peer.connection here would
    // recursively open another handle before the first one is ready.
    if (this === spy.mock.contexts[0]) {
      if (sql.startsWith("BEGIN")) storage.connect();
      statements.push(sql);
    }
    exec.call(this, sql);
  });
  try {
    peer.connect();
    expect(statements.filter(sql => !sql.startsWith("PRAGMA"))).toEqual(["BEGIN EXCLUSIVE", "COMMIT"]);
    expect(peer.get("SELECT 1 FROM sqlite_schema WHERE name='idx_codex_workers_status'")).not.toBeNull();
  } finally {
    spy.mockRestore();
    peer.close();
  }
});

it.each(["wall clock", "short reads"])("budgets the first read behind a rollback-journal writer (%s)", timing => {
  storage.connection.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  const peer = new McpStorage(storage.path);
  // The native call can use up the remaining time on its own. Verify the
  // retry cap separately while keeping the same real SQLite lock.
  const clock = timing === "short reads" ? vi.spyOn(performance, "now").mockReturnValue(0) : undefined;
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    let error;
    try { peer.connect(); } catch (cause) { error = cause; }
    expect(error).toMatchObject({ errcode: 5 });
    const details = sqlite_busy_details(error);
    const reads = prepare.mock.calls.filter(([sql]) => sql === "PRAGMA journal_mode");
    expect(reads.length).toBeGreaterThan(0);
    expect(details.retryCount).toBe(reads.length - 1);
    expect(details.retryCount).toBeLessThanOrEqual(3);
    if (clock) expect(details.retryCount).toBe(3);
    else {
      expect(details.lockWaitMs).toBeGreaterThanOrEqual(LOCK_BUDGET_MS - 100);
      expect(details.lockWaitMs).toBeLessThan(1000);
    }
    storage.connection.exec("ROLLBACK");
    expect(peer.get("PRAGMA journal_mode")).toEqual({ journal_mode: "wal" });
  } finally {
    prepare.mockRestore();
    clock?.mockRestore();
    peer.close();
  }
});

it("opens for reading behind a DELETE reader, but secures a migration before doing any DDL", () => {
  storage.connection.exec("PRAGMA journal_mode=DELETE; BEGIN; SELECT * FROM sqlite_schema");
  const peer = new McpStorage(storage.path);
  try {
    expect(peer.get("PRAGMA journal_mode")).toEqual({ journal_mode: "delete" });
    peer.close();
    storage.connection.exec("ROLLBACK; DROP INDEX idx_codex_workers_status; BEGIN; SELECT * FROM sqlite_schema");
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      expect(() => peer.connect()).toThrow(/database is locked/);
      expect(exec.mock.calls.some(([sql]) => sql.includes("CREATE TABLE"))).toBe(false);
    } finally {
      exec.mockRestore();
    }
    storage.connection.exec("ROLLBACK");
    expect(peer.get("SELECT 1 FROM sqlite_schema WHERE name='idx_codex_workers_status'")).not.toBeNull();
  } finally {
    peer.close();
  }
});

it("does not give a migration a fresh wait after a slow WAL promotion", () => {
  storage.connection.exec("PRAGMA journal_mode=DELETE; DROP INDEX idx_codex_workers_status; BEGIN; SELECT * FROM sqlite_schema");
  const peer = new McpStorage(storage.path);
  // Keep the reader real, but make the amount of budget left deterministic.
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const exec = DatabaseSync.prototype.exec;
  let remaining;
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    if (sql === "BEGIN EXCLUSIVE") remaining = this.prepare("PRAGMA busy_timeout").get()?.timeout;
    try { exec.call(this, sql); }
    finally { if (sql === "PRAGMA journal_mode=WAL") now.mockReturnValue(LOCK_BUDGET_MS - 15); }
  });
  try {
    expect(() => peer.connect()).toThrow(/database is locked/);
    expect(remaining).toBeLessThanOrEqual(15);
    storage.connection.exec("ROLLBACK");
    now.mockReturnValue(0);
    peer.connect();
    expect(peer.get("PRAGMA busy_timeout")).toEqual({ timeout: 100 });
  } finally {
    spy.mockRestore();
    now.mockRestore();
    peer.close();
  }
});

it("keeps idle cleanup and repeated status reads off the WAL writer lock", () => {
  const lock = { thread_id: "th", project_id: "p", worker_id: "w", created_at: "a", expires_at: "z" };
  storage.ensure_thread_active_lock_for_operation("op", lock);
  const peer = new McpStorage(storage.path);
  try {
    storage.transaction(() => {
      const write = vi.spyOn(peer, "execute_write_with_retry");
      expect(peer.cleanup_resource_locks({ now: "b" })).toBe(0);
      peer.backfill_resource_lock_thread("op", lock);
      peer.ensure_thread_active_lock_for_operation("op", lock);
      expect(write).not.toHaveBeenCalled();
    });
    expect(peer.list_resource_locks()).toMatchObject([{ ...lock, operation_id: "op" }]);
    expect(peer.cleanup_resource_locks({ now: "z" })).toBe(1);
  } finally {
    peer.close();
  }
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
    ALTER TABLE codex_worker_commands DROP COLUMN delivery_json;
    INSERT INTO codex_worker_commands(command_id, command_type, status, request_json, created_at, updated_at)
      VALUES ('pending', 'codex_interrupt_turn', 'running', '{}', 'then', 'then');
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
  expect(storage.get_worker_command("pending")).toMatchObject({ status: "running", delivery_json: null });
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

it("rolls back failures and distinguishes lock contention from permanent errors", async () => {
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
    await new Promise(resolve => setImmediate(resolve));
    expect(other.get("PRAGMA busy_timeout")).toEqual({ timeout: 0 });
  } finally {
    other.close();
  }
});

it("gives same-tick writes independent bounded lock waits and never replays the transaction body", () => {
  storage.run("CREATE TABLE scratch(name TEXT PRIMARY KEY)");
  const peer = new McpStorage(storage.path);
  const insert = "INSERT INTO scratch VALUES ('once')";
  const body = vi.fn(() => peer.execute_write_with_retry(insert));
  try {
    peer.connect();
    storage.transaction(() => {
      const start = performance.now();
      for (const write of [() => peer.transaction(body), () => peer.execute_write_with_retry(insert)]) {
        const attempt = performance.now();
        let error;
        try { write(); } catch (cause) { error = cause; }
        const elapsed = performance.now() - attempt;
        expect(error).toMatchObject({ errcode: 5 });
        const details = sqlite_busy_details(error);
        expect(details.category).toBe("sqlite_busy");
        expect(details.retryCount).toBeGreaterThanOrEqual(0);
        expect(details.retryCount).toBeLessThanOrEqual(3);
        expect(details.lockWaitMs).toBeGreaterThanOrEqual(90);
        expect(details.lockWaitMs).toBeLessThanOrEqual(elapsed + 1);
        expect(peer.get("PRAGMA busy_timeout")).toEqual({ timeout: 100 });
        expect(peer.connection.isTransaction).toBe(false);
      }
      expect(performance.now() - start).toBeLessThan(1500);
      expect(body).not.toHaveBeenCalled();
      expect(peer.all("SELECT * FROM scratch")).toEqual([]);
    });
    peer.transaction(body);
    expect(storage.all("SELECT * FROM scratch")).toEqual([{ name: "once" }]);
    expect(peer.get("PRAGMA busy_timeout")).toEqual({ timeout: 100 });
    vi.spyOn(peer, "run").mockImplementationOnce(() => { throw new Error("database is locked"); });
    expect(() => peer.transaction(body)).toThrow("database is locked");
    expect(body).toHaveBeenCalledTimes(2);
    expect(peer.run).toHaveBeenCalledTimes(1);
    expect(peer.connection.isTransaction).toBe(false);
  } finally {
    peer.close();
  }
});

it("persists runtime receipts synchronously when free and in arrival order after a busy writer", async () => {
  storage.run("CREATE TABLE receipts(n INTEGER)");
  const peer = new McpStorage(storage.path);
  const writer = new McpStorage(storage.path);
  const seen: number[] = [];
  const save = (n: number) => {
    const db = n % 2 ? peer : storage;
    return db.persist_receipt(() => {
      expect(db.connection.isTransaction).toBe(true);
      seen.push(n);
      db.run("INSERT INTO receipts VALUES (?)", [n]);
      if (n === 3) throw new Error("database is locked");
    });
  };
  try {
    peer.connect();
    const first = save(0);
    expect(seen).toEqual([0]);
    expect(writer.all("SELECT n FROM receipts")).toEqual([{ n: 0 }]);
    await first;

    writer.connection.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    const writes = Promise.allSettled([1, 2, 3, 4, 5, 6, 7, 8].map(save));
    await sleep(25);
    expect(performance.now() - start).toBeLessThan(750);
    await sleep(500);
    expect(seen).toEqual([0]);
    expect(storage.connection.isTransaction || peer.connection.isTransaction).toBe(false);
    writer.connection.exec("ROLLBACK");
    const results = await writes;
    expect(results.filter(result => result.status === "rejected")).toEqual([
      { status: "rejected", reason: new Error("database is locked") },
    ]);
    // A busy error *inside* save rolls back only that receipt; do not replay
    // a callback or let the rejection strand receipts queued behind it.
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(writer.all("SELECT n FROM receipts ORDER BY rowid").map(row => row.n)).toEqual([0, 1, 2, 4, 5, 6, 7, 8]);
  } finally {
    writer.close();
    peer.close();
  }
});

it.each(["WAL", "DELETE"])("persists a receipt once despite an active %s reader", async mode => {
  storage.run("CREATE TABLE receipts(n INTEGER)");
  expect(storage.get("PRAGMA journal_mode=" + mode)).toEqual({ journal_mode: mode.toLowerCase() });
  const reader = new DatabaseSync(storage.path);
  const save = vi.fn(() => storage.run("INSERT INTO receipts VALUES (1)"));
  try {
    reader.exec("BEGIN; SELECT * FROM receipts");
    const pending = storage.persist_receipt(save);
    const callsWithReader = save.mock.calls.length;
    reader.exec("ROLLBACK");
    await pending;
    // WAL writers need not wait. Rollback-journal writers must acquire
    // the exclusive lock before the non-repeatable callback, not at COMMIT.
    expect(callsWithReader).toBe(mode === "WAL" ? 1 : 0);
    expect(save).toHaveBeenCalledTimes(1);
    expect(storage.all("SELECT * FROM receipts")).toEqual([{ n: 1 }]);
  } finally {
    reader.close();
  }
});

it("includes time behind other receipts in one five-second lock budget", async () => {
  const peer = new McpStorage(storage.path);
  const save = vi.fn();
  storage.connect();
  try {
    peer.connection.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    const results = await Promise.allSettled([storage.persist_receipt(save), storage.persist_receipt(save)]);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThan(4500);
    expect(elapsed).toBeLessThan(7500);
    for (const [i, result] of results.entries()) {
      expect(result.status).toBe("rejected");
      if (result.status !== "rejected") throw new Error("Expected lock contention.");
      expect(is_sqlite_busy(result.reason)).toBe(true);
      const details = sqlite_busy_details(result.reason);
      expect(details.lockWaitMs).toBeGreaterThan(4500);
      expect(details.lockWaitMs).toBeLessThanOrEqual(elapsed + 1);
      expect(details.retryCount).toBeGreaterThanOrEqual(i ? 0 : 1);
    }
    expect(save).not.toHaveBeenCalled();
    peer.connection.exec("ROLLBACK");
    await storage.persist_receipt(save);
    expect(save).toHaveBeenCalledTimes(1);
    expect(storage.connection.isTransaction).toBe(false);
  } finally {
    peer.close();
  }
}, 10_000);

it("retries busy writes without replaying committed data and leaves outer transactions in control", () => {
  const peer = new McpStorage(storage.path);
  try {
    peer.connect();
    storage.run("CREATE TABLE scratch(name TEXT PRIMARY KEY)");
    peer.connection.exec("BEGIN IMMEDIATE");
    const write = storage.run.bind(storage);
    const run = vi.spyOn(storage, "run").mockImplementationOnce((...args) => {
      try { return write(...args); }
      finally { peer.connection.exec("ROLLBACK"); }
    });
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
