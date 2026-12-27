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
