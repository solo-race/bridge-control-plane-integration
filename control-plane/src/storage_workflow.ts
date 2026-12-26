import type { Payload } from "./common.js";
import type { Limit, StorageConstructor } from "./storage_database.js";

const editable = [
  "workflow_kind", "execution_client_request_id", "current_operation_id", "plan_operation_id", "execution_operation_id",
  "review_operation_id", "review_source_thread_id", "review_thread_id", "review_turn_id", "review_target_json", "review_delivery",
  "thread_id", "plan_turn_id", "execution_turn_id", "latest_plan_item_id", "latest_plan_hash", "latest_report_hash",
  "final_report_json", "goal_objective", "goal_token_budget", "goal_completion_action", "goal_completion_objective",
  "goal_sync_state", "goal_app_server_json", "goal_last_error", "goal_last_synced_at", "goal_cleared_at", "goal_managed_hash",
  "phase", "status", "last_error", "updated_at", "completed_at", "app_server_generation", "metadata_json",
];
const columns = ["workflow_id", "client_request_id", "project_id", "created_at", ...editable];

interface WorkflowEvent {
  event_type: string;
  message?: string | null;
  details?: Payload | null;
  created_at: string;
}

export function withWorkflows<T extends StorageConstructor>(Base: T) {
  return class extends Base {
    create_workflow(row: Payload): void {
      this.run(`INSERT INTO codex_workflows(${columns.join(",")}) VALUES(:${columns.join(",:")})`, {
        workflow_kind: "plan_then_execute", goal_completion_action: "clear", goal_sync_state: "not_configured",
        metadata_json: "{}", ...row,
      });
    }

    update_workflow(workflow_id: string, fields: Payload): void {
      this.update("codex_workflows", "workflow_id", workflow_id, fields, editable);
    }

    get_workflow(workflow_id: string): Payload | null {
      return this.get("SELECT * FROM codex_workflows WHERE workflow_id = ?", [workflow_id]);
    }

    get_workflow_by_client_request_id(client_request_id: string): Payload | null {
      return this.get("SELECT * FROM codex_workflows WHERE client_request_id = ?", [client_request_id]);
    }

    record_workflow_event(workflow_id: string, { event_type, message = null, details, created_at }: WorkflowEvent): void {
      this.run(`INSERT INTO codex_workflow_events(workflow_id, event_type, message, details_json, created_at)
        VALUES(?, ?, ?, ?, ?)`, [workflow_id, event_type, message, JSON.stringify(details ?? {}), created_at]);
    }

    list_workflow_events(workflow_id: string, limit = 20): Payload[] {
      return this.all("SELECT * FROM codex_workflow_events WHERE workflow_id = ? ORDER BY id DESC LIMIT ?", [workflow_id, limit]).reverse();
    }

    list_workflows({ limit = 50 }: Limit = {}): Payload[] {
      return this.all("SELECT * FROM codex_workflows ORDER BY updated_at DESC LIMIT ?", [limit]);
    }
  };
}
