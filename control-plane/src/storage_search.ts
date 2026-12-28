import type { Payload } from "./common.js";
import type { StorageConstructor } from "./storage_database.js";

export function withSearch<T extends StorageConstructor>(Base: T) {
  return class extends Base {
    get_summary_cache(cache_key: string, used_at: string): Payload | null {
      const row = this.get(`UPDATE summary_cache SET last_used_at = ? WHERE cache_key = ?
        RETURNING summary_json, created_at`, [used_at, cache_key]);
      if (!row) return null;
      const payload: Payload = JSON.parse(row.summary_json);
      payload.created_at ||= row.created_at;
      return payload;
    }

    upsert_summary_cache(row: Payload): void {
      this.run(`
        INSERT INTO summary_cache(
          cache_key, thread_id, transcript_path, transcript_size, transcript_mtime_ns,
          boundary_line, model, filter_version, summary_json, created_at, last_used_at
        )
        VALUES(
          :cache_key, :thread_id, :transcript_path, :transcript_size, :transcript_mtime_ns,
          :boundary_line, :model, :filter_version, :summary_json, :created_at, :last_used_at
        )
        ON CONFLICT(cache_key) DO UPDATE SET
          summary_json=excluded.summary_json,
          last_used_at=excluded.last_used_at`, row);
    }

    has_summary_cache_for_thread(thread_id: string): boolean {
      return this.get("SELECT 1 FROM summary_cache WHERE thread_id = ? LIMIT 1", [thread_id]) !== null;
    }

    get_rolling_summary(thread_id: string, transcript_path: string, before_line: number | null): Payload | null {
      if (before_line == null) return null;
      return this.get(`
        SELECT thread_id, transcript_path, source_line_end, summary_text, model, updated_at
        FROM rolling_summaries
        WHERE thread_id = ? AND transcript_path = ? AND source_line_end < ?
        ORDER BY source_line_end DESC
        LIMIT 1`, [thread_id, transcript_path, before_line]);
    }

    upsert_rolling_summary(row: Payload): void {
      this.run(`
        INSERT INTO rolling_summaries(thread_id, transcript_path, source_line_end, summary_text, model, updated_at)
        VALUES(:thread_id, :transcript_path, :source_line_end, :summary_text, :model, :updated_at)
        ON CONFLICT(thread_id) DO UPDATE SET
          transcript_path=excluded.transcript_path,
          source_line_end=excluded.source_line_end,
          summary_text=excluded.summary_text,
          model=excluded.model,
          updated_at=excluded.updated_at`, row);
    }

    record_budget_audit(tool_name: string, thread_id: string | null, budget: Payload, created_at: string): void {
      this.run(`INSERT INTO budget_audit(tool_name, thread_id, budget_json, created_at) VALUES(?, ?, ?, ?)`,
        [tool_name, thread_id, JSON.stringify(budget), created_at]);
    }
  };
}
