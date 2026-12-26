export const OPERATION_STARTABLE_STATUSES = new Set([
  "queued", "starting_app_server", "starting_thread", "starting_review", "starting_turn",
]);
export const TURN_ACTIVE_STATUSES = new Set([
  "accepted", "started", "running", "first_message_received", "waiting_for_approval", "waiting_for_user_input",
]);
export const TURN_COMPLETION_OBSERVED_STATUSES = new Set([
  "completed", "failed", "aborted", "cancelled", "canceled", "interrupted",
]);
export const TURN_TERMINAL_STATUSES = new Set([...TURN_COMPLETION_OBSERVED_STATUSES, "unknown_after_app_server_exit"]);
export const TURN_SUCCESS_STATUSES = new Set(["completed"]);
export const OPERATION_ACTIVE_STATUSES = new Set([...OPERATION_STARTABLE_STATUSES, ...TURN_ACTIVE_STATUSES]);
export const OPERATION_TERMINAL_STATUSES = new Set([...TURN_TERMINAL_STATUSES, "orphaned"]);
export const OPERATION_SUCCESS_STATUSES = new Set(["completed"]);
export const PROMPT_SUBMISSION_CLEANUP_STATUSES = new Set([...OPERATION_TERMINAL_STATUSES, "orphaned_after_app_server_exit"]);
export const PENDING_INTERACTION_ACTIVE_STATUSES = new Set(["pending"]);
export const PENDING_INTERACTION_TERMINAL_STATUSES = new Set([
  "answered", "auto_declined", "expired", "failed", "orphaned_after_app_server_exit",
]);
export const PENDING_INTERACTION_STATUSES = new Set([...PENDING_INTERACTION_ACTIVE_STATUSES, ...PENDING_INTERACTION_TERMINAL_STATUSES]);

export const is_operation_startable = (status: string) => OPERATION_STARTABLE_STATUSES.has(status);
export const is_operation_terminal = (status: string) => OPERATION_TERMINAL_STATUSES.has(status);
export const is_turn_terminal = (status: string) => TURN_TERMINAL_STATUSES.has(status);
export const is_pending_interaction_terminal = (status: string) => PENDING_INTERACTION_TERMINAL_STATUSES.has(status);
