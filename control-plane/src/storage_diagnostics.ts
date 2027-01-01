import { isObject, now_iso, type Payload } from "./common.js";
import type { Limit, StorageConstructor, TurnFilter } from "./storage_database.js";

// Either the interaction row or its audit event may reject a write. The
// separate handoff snapshot rules out another answer until the pair commits.
const handoff = `e.snapshot_key = 'interaction_receipt:' || i.interaction_id
  AND i.process_generation = e.payload_json ->> 'generation'
  AND i.app_server_request_id = CAST(e.payload_json ->> 'requestId' AS TEXT)
  AND i.thread_id IS e.payload_json ->> 'threadId' AND i.turn_id IS e.payload_json ->> 'turnId'`;
const delivered = `EXISTS (SELECT 1 FROM codex_status_snapshots e WHERE ${handoff})`;
export const INTERACTION_ROWS = `(SELECT interaction_id, app_server_request_id, method, thread_id, turn_id, item_id,
  CASE WHEN status = 'pending' AND ${delivered} THEN 'receipt_pending' ELSE status END AS status,
  params_json, response_json, created_at, expires_at, resolved_at, process_generation, auto_resolved,
  recommended_action, risk_summary_json, answer_schema_json, response_redacted, last_error FROM pending_interactions i)`;

interface InteractionUpdate {
  status: string;
  resolved_at?: string | null;
  response?: Payload | null;
  auto_resolved?: boolean | null;
  response_redacted?: boolean | null;
  last_error?: string | null;
  event_type?: string | null;
  event_details?: Payload | null;
}

interface InteractionEvent {
  event_type: string;
  status: string;
  details?: Payload | null;
  created_at: string;
}

interface GuidanceAttempt {
  guard_key: string;
  scope_type: string;
  scope_id: string;
  action: string;
  status: string;
  created_at: string;
  cooldown_until: string | null;
  result: Payload | null;
  count_attempt?: boolean;
}

