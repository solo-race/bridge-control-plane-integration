import type { Payload } from "./common.js";
import type { Project } from "./models.js";
import type { Limit, StorageConstructor, TurnFilter } from "./storage_database.js";
import { TURN_ACTIVE_STATUSES } from "./statuses.js";

const running = ["starting", ...TURN_ACTIVE_STATUSES];
const runningWhere = `status IN (${running.map(() => "?").join(",")})
  AND (? IS NULL OR process_generation = ?)`;
const projectWhere = `AND t.project_id = ? AND t.project_path = ?${process.platform === "win32" ? " COLLATE NOCASE" : ""}`;
// Standalone history can have plan items without a tracked receipt. Once a
// receipt exists, a plan from another thread must never become its latest plan.
const turnPlans = `FROM tracked_plan_items p LEFT JOIN tracked_turns t ON t.turn_id = p.turn_id
  WHERE p.turn_id = ? AND (t.turn_id IS NULL OR p.thread_id = t.thread_id)`;

interface TurnStatus {
  status: string;
  updated_at: string;
  execution_json?: string;
  completed_at?: string | null;
  final_message?: string | null;
  last_assistant_message?: string | null;
  result_source?: string | null;
  last_error?: string | null;
  clear_last_error?: boolean;
}

interface ProgressFilter extends TurnFilter, Limit {
  categories?: readonly string[] | null;
  since?: string | null;
}

function journalWhere({ thread_id, turn_id, categories, since }: ProgressFilter) {
  const clauses: string[] = [];
  const params: string[] = [];
  if (thread_id != null) { clauses.push("thread_id = ?"); params.push(thread_id); }
  if (turn_id != null) { clauses.push("turn_id = ?"); params.push(turn_id); }
  if (categories?.length) {
    clauses.push("category IN (" + categories.map(() => "?").join(",") + ")");
    params.push(...categories);
  }
  if (since) { clauses.push("created_at >= ?"); params.push(since); }
  return { where: clauses.length ? "WHERE " + clauses.join(" AND ") : "", params };
}

