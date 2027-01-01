export const OPERATION_STARTABLE_STATUSES = new Set([
  "queued", "starting_app_server", "starting_thread", "starting_review", "starting_turn",
]);
export const TURN_ACTIVE_STATUSES = new Set([
  "accepted", "started", "running", "first_message_received", "waiting_for_approval", "waiting_for_user_input",
]);
export const TURN_COMPLETION_OBSERVED_STATUSES = new Set([
  "completed", "failed", "aborted", "cancelled", "canceled", "interrupted",
]);
export const TURN_FAILURE_STATUSES = new Set([...TURN_COMPLETION_OBSERVED_STATUSES].filter(status => status !== "completed"));
export const TURN_TERMINAL_STATUSES = new Set([...TURN_COMPLETION_OBSERVED_STATUSES, "unknown_after_app_server_exit"]);
export const OPERATION_ACTIVE_STATUSES = new Set([...OPERATION_STARTABLE_STATUSES, ...TURN_ACTIVE_STATUSES]);
export const OPERATION_TERMINAL_STATUSES = new Set([...TURN_TERMINAL_STATUSES, "orphaned"]);
export const ACTIVE_QUEUE_STATUSES = new Set(["scheduled", "running"]);
export const PROMPT_SUBMISSION_CLEANUP_STATUSES = new Set([...OPERATION_TERMINAL_STATUSES, "orphaned_after_app_server_exit"]);
export const PENDING_INTERACTION_TERMINAL_STATUSES = new Set([
  "answered", "auto_declined", "expired", "failed", "orphaned_after_app_server_exit",
]);

export function queued_reason_action(reason: string | null): string | null {
  switch (reason) {
    case "resource_lock_conflict":
      return "wait_for_resource_lock";
    case "app_server_backpressure":
    case "config_fingerprint_mismatch":
    case "no_live_worker":
    case "stale_heartbeat":
    case "runner_unavailable":
    case "worker_unavailable":
      return "inspect_worker_health";
    case "global_slot_limit":
    case "project_slot_limit":
    case "write_project_slot_limit":
    case "agent_slot_limit":
    case "thread_slot_limit":
    case "waiting_for_worker":
      return "wait_for_worker_slot";
    default:
      return null;
  }
}
