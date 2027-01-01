import { optional_string, type Payload } from "./common.js";
import { path_key } from "./config.js";

export function operation_consumes_turn_slot(operation: Payload, request: Payload): boolean {
  if (operation.phase === "receipt_pending") return false;
  const type = operation.operation_type || operation.operationType;
  return type !== "steer_turn" && !(type === "fork_thread" && !optional_string(request.message));
}

export function operation_is_write_turn(
  operation: Payload, request: Payload, { inherit_permissions = false }: { inherit_permissions?: boolean } = {},
): boolean {
  if (!operation_consumes_turn_slot(operation, request)) return false;
  // The thread's existing policy isn't resolved until resume, after scheduling.
  // Treat it like an inherited profile: it may permit writes.
  return request.runner === "pi_rpc" || inherit_permissions ||
    ["workspace-write", "danger-full-access", "respect_existing"].includes(String(request.sandbox || "").trim());
}

export function project_key(operation: Payload): string {
  return operation.project_id ? String(operation.project_id) : operation.cwd ? path_key(operation.cwd) : "unknown";
}

export function operation_thread_id(operation: Payload, request: Payload): string | null {
  return optional_string(operation.thread_id) || optional_string(request._resolved_thread_id)
    || optional_string(request.thread_id) || optional_string(request.chat_id);
}