export function withDiagnostics<T extends StorageConstructor>(Base: T) {
  return class extends Base {
    allocate_app_server_generation(): number {
      // Reserve before spawning, not at the first event: two clients can launch
      // concurrently and audit writes are best effort. BEGIN IMMEDIATE serializes
      // this non-expiring high-water mark across connections, including restarts.
      return this.transaction(() => {
        const previous = this.get(`
          SELECT json_extract(payload_json, '$.generation') AS generation
          FROM codex_status_snapshots WHERE snapshot_key = 'app_server_generation:latest'`)
          // Scan legacy history only on the first reservation after migration.
          ?? this.get(`SELECT MAX(generation) AS generation FROM (
            SELECT 0 AS generation
            UNION ALL SELECT MAX(process_generation) FROM app_server_events
            UNION ALL SELECT MAX(process_generation) FROM tracked_turns
            UNION ALL SELECT MAX(process_generation) FROM pending_interactions
            UNION ALL SELECT MAX(app_server_generation) FROM codex_operations
            UNION ALL SELECT MAX(app_server_generation) FROM codex_workflows
            UNION ALL SELECT MAX(app_server_generation) FROM codex_thread_lifecycle_actions
            UNION ALL SELECT MAX(app_server_generation) FROM codex_workers
          )`)!;
        const generation = Number(previous.generation) + 1;
        if (!Number.isSafeInteger(generation) || generation <= 0) throw new Error("Invalid app-server generation.");
        this.run(`
          INSERT INTO codex_status_snapshots(snapshot_key, snapshot_type, payload_json, created_at)
          VALUES ('app_server_generation:latest', 'app_server_generation', ?, ?)
          ON CONFLICT(snapshot_key) DO UPDATE SET payload_json=excluded.payload_json, created_at=excluded.created_at`,
        [JSON.stringify({ generation }), now_iso()]);
        return generation;
      });
    }

    record_app_server_event(direction: string, payload: Payload, received_at: string,
      { process_generation = null }: { process_generation?: number | null } = {}): void {
      const params = isObject(payload.params) && Object.keys(payload.params).length
        ? payload.params : payload.result;
      const thread = params?.threadId || params?.thread?.id;
      const turn = params?.turnId || params?.turn?.id;
      this.execute_write_with_retry(`
        INSERT INTO app_server_events(direction, jsonrpc_id, method, thread_id, turn_id, process_generation, payload_json, received_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      [direction, payload.id == null ? null : String(payload.id), payload.method ?? null,
        thread ?? null, turn ?? null, process_generation, JSON.stringify(payload), received_at]);
    }

    list_app_server_events({ thread_id, turn_id, process_generation, since, limit = 100 }:
      Limit & TurnFilter & { process_generation?: number | null; since?: string | null } = {}): Payload[] {
      return this.all(`SELECT * FROM app_server_events WHERE 1=1
        ${thread_id ? "AND thread_id = :thread_id" : ""}
        ${turn_id ? "AND turn_id = :turn_id" : ""}
        ${process_generation != null ? "AND process_generation = :process_generation" : ""}
        ${since ? "AND received_at >= :since" : ""}
        ORDER BY id DESC LIMIT :limit`, { thread_id, turn_id, process_generation, since, limit }).reverse();
    }

    upsert_pending_interaction(row: Payload): void {
      this.run(`
        INSERT INTO pending_interactions(
          interaction_id, app_server_request_id, method, thread_id, turn_id,
          item_id, status, params_json, response_json, created_at, expires_at,
          resolved_at, process_generation, auto_resolved, recommended_action,
          risk_summary_json, answer_schema_json, response_redacted, last_error
        )
        VALUES(
          :interaction_id, :app_server_request_id, :method, :thread_id, :turn_id,
          :item_id, :status, :params_json, :response_json, :created_at, :expires_at,
          :resolved_at, :process_generation, :auto_resolved, :recommended_action,
          :risk_summary_json, :answer_schema_json, :response_redacted, :last_error
        )
        ON CONFLICT(interaction_id) DO UPDATE SET
          status=excluded.status,
          response_json=excluded.response_json,
          resolved_at=excluded.resolved_at,
          auto_resolved=excluded.auto_resolved,
          recommended_action=COALESCE(excluded.recommended_action, pending_interactions.recommended_action),
          risk_summary_json=COALESCE(excluded.risk_summary_json, pending_interactions.risk_summary_json),
          answer_schema_json=COALESCE(excluded.answer_schema_json, pending_interactions.answer_schema_json),
          response_redacted=excluded.response_redacted,
          last_error=excluded.last_error`, { response_redacted: 0, auto_resolved: 0, ...row });
    }

    update_pending_interaction(interaction_id: string, changes: InteractionUpdate): void {
      const { status, resolved_at, response, event_type, event_details } = changes;
      this.transaction(() => {
        this.run(`
          UPDATE pending_interactions SET
            status = :status,
            resolved_at = COALESCE(:resolved_at, resolved_at),
            response_json = COALESCE(:response_json, response_json),
            auto_resolved = COALESCE(:auto_resolved, auto_resolved),
            response_redacted = COALESCE(:response_redacted, response_redacted),
            last_error = COALESCE(:last_error, last_error)
          WHERE interaction_id = :interaction_id`, {
          ...changes, interaction_id, response_json: response == null ? null : JSON.stringify(response),
        });
        if (event_type) this.record_pending_interaction_event(interaction_id, {
          event_type, status, details: event_details, created_at: resolved_at ?? "",
        });
      });
    }

    get_pending_interaction(interaction_id: string): Payload | null {
      return this.get(`SELECT * FROM ${INTERACTION_ROWS} WHERE interaction_id = ?`, [interaction_id]);
    }

    deferred_interaction_receipts(): Payload[] {
      return this.all(`SELECT i.interaction_id, e.payload_json FROM pending_interactions i
        JOIN codex_status_snapshots e ON ${handoff} WHERE i.status = 'pending'`);
    }

    clear_interaction_receipt(interaction_id: string): void {
      this.run("DELETE FROM codex_status_snapshots WHERE snapshot_key = ?", ["interaction_receipt:" + interaction_id]);
    }

    list_pending_interactions({ thread_id, turn_id, status, process_generation, limit = 50 }:
      Limit & TurnFilter & { status?: string | null; process_generation?: number } = {}): Payload[] {
      return this.all(`SELECT * FROM ${INTERACTION_ROWS} WHERE 1=1
        ${thread_id ? "AND thread_id = :thread_id" : ""}
        ${turn_id ? "AND turn_id = :turn_id" : ""}
        ${status ? "AND status = :status" : ""}
        ${process_generation != null ? "AND process_generation = :process_generation" : ""}
        ORDER BY created_at DESC LIMIT :limit`, { thread_id, turn_id, status, process_generation, limit });
    }

    // Turn status has already authorized this receipt. Do not attach
    // requests from a different thread or a previous process generation.
    pending_for_turn({ turn_id, thread_id, process_generation }: Payload): Payload[] {
      return this.all(`SELECT * FROM pending_interactions i
        WHERE turn_id = :turn_id AND status = 'pending' AND NOT ${delivered}
          AND (thread_id IS NULL OR thread_id = :thread_id)
          AND (:process_generation IS NULL OR process_generation = :process_generation)
        ORDER BY created_at DESC LIMIT 20`, { turn_id, thread_id, process_generation });
    }

    count_pending_interactions({ status = "pending", process_generation = null }: {
      status?: string; process_generation?: number | null;
    } = {}): number {
      return this.get(`SELECT COUNT(*) AS count FROM ${INTERACTION_ROWS} WHERE status = :status
        AND (:process_generation IS NULL OR process_generation = :process_generation)`, { status, process_generation })!.count;
    }

    expire_pending_interactions({ expires_before, resolved_at, reason }:
      { expires_before: string; resolved_at: string; reason: string }): number {
      return this.transaction(() => {
        const expired = this.all(`
          UPDATE pending_interactions AS i SET
            status = 'expired',
            resolved_at = COALESCE(resolved_at, ?),
            last_error = COALESCE(last_error, ?)
          WHERE status = 'pending' AND expires_at <= ? AND NOT ${delivered}
          RETURNING interaction_id`, [resolved_at, reason, expires_before]);
        for (const { interaction_id } of expired) {
          this.record_pending_interaction_event(interaction_id, {
            event_type: "expired", status: "expired", details: { reason }, created_at: resolved_at,
          });
        }
        return expired.length;
      });
    }

    mark_pending_interactions_orphaned({ process_generation, reason, resolved_at }:
      { process_generation: number | null; reason: string; resolved_at: string }): number {
      return this.transaction(() => {
        const orphaned = this.all(`
          UPDATE pending_interactions AS i SET
            status = 'orphaned_after_app_server_exit',
            resolved_at = COALESCE(resolved_at, :resolved_at),
            last_error = COALESCE(last_error, :reason)
          WHERE status = 'pending' AND NOT ${delivered}
            AND (:process_generation IS NULL OR process_generation = :process_generation)
          RETURNING interaction_id`, { process_generation, reason, resolved_at });
        for (const { interaction_id } of orphaned) {
          this.record_pending_interaction_event(interaction_id, {
            event_type: "orphaned", status: "orphaned_after_app_server_exit",
            details: { reason, processGeneration: process_generation }, created_at: resolved_at,
          });
        }
        return orphaned.length;
      });
    }

    record_pending_interaction_event(interaction_id: string, event: InteractionEvent): void {
      this.run(`
        INSERT INTO pending_interaction_events(interaction_id, event_type, status, details_json, created_at)
        VALUES(?, ?, ?, ?, ?)`, [interaction_id, event.event_type, event.status, JSON.stringify(event.details ?? {}), event.created_at]);
    }

    record_diagnostic_run(run: {
      diagnosis_id: string; problem_text: string | null; context: Payload; summary: Payload; created_at: string;
    }): void {
      this.run(`INSERT INTO diagnostic_runs(diagnosis_id, problem_text, context_json, summary_json, created_at)
        VALUES(?, ?, ?, ?, ?)`,
      [run.diagnosis_id, run.problem_text, JSON.stringify(run.context), JSON.stringify(run.summary), run.created_at]);
    }

    record_diagnostic_finding(finding: {
      diagnosis_id: string; severity: string; category: string; title: string;
      evidence: unknown[]; recommended_actions: Payload[]; created_at: string;
    }): void {
      this.run(`INSERT INTO diagnostic_findings(
          diagnosis_id, severity, category, title, evidence_json, recommended_actions_json, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?)`,
      [finding.diagnosis_id, finding.severity, finding.category, finding.title, JSON.stringify(finding.evidence),
        JSON.stringify(finding.recommended_actions), finding.created_at]);
    }

    record_repair_run(run: {
      repair_run_id: string; diagnosis_id: string | null; action: string; dry_run: boolean; force: boolean;
      changed: boolean; before: Payload; after: Payload; result: Payload; created_at: string;
    }): void {
      this.run(`INSERT INTO repair_runs(
          repair_run_id, diagnosis_id, action, dry_run, force, changed, before_json, after_json, result_json, created_at
        ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [run.repair_run_id, run.diagnosis_id, run.action, Number(run.dry_run), Number(run.force), Number(run.changed),
        JSON.stringify(run.before), JSON.stringify(run.after), JSON.stringify(run.result), run.created_at]);
    }

    get_agent_guidance_attempt(guard_key: string): Payload | null {
      return this.get("SELECT * FROM agent_guidance_attempts WHERE guard_key = ?", [guard_key]);
    }

    record_agent_guidance_attempt(attempt: GuidanceAttempt): Payload {
      const { count_attempt = true, created_at, result } = attempt;
      return this.get(`
        INSERT INTO agent_guidance_attempts(
          guard_key, scope_type, scope_id, action, status, attempt_count,
          first_seen_at, last_attempt_at, cooldown_until, last_result_json
        ) VALUES(
          :guard_key, :scope_type, :scope_id, :action, :status, :attempt_count,
          :created_at, :last_attempt_at, :cooldown_until, :last_result_json
        )
        ON CONFLICT(guard_key) DO UPDATE SET
          scope_type = excluded.scope_type,
          scope_id = excluded.scope_id,
          action = excluded.action,
          status = excluded.status,
          attempt_count = attempt_count + excluded.attempt_count,
          last_attempt_at = COALESCE(excluded.last_attempt_at, last_attempt_at),
          cooldown_until = excluded.cooldown_until,
          last_result_json = excluded.last_result_json
        RETURNING *`, {
        ...attempt, attempt_count: Number(count_attempt), last_attempt_at: count_attempt ? created_at : null,
        last_result_json: JSON.stringify(result ?? {}),
      })!;
    }
  };
}