export function withTurns<T extends StorageConstructor>(Base: T) {
  return class extends Base {
    upsert_tracked_turn(row: Payload): void {
      this.run(`
        INSERT INTO tracked_turns(
          turn_id, thread_id, chat_id, project_id, project_path, status,
          started_at, updated_at, completed_at, first_message_at,
          final_message, last_assistant_message, result_source, last_error, accepted_at, request_id,
          process_generation, last_event_seq, source, execution_json
        )
        VALUES(
          :turn_id, :thread_id, :chat_id, :project_id, :project_path, :status,
          :started_at, :updated_at, :completed_at, :first_message_at,
          :final_message, :last_assistant_message, :result_source, :last_error, :accepted_at, :request_id,
          :process_generation, :last_event_seq, :source, :execution_json
        )
        ON CONFLICT(turn_id) DO UPDATE SET
          thread_id=excluded.thread_id,
          chat_id=COALESCE(excluded.chat_id, tracked_turns.chat_id),
          project_id=COALESCE(excluded.project_id, tracked_turns.project_id),
          project_path=COALESCE(excluded.project_path, tracked_turns.project_path),
          status=excluded.status,
          started_at=COALESCE(tracked_turns.started_at, excluded.started_at),
          updated_at=excluded.updated_at,
          completed_at=COALESCE(excluded.completed_at, tracked_turns.completed_at),
          first_message_at=COALESCE(tracked_turns.first_message_at, excluded.first_message_at),
          final_message=COALESCE(excluded.final_message, tracked_turns.final_message),
          last_assistant_message=COALESCE(excluded.last_assistant_message, tracked_turns.last_assistant_message),
          result_source=COALESCE(excluded.result_source, tracked_turns.result_source),
          accepted_at=COALESCE(tracked_turns.accepted_at, excluded.accepted_at),
          request_id=COALESCE(excluded.request_id, tracked_turns.request_id),
          process_generation=COALESCE(excluded.process_generation, tracked_turns.process_generation),
          execution_json=COALESCE(excluded.execution_json, tracked_turns.execution_json),
          last_event_seq=MAX(tracked_turns.last_event_seq, excluded.last_event_seq),
          last_error=CASE
            WHEN :clear_last_error THEN NULL
            ELSE COALESCE(excluded.last_error, tracked_turns.last_error)
          END,
          source=excluded.source`, {
        accepted_at: row.started_at, last_event_seq: 0, clear_last_error: false, source: "app_server", ...row,
      });
    }

    update_tracked_turn_status(turn_id: string, fields: TurnStatus): void {
      this.run(`
        UPDATE tracked_turns SET status = :status, updated_at = :updated_at,
          execution_json = COALESCE(:execution_json, execution_json),
          completed_at = COALESCE(:completed_at, completed_at),
          final_message = COALESCE(:final_message, final_message),
          last_assistant_message = COALESCE(:last_assistant_message, last_assistant_message),
          result_source = COALESCE(:result_source, result_source),
          last_error = CASE WHEN :clear_last_error THEN NULL ELSE COALESCE(:last_error, last_error) END
        WHERE turn_id = :turn_id`, { ...fields, turn_id });
    }

    record_tracked_turn_message(row: Payload, { attributed = true } = {}): boolean {
      return this.transaction(() => {
        const { changes, lastInsertRowid } = this.run(`
          INSERT OR IGNORE INTO tracked_turn_messages(
            event_hash, turn_id, thread_id, role, text, created_at, sequence,
            event_type, payload_json
          )
          VALUES(
            :event_hash, :turn_id, :thread_id, :role, :text, :created_at,
            :sequence, :event_type, :payload_json
          )`, { sequence: 0, ...row });
        if (!changes) return false;
        const assistant = attributed && row.role === "assistant" && row.text.trim() ? row.text : null;
        this.run(`
          UPDATE tracked_turns SET
            updated_at = COALESCE(:created_at, updated_at),
            first_message_at = COALESCE(first_message_at, :created_at),
            last_assistant_message = COALESCE(:assistant, last_assistant_message),
            last_event_seq = MAX(last_event_seq, :event_id)
          WHERE turn_id = :turn_id AND thread_id = :thread_id`, { ...row, event_id: lastInsertRowid, assistant });
        return true;
      });
    }

    get_tracked_turn(turn_id: string): Payload | null {
      return this.get("SELECT * FROM tracked_turns WHERE turn_id = ?", [turn_id]);
    }

    get_latest_tracked_turn_for_thread(thread_id: string): Payload | null {
      return this.get(`SELECT * FROM tracked_turns WHERE thread_id = ?
        ORDER BY updated_at DESC, started_at DESC LIMIT 1`, [thread_id]);
    }

    list_tracked_turns_for_thread(thread_id: string, { limit = 1000, project }: Limit & { project?: Project } = {}): Payload[] {
      return this.all(`SELECT * FROM tracked_turns t WHERE thread_id = ? ${project ? projectWhere : ""}
        ORDER BY COALESCE(started_at, updated_at), turn_id LIMIT ?`,
      project ? [thread_id, project.project_id, project.path, limit] : [thread_id, limit]);
    }

    get_running_tracked_turns(generation: number | null = null): Payload[] {
      return this.all(`SELECT * FROM tracked_turns WHERE ${runningWhere} ORDER BY updated_at DESC`,
        [...running, generation, generation]);
    }

    mark_running_turns_unknown(generation: number | null, reason: string, timestamp: string): Payload[] {
      // Match status and ownership at the write, never from a stale read.
      return this.all(`
        UPDATE tracked_turns SET status = 'unknown_after_app_server_exit',
          updated_at = ?, completed_at = ?, last_error = ?
        WHERE ${runningWhere} RETURNING turn_id, thread_id`,
      [timestamp, timestamp, reason, ...running, generation, generation]);
    }

    get_last_tracked_turn_messages(turn_id: string, limit: number, thread_id?: string): Payload[] {
      const { where, params } = journalWhere({ turn_id, thread_id });
      return this.all(`SELECT * FROM tracked_turn_messages ${where} ORDER BY id DESC LIMIT ?`, [...params, limit]).reverse();
    }

    count_tracked_turn_messages(turn_id: string, thread_id?: string): number {
      const { where, params } = journalWhere({ turn_id, thread_id });
      return this.get(`SELECT COUNT(*) AS count FROM tracked_turn_messages ${where}`, params)!.count;
    }

    record_tracked_turn_progress_event(row: Payload): boolean {
      return this.transaction(() => {
        const { changes, lastInsertRowid } = this.run(`
          INSERT OR IGNORE INTO tracked_turn_progress_events(
            event_hash, turn_id, thread_id, event_type, category, severity,
            item_id, sequence, text, metadata_json, created_at, truncated
          )
          VALUES(
            :event_hash, :turn_id, :thread_id, :event_type, :category, :severity,
            :item_id, :sequence, :text, :metadata_json, :created_at, :truncated
          )`, { severity: "info", metadata_json: "{}", truncated: 0, sequence: 0, ...row });
        if (!changes) return false;
        this.run(`
          UPDATE tracked_turns SET
            updated_at = COALESCE(:created_at, updated_at),
            result_source = COALESCE(:result_source, result_source),
            last_event_seq = MAX(last_event_seq, :event_id)
          WHERE turn_id = :turn_id AND thread_id = :thread_id`, { ...row, event_id: lastInsertRowid });
        return true;
      });
    }

    list_tracked_turn_progress_events({ limit = 100, ...filters }: ProgressFilter = {}): Payload[] {
      const { where, params } = journalWhere(filters);
      return this.all(`SELECT * FROM tracked_turn_progress_events ${where} ORDER BY id DESC LIMIT ?`,
        [...params, limit]).reverse();
    }

    count_tracked_turn_progress_events(filters: TurnFilter = {}): number {
      const { where, params } = journalWhere(filters);
      return this.get(`SELECT COUNT(*) AS count FROM tracked_turn_progress_events ${where}`, params)!.count;
    }

    tracked_turn_progress_summary(turn_id: string, { thread_id, warning_limit = 10, model_reroute_limit = 10 }: {
      thread_id?: string; warning_limit?: number; model_reroute_limit?: number;
    } = {}): Payload {
      const { where, params } = journalWhere({ turn_id, thread_id });
      const latest = this.get(`SELECT created_at FROM tracked_turn_progress_events
        ${where} ORDER BY id DESC LIMIT 1`, params);
      const group = (category: string, limit: number) =>
        this.list_tracked_turn_progress_events({ turn_id, thread_id, categories: [category], limit });
      return {
        eventCount: this.count_tracked_turn_progress_events({ turn_id, thread_id }),
        latestProgressAt: latest?.created_at ?? null,
        tokenUsageEvent: group("token_usage", 1)[0] ?? null,
        warnings: group("warning", warning_limit),
        modelReroutes: group("model_reroute", model_reroute_limit),
      };
    }

    append_tracked_plan_delta(row: Payload): boolean {
      return this.transaction(() => {
        const { changes } = this.run(`
          INSERT OR IGNORE INTO tracked_plan_events(
            event_hash, item_id, turn_id, thread_id, event_type, created_at, payload_json
          )
          VALUES(
            :event_hash, :item_id, :turn_id, :thread_id, :event_type, :created_at, :payload_json
          )`, row);
        if (!changes) return false;
        this.run(`
          INSERT INTO tracked_plan_items(
            item_id, turn_id, thread_id, status, text, created_at,
            updated_at, completed_at, sequence, payload_json
          )
          VALUES(
            :item_id, :turn_id, :thread_id, 'in_progress', :delta,
            :created_at, :created_at, NULL, :sequence, :payload_json
          )
          ON CONFLICT(turn_id, item_id) DO UPDATE SET
            text=tracked_plan_items.text || excluded.text,
            status='in_progress',
            updated_at=excluded.updated_at,
            sequence=MAX(tracked_plan_items.sequence, excluded.sequence),
            payload_json=excluded.payload_json
          WHERE tracked_plan_items.thread_id = excluded.thread_id AND tracked_plan_items.status != 'completed'`, { sequence: 0, ...row });
        return true;
      });
    }

    upsert_tracked_plan_item(row: Payload): void {
      // A replayed preview or a blank completion must not erase a completed plan.
      this.run(`
        INSERT INTO tracked_plan_items(
          item_id, turn_id, thread_id, status, text, created_at,
          updated_at, completed_at, sequence, payload_json
        )
        VALUES(
          :item_id, :turn_id, :thread_id, :status, :text, :created_at,
          :updated_at, :completed_at, :sequence, :payload_json
        )
        ON CONFLICT(turn_id, item_id) DO UPDATE SET
          status=excluded.status,
          text=excluded.text,
          created_at=COALESCE(tracked_plan_items.created_at, excluded.created_at),
          updated_at=excluded.updated_at,
          completed_at=COALESCE(excluded.completed_at, tracked_plan_items.completed_at),
          sequence=MAX(tracked_plan_items.sequence, excluded.sequence),
          payload_json=excluded.payload_json
        WHERE tracked_plan_items.thread_id = excluded.thread_id
          AND (tracked_plan_items.status != 'completed' OR (excluded.status = 'completed' AND :has_text))`,
      { sequence: 0, ...row, has_text: Boolean(row.text?.trim()) });
    }

    get_tracked_turn_plans(turn_id: string): Payload[] {
      return this.all(`SELECT p.* ${turnPlans} ORDER BY p.id ASC`, [turn_id]);
    }

    get_thread_plans(thread_id: string, limit = 50, project?: Project | null): Payload[] {
      if (project) return this.all(`
        SELECT p.* FROM tracked_plan_items p
        JOIN tracked_turns t ON t.turn_id = p.turn_id AND t.thread_id = p.thread_id
        WHERE p.thread_id = ? ${projectWhere}
        ORDER BY p.id DESC LIMIT ?`, [thread_id, project.project_id, project.path, limit]).reverse();
      return this.all("SELECT * FROM tracked_plan_items WHERE thread_id = ? ORDER BY id DESC LIMIT ?",
        [thread_id, limit]).reverse();
    }

    get_latest_plan_for_turn(turn_id: string): Payload | null {
      return this.get(`
        SELECT p.* ${turnPlans}
        ORDER BY
          CASE p.status WHEN 'completed' THEN 1 ELSE 0 END DESC,
          COALESCE(p.completed_at, p.updated_at, p.created_at) DESC,
          p.id DESC
        LIMIT 1`, [turn_id]);
    }
  };
}
