import type { McpStorage } from "../src/storage.js";

export function interaction_events(storage: McpStorage, id: string) {
  return storage.all("SELECT * FROM pending_interaction_events WHERE interaction_id = ? ORDER BY id DESC", [id]);
}

export function lifecycle_actions(storage: McpStorage) {
  return storage.all("SELECT * FROM codex_thread_lifecycle_actions ORDER BY updated_at DESC");
}
