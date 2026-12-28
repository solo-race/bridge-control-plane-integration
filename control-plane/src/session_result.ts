import { isObject, type Payload } from "./common.js";
import { TURN_COMPLETION_OBSERVED_STATUSES } from "./statuses.js";

export const NO_SESSION_RESULT = "no_session_result";

export function session_result(source: string | null | undefined) {
  return { produced: source != null, source: source ?? null };
}

export function nonblank(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

// A stale snapshot must not reopen a settled turn or erase a real failure.
export function keep_settled_turn(current: Payload | null | undefined, incoming_status: string): boolean {
  return !!current?.completed_at && TURN_COMPLETION_OBSERVED_STATUSES.has(current.status)
    && (current.status !== "completed" || !TURN_COMPLETION_OBSERVED_STATUSES.has(incoming_status));
}

export function has_output(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(has_output);
  if (!isObject(value)) return nonblank(value);
  if (value.isError || value.error) return false;
  const structured = value.structuredContent;
  if (structured != null && structured !== "" &&
      (typeof structured !== "object" || Object.keys(structured).length > 0)) return true;
  return ["text", "content", "data", "blob", "resource", "uri", "imageUrl", "output"]
    .some(key => has_output(value[key]));
}

export function execution_output_source(item: Payload): "artifact" | "tool" | null {
  if ((item.status != null && !["completed", "succeeded", "success"].includes(item.status))
      || item.success === false || item.isError || item.error) return null;
  switch (item.type) {
    case "fileChange":
      if (Array.isArray(item.changes) && item.changes.some(c => isObject(c) && nonblank(c.path))) return "artifact";
      break;
    case "imageGeneration":
      if (nonblank(item.result) || nonblank(item.savedPath)) return "artifact";
      break;
    case "commandExecution":
      if ((item.exitCode == null || item.exitCode === 0) &&
          (nonblank(item.aggregatedOutput) || nonblank(item.output))) return "tool";
      break;
    case "mcpToolCall": if (has_output(item.result)) return "tool"; break;
    case "dynamicToolCall": if (has_output(item.contentItems)) return "tool"; break;
  }
  return null;
}

export function assistant_text(turn: Payload): string | null {
  if (nonblank(turn.final_message)) return turn.final_message;
  return nonblank(turn.last_assistant_message) ? turn.last_assistant_message : null;
}

// Classify from untruncated rows, not the public status preview.
export function tracked_result(turn: Payload, plans: Payload[]) {
  if (assistant_text(turn)) return session_result("assistant");
  if (plans.some(p => p.thread_id === turn.thread_id && p.status === "completed" && nonblank(p.text)))
    return session_result("plan");
  return session_result(turn.result_source);
}
