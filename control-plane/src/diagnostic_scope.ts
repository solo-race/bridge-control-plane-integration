import { optional_string, type Payload } from "./common.js";
import { path_key } from "./config.js";
import { CodexMcpError } from "./errors.js";
import { PROMPT_SUBMISSION_CLEANUP_STATUSES } from "./statuses.js";
import type { ToolService } from "./tools.js";

interface JournalFilter { thread_id: string | null; turn_id: string | null; limit: number }

// A shared database can retain receipts after a grant is removed or rebound.
// Revalidate the recorded ID *and* root at the read/repair boundary. An
// inaccessible row is omitted from a list, never treated as a new grant.
export class DiagnosticScope {
  constructor(private readonly ctx: ToolService) {}

  get bound(): boolean { return this.ctx.config.bound_projects !== null; }

  recorded(row: Payload): boolean {
    if (!this.bound) return true;
    const path = row.project_path ?? row.cwd ?? row.project_path_key?.replace(/^pi_rpc:/, "");
    return !!this.ctx.catalog.recorded_project(row.project_id, path);
  }

  workflow(row: Payload): boolean {
    try {
      this.ctx.workflows.require_binding(row);
      return true;
    } catch (error) {
      if (error instanceof CodexMcpError
        && ["INVALID_ARGUMENT", "CODEX_PROJECT_NOT_FOUND", "CODEX_THREAD_NOT_FOUND"].includes(error.code)) return false;
      throw error;
    }
  }

  cleanup_prompts(older_than: string, dry_run: boolean): Payload {
    const { catalog, storage } = this.ctx;
    if (!this.bound) return storage.cleanup_prompt_submissions({ older_than, dry_run });
    const terminalStatuses = [...PROMPT_SUBMISSION_CLEANUP_STATUSES].sort();
    const paths = Object.fromEntries(catalog.load_cached_projects().map(p => [p.project_id, path_key(p.path)]));
    const params = { older_than, terminal: JSON.stringify(terminalStatuses), paths: JSON.stringify(paths) };
    const where = `WHERE updated_at < :older_than AND status IN (SELECT value FROM json_each(:terminal))
      AND EXISTS (SELECT 1 FROM json_each(:paths) p WHERE p.key = project_id
        AND project_path_key IN (p.value, 'pi_rpc:' || p.value))`;
    const matched = dry_run
      ? storage.get(`SELECT COUNT(*) AS n FROM codex_prompt_submissions ${where}`, params)!.n
      : Number(storage.run(`DELETE FROM codex_prompt_submissions ${where}`, params).changes);
    return {
      matchedPromptSubmissions: matched, deletedPromptSubmissions: dry_run ? 0 : matched,
      olderThan: older_than, terminalStatuses,
    };
  }

  close_interactions(status: "expired" | "orphaned_after_app_server_exit", resolved_at: string,
    reason: string, process_generation: number | null = null): number {
    const { storage, lifecycle } = this.ctx;
    const expired = status === "expired";
    if (!this.bound) return expired
      ? storage.expire_pending_interactions({ expires_before: resolved_at, resolved_at, reason })
      : storage.mark_pending_interactions_orphaned({ process_generation, resolved_at, reason });
    return storage.transaction(() => {
      const rows = lifecycle.visible_interactions({ thread_id: null, turn_id: null, limit: -1 }).filter(row =>
        expired ? row.expires_at <= resolved_at : process_generation == null || row.process_generation === process_generation);
      for (const row of rows) storage.update_pending_interaction(row.interaction_id, {
        status, resolved_at, last_error: row.last_error ?? reason, event_type: expired ? "expired" : "orphaned",
        event_details: expired ? { reason } : { reason, processGeneration: process_generation },
      });
      return rows.length;
    });
  }

  // Filter journal rows before counting and paging. An unrelated project's
  // activity must not change the counts or push authorized events off a page.
  private get roots(): string {
    return JSON.stringify(Object.fromEntries(this.ctx.catalog.load_cached_projects().map(p => [p.project_id, p.path])));
  }

  private get receipts(): string {
    return `JOIN tracked_turns t ON t.turn_id = e.turn_id AND (e.thread_id IS NULL OR t.thread_id = e.thread_id)
      JOIN json_each(:roots) g ON g.key = t.project_id AND g.value = t.project_path${process.platform === "win32" ? " COLLATE NOCASE" : ""}`;
  }

  progress({ thread_id, turn_id, limit }: JournalFilter): { rows: Payload[]; count: number } {
    const { storage } = this.ctx;
    if (!this.bound) {
      const filters = { thread_id: turn_id ? null : thread_id, turn_id };
      return {
        rows: storage.list_tracked_turn_progress_events({ ...filters, limit }),
        count: storage.count_tracked_turn_progress_events(filters),
      };
    }
    // Count separately so SQLite need not spool all progress text to produce
    // a small window. Keep exact selectors usable by the journal indexes.
    const from = `FROM tracked_turn_progress_events e ${this.receipts} WHERE 1=1
      ${thread_id ? "AND e.thread_id = :thread_id" : ""} ${turn_id ? "AND e.turn_id = :turn_id" : ""}`;
    const params = { roots: this.roots, thread_id, turn_id, limit };
    return {
      rows: storage.all(`SELECT e.* ${from} ORDER BY e.id DESC LIMIT :limit`, params).reverse(),
      count: storage.get(`SELECT COUNT(*) AS n ${from}`, params)!.n,
    };
  }

  app_events(filter: JournalFilter & { since: string; process_generation?: number | null }): Payload[] {
    const { storage } = this.ctx;
    if (!this.bound) return storage.list_app_server_events(filter);
    return storage.all(`SELECT e.* FROM app_server_events e ${this.receipts}
      WHERE (:thread_id IS NULL OR e.thread_id = :thread_id) AND (:turn_id IS NULL OR e.turn_id = :turn_id)
        AND (t.process_generation IS NULL OR t.process_generation = e.process_generation)
        AND (:process_generation IS NULL OR e.process_generation = :process_generation)
        AND e.received_at >= :since ORDER BY e.id DESC LIMIT :limit`,
    { roots: this.roots, process_generation: null, ...filter }).reverse();
  }

  // An app-server event has no project identity. Only its own turn can
  // establish it; the latest turn on that thread might belong to a new root.
  events(rows: Payload[]): Payload[] {
    if (!this.bound) return rows;
    const allowed = new Map<string, string | null>();
    return rows.filter(row => {
      const id = optional_string(row.turn_id ?? row.turnId ?? row.params?.turnId);
      if (!id) return false;
      // Pi does not use tracked_turns. Worker status associates an active
      // session with its own operation instead.
      if (row.source === "worker_state") {
        const operation = this.ctx.storage.get_operation(row.operationId);
        if (!operation || operation.turn_id !== id || !this.recorded(operation)) return false;
        if (id === "pi:" + row.operationId) return true;
      }
      if (!allowed.has(id)) {
        const turn = this.ctx.storage.get_tracked_turn(id);
        allowed.set(id, turn && this.recorded(turn) ? turn.thread_id : null);
      }
      const thread = optional_string(row.thread_id ?? row.threadId ?? row.params?.threadId);
      const owner = allowed.get(id);
      return !!owner && (!thread || owner === thread);
    });
  }
}
