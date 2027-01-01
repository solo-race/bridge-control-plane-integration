import type { Payload } from "./common.js";

export class CodexMcpError extends Error {
  constructor(readonly code: string, message: string, readonly details: Payload = {}, readonly retryable = false) {
    super(message);
    this.name = code;
  }
  to_dict(): Payload {
    const { code, message, details, retryable } = this;
    return { error: { code, message, details, retryable } };
  }
}

function errorFactory(code: string, retryable = false) {
  return (message: string, details: Payload = {}) => new CodexMcpError(code, message, details, retryable);
}

export const invalid_argument = errorFactory("INVALID_ARGUMENT");
export const permission_denied = errorFactory("CODEX_PERMISSION_DENIED");
export const app_server_unavailable = errorFactory("CODEX_APP_SERVER_UNAVAILABLE", true);
export const app_server_busy = errorFactory("CODEX_BUSY", true);
export const send_failed = errorFactory("CODEX_SEND_FAILED");
export const state_busy = errorFactory("CODEX_STATE_BUSY", true);
export const timeout = errorFactory("CODEX_TIMEOUT", true);
export const pending_interaction_unavailable = errorFactory("CODEX_PENDING_INTERACTION_UNAVAILABLE", true);
export const thread_not_found = (thread_id: string) =>
  new CodexMcpError("CODEX_THREAD_NOT_FOUND", "Codex thread was not found: " + thread_id, { thread_id });
export const turn_not_found = (turn_id: string) =>
  new CodexMcpError("CODEX_TURN_NOT_FOUND", "Codex turn was not found: " + turn_id, { turn_id });
export const project_not_found = (project_id: string) =>
  new CodexMcpError("CODEX_PROJECT_NOT_FOUND", "Codex project was not found: " + project_id, { project_id });
export const transcript_not_found = (chat_id: string) =>
  new CodexMcpError("CODEX_TRANSCRIPT_NOT_FOUND", "Transcript was not found for chat: " + chat_id, { chat_id }, true);
export const busy = (thread_id: string, status: string) =>
  app_server_busy("Codex thread is active and v1 does not queue writes: " + thread_id, { thread_id, status });
export const duplicate_prompt_active = (details: Payload) =>
  new CodexMcpError("CODEX_DUPLICATE_PROMPT_ACTIVE", "A similar prompt already has an active Codex turn in this project.", details);
export const pending_interaction_not_found = (interaction_id: string) =>
  new CodexMcpError("CODEX_PENDING_INTERACTION_NOT_FOUND", "Pending Codex interaction was not found: " + interaction_id, { interaction_id });
