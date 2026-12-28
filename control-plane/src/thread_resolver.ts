import type { ProjectChatCatalog } from "./catalog.js";
import { optional_string } from "./common.js";
import { is_allowed_path } from "./config.js";
import { Chat } from "./models.js";
import type { McpStorage } from "./storage.js";

export const TRACKED_TURN_HISTORY_PREFIX = "tracked_turn:";

// Resolve newly managed threads from the journal before consulting the slower
// history sources. A caller-provided project is a filter, never a new grant.
export class ThreadResolver {
  readonly catalog: ProjectChatCatalog;
  readonly storage: McpStorage;

  constructor({ catalog, storage }: { catalog: ProjectChatCatalog; storage: McpStorage }) {
    this.catalog = catalog;
    this.storage = storage;
  }

  resolve(
    thread_id: string, project_id?: string | null, { refresh_catalog = true } = {},
  ): { chat: Chat; source: string } | null {
    const requested = thread_id.trim();
    if (!requested) return null;
    const project = project_id ? this.catalog.get_project(project_id) : null;
    const canonical = project?.project_id || project_id || null;
    const bound = this.catalog.config.bound_projects !== null;
    if (bound && project_id && !project) return null;
    let chat = bound ? null : this.catalog.get_chat(requested, canonical);
    if (chat) return { chat, source: "catalog" };
    if (!bound && refresh_catalog && this.catalog.try_refresh()) {
      chat = this.catalog.get_chat(requested, canonical);
      if (chat) return { chat, source: "catalog_refresh" };
    }
    const ids = { chat_id: requested, thread_id: requested };
    const title = requested.slice(0, 16);
    const turn = this.storage.get_latest_tracked_turn_for_thread(requested);
    if (turn) {
      const path = optional_string(turn.project_path);
      let owner = optional_string(turn.project_id);
      if (bound) {
        if (!this.catalog.recorded_project(owner, path)) return null;
      } else if (path) {
        if (!is_allowed_path(path, this.catalog.config.allowed_roots)) return null;
        owner ??= this.catalog.history_project_id(path);
      }
      if (canonical && owner && canonical !== owner) return null;
      return { source: "tracked_turn", chat: new Chat({
        ...ids, project_id: owner ?? canonical,
        project_path: path, title, created_at: optional_string(turn.started_at), updated_at: optional_string(turn.updated_at),
        transcript_path: TRACKED_TURN_HISTORY_PREFIX + requested, status: turn.status || "unknown", source: "tracked_turn",
      }) };
    }
    if (bound) return null;
    const hook = this.catalog.config.hook_history_enabled && this.storage.get_hook_thread(requested);
    if (hook) {
      const path = optional_string(hook.project_path);
      if (path && !is_allowed_path(path, this.catalog.config.allowed_roots)) return null;
      const owner = path ? this.catalog.history_project_id(path) : canonical;
      if (canonical && owner !== canonical) return null;
      return { source: "hook_history", chat: new Chat({
        ...ids, project_id: owner, project_path: path,
        title: optional_string(hook.title), created_at: optional_string(hook.created_at), updated_at: optional_string(hook.updated_at),
        transcript_path: this.catalog.hook_history.thread_uri(requested), source: "hook_history",
      }) };
    }
    const dir = this.catalog.kb_history.locate_thread_dir(requested);
    if (dir) {
      return { source: "kb_history", chat: new Chat({
        ...ids, project_id: canonical, project_path: null, title, transcript_path: dir, source: "kb_history",
      }) };
    }
    return null;
  }
}
