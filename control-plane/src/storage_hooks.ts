import type { Payload } from "./common.js";
import { normcase } from "./config.js";
import type { Limit, StorageConstructor, TurnFilter } from "./storage_database.js";

function messageFilter({ thread_id, turn_id }: TurnFilter) {
  const clauses: string[] = [];
  const params: string[] = [];
  if (thread_id) { clauses.push("thread_id = ?"); params.push(thread_id); }
  if (turn_id) { clauses.push("turn_id = ?"); params.push(turn_id); }
  return { where: clauses.length ? "WHERE " + clauses.join(" AND ") : "", params };
}

export function withHooks<T extends StorageConstructor>(Base: T) {
  return class extends Base {
    upsert_hook_thread(row: Payload): void {
      this.run(`
        INSERT INTO codex_hook_threads(
          thread_id, session_id, project_path, project_path_key, title,
          created_at, updated_at, transcript_path, source
        )
        VALUES(
          :thread_id, :session_id, :project_path, :project_path_key, :title,
          :created_at, :updated_at, :transcript_path, :source
        )
        ON CONFLICT(thread_id) DO UPDATE SET
          session_id=COALESCE(excluded.session_id, codex_hook_threads.session_id),
          project_path=COALESCE(excluded.project_path, codex_hook_threads.project_path),
          project_path_key=COALESCE(excluded.project_path_key, codex_hook_threads.project_path_key),
          title=COALESCE(excluded.title, codex_hook_threads.title),
          created_at=COALESCE(codex_hook_threads.created_at, excluded.created_at),
          updated_at=MAX(COALESCE(codex_hook_threads.updated_at, ''), COALESCE(excluded.updated_at, '')),
          transcript_path=COALESCE(excluded.transcript_path, codex_hook_threads.transcript_path),
          source=excluded.source`, { source: "hook_history", ...row });
    }

    upsert_hook_turn(row: Payload): boolean {
      // A correction may replace text, never the turn's original binding.
      // Old rows with unknown roots stay available to unbound readers only.
      const { changes } = this.run(`
        INSERT INTO codex_hook_turns(
          turn_id, thread_id, project_path, status, started_at, updated_at, completed_at,
          model, permission_mode, last_assistant_message, last_error
        )
        VALUES(
          :turn_id, :thread_id, :project_path, :status, :started_at, :updated_at, :completed_at,
          :model, :permission_mode, :last_assistant_message, :last_error
        )
        ON CONFLICT(turn_id) DO UPDATE SET
          status=excluded.status,
          started_at=COALESCE(codex_hook_turns.started_at, excluded.started_at),
          updated_at=MAX(COALESCE(codex_hook_turns.updated_at, ''), COALESCE(excluded.updated_at, '')),
          completed_at=COALESCE(excluded.completed_at, codex_hook_turns.completed_at),
          model=COALESCE(excluded.model, codex_hook_turns.model),
          permission_mode=COALESCE(excluded.permission_mode, codex_hook_turns.permission_mode),
          last_assistant_message=COALESCE(excluded.last_assistant_message, codex_hook_turns.last_assistant_message),
          last_error=CASE
            WHEN :clear_last_error THEN NULL
            ELSE COALESCE(excluded.last_error, codex_hook_turns.last_error)
          END
        WHERE codex_hook_turns.thread_id = excluded.thread_id
          AND (codex_hook_turns.project_path IS NULL OR codex_hook_turns.project_path = excluded.project_path)`,
        { clear_last_error: false, ...row, project_path: row.project_path ? normcase(row.project_path) : null });
      return !!changes;
    }

    record_hook_message(row: Payload): boolean {
      // Deduplication, transcript correction and the FTS update are one write.
      return this.transaction(() => {
        const turn = row.turn_id && this.get_hook_turn(row.turn_id);
        if (turn && (turn.thread_id !== row.thread_id
          || (turn.project_path && turn.project_path !== normcase(row.project_path || "")))) return false;
        const existing = this.get(`SELECT id, message_id FROM codex_hook_messages
          WHERE message_id = ? OR event_hash = ? LIMIT 1`, [row.message_id, row.event_hash]);
        if (existing && existing.message_id !== row.message_id) return false;
        const params = { sequence: 0, ...row };
        let row_id: number | bigint;
        if (existing) {
          row_id = existing.id;
          this.run(`
            UPDATE codex_hook_messages SET
              event_hash=:event_hash,
              thread_id=:thread_id,
              turn_id=:turn_id,
              role=:role,
              text=:text,
              created_at=:created_at,
              sequence=:sequence,
              hook_event_name=:hook_event_name,
              text_kind=:text_kind
            WHERE id=:row_id`, { ...params, row_id });
          this.run("DELETE FROM codex_hook_messages_fts WHERE rowid = ?", [row_id]);
        } else {
          row_id = this.run(`
            INSERT INTO codex_hook_messages(
              message_id, event_hash, thread_id, turn_id, role, text, created_at,
              sequence, hook_event_name, text_kind
            )
            VALUES(
              :message_id, :event_hash, :thread_id, :turn_id, :role, :text,
              :created_at, :sequence, :hook_event_name, :text_kind
            )`, params).lastInsertRowid;
        }
        this.run(`INSERT INTO codex_hook_messages_fts(rowid, message_id, thread_id, turn_id, role, text)
          VALUES(:row_id, :message_id, :thread_id, :turn_id, :role, :text)`, { ...params, row_id });
        return !existing;
      });
    }

    get_hook_thread(thread_id: string): Payload | null {
      return this.get("SELECT * FROM codex_hook_threads WHERE thread_id = ?", [thread_id]);
    }

    list_hook_threads({ limit = 10_000 }: Limit = {}): Payload[] {
      return this.all("SELECT * FROM codex_hook_threads ORDER BY updated_at DESC LIMIT ?", [limit]);
    }

    find_hook_thread_by_turn(turn_id: string): Payload | null {
      return this.get(`
        SELECT threads.*
        FROM codex_hook_turns turns
        JOIN codex_hook_threads threads ON threads.thread_id = turns.thread_id
        WHERE turns.turn_id = ?
        LIMIT 1`, [turn_id]);
    }

    get_hook_turn(turn_id: string): Payload | null {
      return this.get("SELECT * FROM codex_hook_turns WHERE turn_id = ?", [turn_id]);
    }

    list_hook_turns(thread_id: string): Payload[] {
      return this.all(`
        SELECT *
        FROM codex_hook_turns
        WHERE thread_id = ?
        ORDER BY COALESCE(started_at, updated_at, completed_at), turn_id`, [thread_id]);
    }

    list_hook_messages({ limit = 10_000, ...filter }: TurnFilter & Limit = {}): Payload[] {
      const { where, params } = messageFilter(filter);
      return this.all(`SELECT * FROM codex_hook_messages ${where} ORDER BY id ASC LIMIT ?`, [...params, limit]);
    }

    count_hook_messages(filter: TurnFilter = {}): number {
      const { where, params } = messageFilter(filter);
      return this.get(`SELECT COUNT(*) AS count FROM codex_hook_messages ${where}`, params)!.count;
    }

    hook_history_status(): Payload {
      return this.get(`
        SELECT
          (SELECT COUNT(*) FROM codex_hook_threads) AS threadCount,
          (SELECT COUNT(*) FROM codex_hook_turns) AS turnCount,
          (SELECT COUNT(*) FROM codex_hook_messages) AS messageCount,
          MAX(updated_at) AS lastHookEventAt
        FROM (
          SELECT MAX(updated_at) AS updated_at FROM codex_hook_threads
          UNION ALL SELECT MAX(updated_at) FROM codex_hook_turns
          UNION ALL SELECT MAX(created_at) FROM codex_hook_messages
        )`)!;
    }
  };
}
