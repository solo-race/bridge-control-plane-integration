import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { now_iso, type Payload } from "./common.js";
import { clean_windows_path } from "./config.js";
import { CodexMcpError } from "./errors.js";

export interface CodexThreadRow {
  thread_id: string;
  rollout_path: string;
  cwd: string;
  title: string;
  preview: string;
  created_at: string | null;
  updated_at: string | null;
  archived: boolean;
  source: string | null;
  thread_source: string | null;
  model: string | null;
  reasoning_effort: string | null;
  sandbox_policy: Payload | null;
  approval_mode: string | null;
}

function ms_to_iso(value: unknown): string | null {
  const ms = Number(value);
  return ms > 0 && Number.isFinite(new Date(ms).getTime()) ? now_iso(ms).replace(".000000+", "+") : null;
}

function thread_row(row: Payload): CodexThreadRow {
  let sandbox_policy = null;
  if (typeof row.sandbox_policy === "string" && row.sandbox_policy.trim()) {
    try { sandbox_policy = JSON.parse(row.sandbox_policy); }
    catch { sandbox_policy = { raw: row.sandbox_policy }; }
  }
  return {
    thread_id: String(row.id), rollout_path: clean_windows_path(row.rollout_path),
    cwd: clean_windows_path(row.cwd), title: String(row.title || ""), preview: String(row.preview || ""),
    created_at: ms_to_iso(row.created_at_ms), updated_at: ms_to_iso(row.updated_at_ms), archived: !!row.archived,
    source: row.source, thread_source: row.thread_source, model: row.model, reasoning_effort: row.reasoning_effort,
    sandbox_policy, approval_mode: row.approval_mode,
  };
}

// Codex owns this database. Do not use the MCP storage connection (which
// migrates its own tables and switches to WAL) to inspect it.
export class CodexStateReader {
  constructor(readonly state_db_path: string) {}

  list_threads(): CodexThreadRow[] {
    if (!existsSync(this.state_db_path)) return [];
    let connection: DatabaseSync | undefined;
    let rows: Payload[];
    try {
      connection = new DatabaseSync(this.state_db_path, { readOnly: true, timeout: 5000 });
      connection.exec("PRAGMA query_only=ON");
      rows = connection.prepare(`
        SELECT id, rollout_path, cwd, title, preview, created_at_ms, updated_at_ms,
               archived, source, thread_source, model, reasoning_effort, sandbox_policy, approval_mode
        FROM threads ORDER BY updated_at_ms DESC
      `).all();
    } catch (error) {
      throw new CodexMcpError("CODEX_INTERNAL_STATE_READ_ERROR",
        "Failed to read Codex state database: " + (error instanceof Error ? error.message : error),
        { path: this.state_db_path }, true);
    } finally {
      connection?.close();
    }
    return rows.map(thread_row);
  }
}
