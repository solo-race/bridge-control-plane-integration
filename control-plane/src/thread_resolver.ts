import type { ProjectChatCatalog } from "./catalog.js";
import { optional_string, type Payload } from "./common.js";
import { is_allowed_path, project_id_for_path } from "./config.js";
import { Chat } from "./models.js";
import type { McpStorage } from "./storage.js";

export { HOOK_HISTORY_PREFIX } from "./hook_history.js";
export const TRACKED_TURN_HISTORY_PREFIX = "tracked_turn:";

export class ThreadResolution {
  constructor(
    readonly chat: Chat,
    readonly source: string,
    readonly requested_thread_id: string,
    readonly canonical_thread_id = chat.thread_id,
    readonly alias_resolved = false,
  ) {}

  to_tool(): Payload {
    return {
      source: this.source, requestedThreadId: this.requested_thread_id, canonicalThreadId: this.canonical_thread_id,
      aliasResolved: this.alias_resolved, projectId: this.chat.project_id, projectPath: this.chat.project_path,
    };
  }
}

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
  ): ThreadResolution | null {
    const requested = String(thread_id || "").trim();
    if (!requested) return null;
    const project = project_id ? this.catalog.get_project(project_id) : null;
    const canonical = project?.project_id || project_id || null;
    const bound = this.catalog.config.bound_projects !== null;
    if (bound && project_id && !project) return null;
    let chat = this.catalog.get_chat(requested, canonical);
    if (chat) return new ThreadResolution(chat, "catalog", requested);
    if (refresh_catalog) {
      try { this.catalog.refresh(); } catch { /* Continue with the local journal. */ }
      chat = this.catalog.get_chat(requested, canonical);
      if (chat) return new ThreadResolution(chat, "catalog_refresh", requested);
    }
    const ids = { chat_id: requested, thread_id: requested };
    const title = requested.slice(0, 16);
    const turn = this.storage.get_latest_tracked_turn_for_thread(requested);
    if (turn) {
      const path = optional_string(turn.project_path);
      const owner = optional_string(turn.project_id);
      if (bound) {
        try { this.catalog.require_recorded_project(owner, path); }
        catch { return null; }
        if (canonical && canonical !== owner) return null;
      } else if (path && !is_allowed_path(path, this.catalog.config.allowed_roots)) return null;
      return new ThreadResolution(new Chat({
        ...ids, project_id: canonical || owner || (path ? project_id_for_path(path) : null),
        project_path: path, title, created_at: optional_string(turn.started_at), updated_at: optional_string(turn.updated_at),
        transcript_path: TRACKED_TURN_HISTORY_PREFIX + requested, status: turn.status || "unknown", source: "tracked_turn",
      }), "tracked_turn", requested);
    }
    if (bound) return null;
    const uri = this.catalog.hook_history.locate_thread(requested);
    if (uri) {
      const hook = this.storage.get_hook_thread(requested) || {};
      const path = optional_string(hook.project_path);
      if (path && !is_allowed_path(path, this.catalog.config.allowed_roots)) return null;
      return new ThreadResolution(new Chat({
        ...ids, project_id: canonical || (path ? project_id_for_path(path) : null), project_path: path,
        title: optional_string(hook.title), created_at: optional_string(hook.created_at), updated_at: optional_string(hook.updated_at),
        transcript_path: uri, source: "hook_history",
      }), "hook_history", requested);
    }
    const dir = this.catalog.kb_history.locate_thread_dir(requested);
    if (dir) {
      return new ThreadResolution(new Chat({
        ...ids, project_id: canonical, project_path: null, title, transcript_path: dir, source: "kb_history",
      }), "kb_history", requested);
    }
    return null;
  }
}
