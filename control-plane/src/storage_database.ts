import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementResultingChanges, type StatementSync } from "node:sqlite";
import { type Payload, isObject } from "./common.js";
import { initialize_schema } from "./storage_schema.js";

type Parameters = Payload | SQLInputValue[];
export interface Limit { limit?: number }
export interface TurnFilter { thread_id?: string | null; turn_id?: string | null }

export function is_sqlite_busy(error: unknown): boolean {
  if (!isObject(error)) return false;
  // Extended result codes have the primary SQLITE_BUSY/LOCKED code in the low byte.
  const code = Number(error.errcode) & 0xff;
  return code === 5 || code === 6 || /database (?:table )?is (?:busy|locked)/i.test(error.message);
}

export function retry<T>(operation: () => T, attempts = 6, initial = 25, max = 500): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      if (!is_sqlite_busy(error) || attempt >= attempts) throw error;
      const delay = Math.min(max, initial * 2 ** (attempt - 1));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay * (1 + Math.random() / 3));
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
  private pendingBatch = false;

  constructor(readonly path: string) {}

  connect(): void {
    if (this.db) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const db = new DatabaseSync(this.path);
    this.db = db;
    try {
      db.exec("PRAGMA busy_timeout=30000");
      for (const pragma of ["journal_mode=WAL", "synchronous=NORMAL", "foreign_keys=ON"]) {
        try {
          db.exec("PRAGMA " + pragma);
        } catch {
          // Best effort on filesystems that do not support WAL.
        }
      }
      retry(() => this.transaction(() => initialize_schema(db)), 10, 50, 1000);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
    this.pendingBatch = false;
  }

  get connection(): DatabaseSync {
    if (!this.db) this.connect();
    return this.db!;
  }

  // Synchronous transactions only: never retain a write lock across an await.
  // Acquire it before reading, including when migrating a shared legacy DB.
  transaction<T>(operation: () => T): T {
    const db = this.connection;
    if (db.isTransaction) return operation();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }

  commit(): void {
    // Journal flushes may run inside transaction(). Only the outer owner
    // can commit that unit of work; this method ends explicit batches only.
    if (this.pendingBatch && this.connection.isTransaction) this.connection.exec("COMMIT");
    this.pendingBatch = false;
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

  execute_write_with_retry(
    sql: string, params: Parameters = [], { commit = true, attempts = 6 } = {},
  ): StatementResultingChanges {
    if (!commit && !this.connection.isTransaction) {
      retry(() => this.connection.exec("BEGIN IMMEDIATE"), attempts);
      this.pendingBatch = true;
    }
    try {
      const result = retry(() => this.run(sql, params), attempts);
      // Never commit a caller-owned transaction. Retry the commit separately
      // so a busy commit cannot replay the write.
      if (commit && this.pendingBatch) retry(() => this.commit(), attempts);
      return result;
    } catch (error) {
      if (this.pendingBatch) {
        if (this.connection.isTransaction) this.connection.exec("ROLLBACK");
        this.pendingBatch = false;
      }
      throw error;
    }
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
