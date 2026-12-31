import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementResultingChanges, type StatementSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { type Payload, isObject } from "./common.js";
import { get_logger } from "./logging_utils.js";
import { initialize_schema, schema_is_current } from "./storage_schema.js";

type Parameters = Payload | SQLInputValue[];
export interface Limit { limit?: number }
export interface TurnFilter { thread_id?: string | null; turn_id?: string | null }

export function is_sqlite_busy(error: unknown): boolean {
  if (!isObject(error)) return false;
  // Extended result codes have the primary SQLITE_BUSY/LOCKED code in the low byte.
  const code = Number(error.errcode) & 0xff;
  return code === 5 || code === 6 || /database (?:table )?is (?:busy|locked)/i.test(error.message);
}

// DatabaseSync blocks the entire worker (including heartbeat timers). SQLite
// does the sleeping; never add another synchronous backoff between attempts.
const BUSY_SLICE_MS = 100;
export const LOCK_BUDGET_MS = 450;
const RECEIPT_BUDGET_MS = 5000;
const receiptTails = new Map<string, Promise<void>>();
const log = get_logger("storage");
const lastLog = { busy: -Infinity, recovered: -Infinity };
const waits = new WeakMap<object, { lockWaitMs: number; retryCount: number }>();

export function sqlite_busy_details(error: unknown) {
  return { category: "sqlite_busy" as const, ...(isObject(error) && waits.get(error)) };
}

function record_wait(kind: string, start: number, retryCount: number, error?: unknown): void {
  const now = performance.now(), lockWaitMs = Math.round(now - start);
  if (isObject(error)) waits.set(error, { lockWaitMs, retryCount });
  const outcome = error ? "busy" : "recovered";
  if (now - lastLog[outcome] < 10_000) return;
  lastLog[outcome] = now;
  log.warning("sqlite_lock kind=%s outcome=%s lock_wait_ms=%d retry_count=%d", kind, outcome, lockWaitMs, retryCount);
}

function with_busy_retry<T>(kind: string, operation: () => T): T {
  const start = performance.now();
  for (let retries = 0; ; retries++) {
    try {
      const result = operation();
      if (retries) record_wait(kind, start, retries);
      return result;
    } catch (error) {
      if (!is_sqlite_busy(error)) throw error;
      // SQLITE_LOCKED can also return immediately without a native wait.
      if (retries < 3 && performance.now() + BUSY_SLICE_MS <= start + LOCK_BUDGET_MS) continue;
      record_wait(kind, start, retries, error);
      throw error;
    }
  }
}

// Read full precision for nanosecond filesystem timestamps. Other SQLite
// integers (counts, row IDs, flags) must remain regular JSON-compatible numbers.
function decode(row: Payload): Payload {
  const result = { ...row };
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === "bigint" && Number.isSafeInteger(Number(value))) result[key] = Number(value);
  }
  return result;
}

function named(params: Payload): Record<string, SQLInputValue> {
  return Object.fromEntries(Object.entries(params).map(([key, value]) =>
    [key, typeof value === "boolean" ? Number(value) : value ?? null]));
}

// TS mixin constructors require a variadic signature. The composed concrete
// class still uses StorageDatabase's (path: string) constructor.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type StorageConstructor = new (...args: any[]) => StorageDatabase;

export class StorageDatabase {
  private db?: DatabaseSync;

  constructor(readonly path: string) {}

  connect(): void {
    if (this.db) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path);
    const start = performance.now();
    // A single open attempt can wait at more than one SQLite statement.
    // Only this private handle may use a shorter final slice. Publish it
    // with the normal timeout, never changing an in-use connection.
    let slice = BUSY_SLICE_MS;
    const cap_wait = () => {
      const left = Math.max(0, Math.floor(start + LOCK_BUDGET_MS - performance.now()));
      if (left < slice) {
        slice = left;
        db.exec("PRAGMA busy_timeout=" + slice);
      }
    };
    try {
      db.exec("PRAGMA busy_timeout=" + BUSY_SLICE_MS);
      // Two first openers can contend even on the initial read. Share one
      // budget through lock acquisition, without replaying migration writes.
      let configured = false;
      const migrate = with_busy_retry("open", () => {
        if (!configured) {
          if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
            cap_wait();
            try { db.exec("PRAGMA journal_mode=WAL"); }
            catch { /* An existing rollback journal is also usable. */ }
          }
          cap_wait();
          db.exec("PRAGMA synchronous=NORMAL");
          configured = true;
        }
        cap_wait();
        if (schema_is_current(db)) return false;
        // In rollback mode a reader can block COMMIT after BEGIN IMMEDIATE.
        cap_wait();
        db.exec("BEGIN EXCLUSIVE");
        return true;
      });
      if (migrate) this.commit(db, () => {
        // Another process may have migrated while we waited for the lock.
        if (!schema_is_current(db)) initialize_schema(db);
      });
      if (slice !== BUSY_SLICE_MS) db.exec("PRAGMA busy_timeout=" + BUSY_SLICE_MS);
      this.db = db;
    } catch (error) {
      if (isObject(error) && is_sqlite_busy(error) && !waits.has(error)) record_wait("open", start, 0, error);
      db.close();
      throw error;
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  get connection(): DatabaseSync {
    if (!this.db) this.connect();
    return this.db!;
  }

  // Synchronous transactions only: never retain a write lock across an await.
  // Acquire it before reading, including when migrating a shared legacy DB.
  transaction<T>(operation: () => T, mode: "IMMEDIATE" | "EXCLUSIVE" = "IMMEDIATE"): T {
    const db = this.connection;
    if (db.isTransaction) return operation();
    // Never replay the callback: it can have non-SQL side effects.
    with_busy_retry("begin", () => db.exec(mode === "EXCLUSIVE" ? "BEGIN EXCLUSIVE" : "BEGIN IMMEDIATE"));
    return this.commit(db, operation);
  }

  // A caller may handle a local failure only after its writes have been
  // rolled back. Loss of the outer transaction must still abort its owner.
  isolated_transaction<T>(operation: () => T): { ok: true; value: T; committed: boolean } | { ok: false; error: unknown } {
    const db = this.connection;
    const nested = db.isTransaction;
    if (nested) db.exec("SAVEPOINT isolated_write");
    try {
      return { ok: true, value: this.transaction(operation), committed: !nested };
    } catch (error) {
      if (nested && !db.isTransaction) throw error;
      if (nested) db.exec("ROLLBACK TO isolated_write");
      return { ok: false, error };
    } finally {
      if (nested && db.isTransaction) db.exec("RELEASE isolated_write");
    }
  }

  // A runtime receipt can't be requested again. Serialize these writes in
  // arrival order, counting time behind earlier receipts toward the deadline.
  // The uncontended path commits synchronously; only a failed BEGIN can retry.
  async persist_receipt<T>(save: () => T): Promise<T> {
    const start = performance.now();
    const deadline = start + RECEIPT_BUDGET_MS;
    const db = this.connection;
    const previous = receiptTails.get(this.path);
    const done = Promise.withResolvers<void>();
    receiptTails.set(this.path, done.promise);
    try {
      if (previous) await previous;
      let busy: unknown;
      let attempts = 0;
      while (performance.now() + BUSY_SLICE_MS <= deadline) {
        attempts++;
        // Same as IMMEDIATE in WAL. With a rollback journal, wait for
        // readers here rather than risking COMMIT busy after save ran.
        try { db.exec("BEGIN EXCLUSIVE"); }
        catch (error) {
          if (!is_sqlite_busy(error)) throw error;
          busy = error;
          const remaining = deadline - performance.now() - BUSY_SLICE_MS;
          if (remaining <= 0) break;
          await sleep(Math.min(50 * attempts, 250, remaining));
          continue;
        }
        if (busy) record_wait("receipt", start, attempts - 1);
        return this.commit(db, save);
      }
      // A queued receipt can exhaust its budget before its first SQLite call.
      const error = busy ?? new Error("Database is busy writing earlier receipts.");
      record_wait("receipt", start, Math.max(0, attempts - 1), error);
      throw error;
    } finally {
      if (receiptTails.get(this.path) === done.promise) receiptTails.delete(this.path);
      done.resolve();
    }
  }

  private commit<T>(db: DatabaseSync, operation: () => T): T {
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  private statement(sql: string): StatementSync {
    const statement = this.connection.prepare(sql);
    statement.setAllowUnknownNamedParameters(true);
    return statement;
  }

  get(sql: string, params: Parameters = []): Payload | null {
    const statement = this.statement(sql);
    statement.setReadBigInts(true);
    const row = Array.isArray(params) ? statement.get(...params) : statement.get(named(params));
    return row ? decode(row) : null;
  }

  all(sql: string, params: Parameters = []): Payload[] {
    const statement = this.statement(sql);
    statement.setReadBigInts(true);
    return (Array.isArray(params) ? statement.all(...params) : statement.all(named(params))).map(decode);
  }

  run(sql: string, params: Parameters = []): StatementResultingChanges {
    const statement = this.statement(sql);
    return Array.isArray(params) ? statement.run(...params) : statement.run(named(params));
  }

  execute_write_with_retry(sql: string, params: Parameters = []): StatementResultingChanges {
    if (this.connection.isTransaction) return this.run(sql, params);
    return with_busy_retry("write", () => this.run(sql, params));
  }

  // Table, key and allowed columns are constants from the storage methods.
  protected update(table: string, key: string, id: string, fields: Payload, allowed: string[]): void {
    const keys = allowed.filter(column => Object.hasOwn(fields, column) && fields[column] !== undefined);
    if (keys.length === 0) return;
    this.run(`UPDATE ${table} SET ${keys.map(column => column + " = ?").join(", ")} WHERE ${key} = ?`,
      [...keys.map(column => fields[column]), id]);
  }

  upsert_project(row: Payload): void {
    // An imported project may have an alternate ID for an existing path.
    // Keep the original ID to retain links from chats, operations and workflows.
    this.run(`
      INSERT INTO projects(project_id, name, path, normalized_path_key, created_at, last_activity_at, source, updated_at)
      VALUES(:project_id, :name, :path, :normalized_path_key, :created_at, :last_activity_at, :source, :updated_at)
      ON CONFLICT DO UPDATE SET
        name=excluded.name,
        path=excluded.path,
        normalized_path_key=excluded.normalized_path_key,
        created_at=COALESCE(projects.created_at, excluded.created_at),
        last_activity_at=excluded.last_activity_at,
        source=excluded.source,
        updated_at=excluded.updated_at
    `, row);
  }

  upsert_chat(row: Payload): void {
    this.run(`
      INSERT INTO chats(chat_id, thread_id, project_id, project_path, title, transcript_path, created_at, updated_at,
        archived, last_message_preview, status, status_confidence, source, updated_at_local)
      VALUES(:chat_id, :thread_id, :project_id, :project_path, :title, :transcript_path, :created_at, :updated_at,
        :archived, :last_message_preview, :status, :status_confidence, :source, :updated_at_local)
      ON CONFLICT(chat_id) DO UPDATE SET
        thread_id=excluded.thread_id,
        project_id=excluded.project_id,
        project_path=excluded.project_path,
        title=excluded.title,
        transcript_path=excluded.transcript_path,
        created_at=COALESCE(chats.created_at, excluded.created_at),
        updated_at=excluded.updated_at,
        archived=excluded.archived,
        last_message_preview=excluded.last_message_preview,
        status=excluded.status,
        status_confidence=excluded.status_confidence,
        source=excluded.source,
        updated_at_local=excluded.updated_at_local
    `, row);
  }
}
