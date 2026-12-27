import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { CodexStateReader, type CodexThreadRow } from "./codex_state.js";
import { isObject, now_iso, type Payload } from "./common.js";
import {
  canonical_existing_path, is_absolute_path, is_allowed_path, is_directory, normcase,
  path_key, project_id_for_path, type ServerConfig,
} from "./config.js";
import { CodexMcpError, invalid_argument, project_not_found, thread_not_found } from "./errors.js";
import { HOOK_HISTORY_PREFIX, HookHistoryReader, type HookThreadRecord } from "./hook_history.js";
import { KbHistoryReader, type KbThreadRecord } from "./kb_history.js";
import { Chat, Project } from "./models.js";
import type { McpStorage } from "./storage.js";
import { is_sqlite_busy } from "./storage_database.js";
import { TRACKED_TURN_HISTORY_PREFIX } from "./thread_resolver.js";
import {
  infer_transcript_tail_status, iter_transcript_files, mtime_iso, read_session_meta, type StatusEvidence,
} from "./transcripts.js";

const PRIORITY = new Map(["registry", "kb_history", "hook_history", "transcript_index", "sqlite", "disk_scan",
  "app_server", "mixed"].map((name, index) => [name, index + 1]));

function file_error(error: unknown): boolean {
  return isObject(error) && typeof error.syscall === "string" && typeof error.code === "string";
}

export function history_unavailable(error: unknown): boolean {
  return file_error(error) || is_sqlite_busy(error) || (error instanceof CodexMcpError
    && (error.code === "CODEX_INTERNAL_STATE_READ_ERROR" || error.code === "CODEX_TRANSCRIPT_NOT_FOUND"));
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function project_from_path(path: string, source: string, record?: HookThreadRecord | KbThreadRecord): Project {
  const cleaned = canonical_existing_path(path);
  return new Project({
    project_id: project_id_for_path(cleaned), name: record?.project_name || basename(cleaned),
    path: cleaned, source, normalized_path_key: path_key(cleaned),
    created_at: record?.created_at ?? null, last_activity_at: record?.updated_at ?? null,
  });
}

function chat_status(status: string): string {
  if (status === "failed" || status === "aborted") return "failed";
  return status === "completed" ? "idle" : status || "unknown";
}

function virtual_history(path: string): boolean {
  return path.startsWith(HOOK_HISTORY_PREFIX) || path.startsWith(TRACKED_TURN_HISTORY_PREFIX);
}

function merge_history(
  chats: Map<string, Chat>, by_path: Map<string, Project>, record: HookThreadRecord | KbThreadRecord,
): void {
  const { thread_id, title, created_at, updated_at, status, last_message_preview } = record;
  const hook = "transcript_uri" in record;
  const project_id = by_path.get(path_key(record.project_path))?.project_id ?? null;
  const project_path = hook ? record.project_path : canonical_existing_path(record.project_path) || record.project_path;
  const transcript_path = hook ? record.transcript_uri : record.thread_dir;
  const existing = chats.get(thread_id);
  if (!existing) {
    chats.set(thread_id, new Chat({
      chat_id: thread_id, thread_id, project_id, project_path, title: title || thread_id.slice(0, 16),
      created_at, updated_at, transcript_path, last_message_preview, status: chat_status(status),
      status_confidence: "medium", source: hook ? "hook_history" : "kb_history",
    }));
    return;
  }
  if (!existing.transcript_path || (!hook && !virtual_history(existing.transcript_path) && existing.source !== "hook_history")) {
    existing.transcript_path = transcript_path;
  }
  existing.project_id ||= project_id;
  existing.project_path ||= project_path;
  existing.title ||= title || thread_id.slice(0, 16);
  existing.created_at ||= created_at;
  const newer = updated_at && (!existing.updated_at || updated_at >= existing.updated_at);
  if (newer) existing.updated_at = updated_at;
  existing.last_message_preview = hook ? existing.last_message_preview || last_message_preview
    : last_message_preview || existing.last_message_preview;
  if ((!hook && newer) || !existing.status || existing.status === "unknown") {
    existing.status = chat_status(status);
    existing.status_confidence = "medium";
  }
  existing.source = "mixed";
}

export class ProjectChatCatalog {
  readonly state_reader: CodexStateReader;
  readonly hook_history: HookHistoryReader;
  readonly kb_history: KbHistoryReader;
  projects = new Map<string, Project>();
  project_aliases = new Map<string, Project>();
  projects_by_path_key = new Map<string, Project>();
  chats = new Map<string, Chat>();
  private state_rows_by_thread = new Map<string, CodexThreadRow>();
  private refreshed = false;
  private loaded_bindings: ServerConfig["bound_projects"] = null;

  constructor(readonly config: ServerConfig, readonly storage: McpStorage) {
    this.state_reader = new CodexStateReader(config.codex_state_db);
    this.hook_history = new HookHistoryReader(config, storage);
    this.kb_history = new KbHistoryReader(config);
  }

  get has_refreshed(): boolean {
    return this.refreshed && this.loaded_bindings === this.config.bound_projects;
  }

  // Use only when a recorded target or journal can stand on its own.
  try_refresh(): boolean {
    try {
      this.refresh();
      return true;
    } catch (error) {
      if (!history_unavailable(error)) throw error;
      return false;
    }
  }

  refresh(): void {
    if (this.config.bound_projects !== null) {
      // Fixed execution catalogs never inherit ambient aliases, projects or chats.
      this.set_projects(this.load_cached_projects());
      this.project_aliases.clear();
      this.chats.clear();
      this.state_rows_by_thread.clear();
      this.loaded_bindings = this.config.bound_projects;
      this.refreshed = true;
      return;
    }
    const projects = new Map<string, Project>();
    const chats = new Map<string, Chat>();
    const by_path = new Map<string, Project>();
    const add = (project: Project) => {
      const existing = by_path.get(project.normalized_path_key);
      if (!existing) {
        const previous = projects.get(project.project_id);
        if (previous) by_path.delete(previous.normalized_path_key);
        projects.set(project.project_id, project);
        by_path.set(project.normalized_path_key, project);
        return;
      }
      if ((PRIORITY.get(project.source) || 0) > (PRIORITY.get(existing.source) || 0)) {
        existing.name = project.name;
        existing.path = project.path;
        existing.created_at ||= project.created_at;
      }
      if (project.last_activity_at && (!existing.last_activity_at || project.last_activity_at > existing.last_activity_at)) {
        existing.last_activity_at = project.last_activity_at;
      }
      if (existing.source !== project.source) existing.source = "mixed";
    };
    const state = this.state_reader.list_threads();
    const hooks = this.hook_history.list_thread_records();
    const kb = this.kb_history.list_thread_records();
    for (const project of this.projects_from_allowed_roots()) add(project);
    for (const project of this.projects_from_registry()) add(project);
    const allowed = (cwd: string) => is_directory(cwd) && is_allowed_path(cwd, this.config.allowed_roots);
    const rows = new Map<string, CodexThreadRow>();
    for (const row of state) {
      const cwd = canonical_existing_path(row.cwd);
      if (!allowed(cwd)) continue;
      rows.set(row.thread_id, { ...row, cwd });
      add(project_from_path(cwd, "sqlite"));
    }
    // One metadata pass suffices for both the project and chat indexes.
    const files: { path: string; archived: boolean; cwd: string; meta: Payload }[] = [];
    for (const [path, archived] of iter_transcript_files(this.config.sessions_dir, this.config.archived_sessions_dir)) {
      const meta = read_session_meta(path);
      if (!meta) continue;
      const cwd = canonical_existing_path(meta.cwd);
      if (meta.cwd && !allowed(cwd)) continue;
      if (cwd) add(project_from_path(cwd, "transcript_index"));
      if (meta.thread_id) files.push({ path, archived, cwd, meta });
    }
    for (const record of hooks) add(project_from_path(record.project_path, "hook_history", record));
    for (const record of kb) add(project_from_path(record.project_path, "kb_history", record));
    for (const row of rows.values()) {
      const { cwd } = row;
      const preview = row.preview.trim().split(/[\r\n]/, 1)[0].trim();
      chats.set(row.thread_id, new Chat({
        chat_id: row.thread_id, thread_id: row.thread_id, project_id: by_path.get(path_key(cwd))?.project_id ?? null,
        project_path: cwd, title: row.title || Array.from(preview).slice(0, 80).join("") || row.thread_id.slice(0, 16),
        created_at: row.created_at, updated_at: row.updated_at, transcript_path: row.rollout_path || null,
        archived: row.archived, last_message_preview: row.preview || null, status: "idle", status_confidence: "medium",
      }));
    }
    for (const { path, archived, meta, cwd } of files) {
      const thread_id = String(meta.thread_id);
      const existing = chats.get(thread_id);
      if (existing) {
        existing.transcript_path ||= path;
        existing.archived ||= archived;
        existing.source = "mixed";
        continue;
      }
      const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
      if (!stat) continue;
      chats.set(thread_id, new Chat({
        chat_id: thread_id, thread_id, project_id: by_path.get(path_key(cwd))?.project_id ?? null,
        project_path: cwd || null, title: thread_id.slice(0, 16), created_at: meta.created_at,
        updated_at: mtime_iso(stat.mtimeNs), transcript_path: path, archived, source: "transcript_index",
      }));
    }
    for (const record of hooks) merge_history(chats, by_path, record);
    for (const record of kb) merge_history(chats, by_path, record);
    this.projects = projects;
    this.projects_by_path_key = by_path;
    this.chats = chats;
    this.state_rows_by_thread = rows;
    this.loaded_bindings = null;
    this.refreshed = true;
    const updated_at = now_iso();
    this.storage.transaction(() => {
      for (const project of projects.values()) this.storage.upsert_project({ ...project, updated_at });
      for (const chat of chats.values()) this.storage.upsert_chat({ ...chat, updated_at_local: updated_at });
    });
  }

  list_projects(): Project[] {
    if (this.config.bound_projects !== null) this.refresh();
    else this.ensure_refreshed();
    return [...this.projects.values()].sort((a, b) => compare(a.name.toLowerCase(), b.name.toLowerCase()));
  }

  load_cached_projects(): Project[] {
    if (this.config.bound_projects !== null) {
      return Object.keys(this.config.bound_projects).map(id => this.bound_project(id)).filter(p => p !== null);
    }
    const projects: Project[] = [];
    for (const row of this.storage.all(`
      SELECT project_id, name, path, normalized_path_key, created_at, last_activity_at, source
      FROM projects ORDER BY lower(name)`)) {
      const path = canonical_existing_path(row.path);
      if (!path || !is_allowed_path(path, this.config.allowed_roots)) continue;
      const project_id = row.source === "registry" ? String(row.project_id) : project_id_for_path(path);
      const project = new Project({
        project_id, name: String(row.name), path, normalized_path_key: path_key(path), created_at: row.created_at,
        last_activity_at: row.last_activity_at, source: row.source || "",
      });
      projects.push(project);
      if (project_id !== row.project_id) this.project_aliases.set(row.project_id, project);
    }
    return projects;
  }

  load_cached_chats(): void {
    if (this.config.bound_projects !== null || this.chats.size) return;
    for (const row of this.storage.all(`
      SELECT chat_id, thread_id, project_id, project_path, title, transcript_path, created_at, updated_at,
             archived, last_message_preview, status, status_confidence, source FROM chats ORDER BY updated_at DESC`)) {
      if (this.projects.size && !this.projects.has(row.project_id)) continue;
      const path = canonical_existing_path(row.project_path);
      if (row.project_path && !is_allowed_path(path, this.config.allowed_roots)) continue;
      const chat = new Chat({
        ...row, chat_id: String(row.chat_id), thread_id: String(row.thread_id), project_id: row.project_id,
        project_path: path || row.project_path, archived: !!row.archived,
      });
      this.chats.set(chat.chat_id, chat);
    }
  }

  get_project(project_id: string): Project | null {
    this.ensure_refreshed();
    return this.resolve_project_ref(project_id);
  }

  resolve_project_id(ref?: string | null): string | null {
    return ref ? this.get_project(ref)?.project_id ?? null : null;
  }

  history_project_id(path: string): string {
    return this.projects_by_path_key.get(path_key(path))?.project_id ?? project_id_for_path(path);
  }

  list_project_chats(project_id: string, include_archived = false): Chat[] {
    this.ensure_refreshed();
    const id = this.resolve_project_ref(project_id)?.project_id ?? project_id;
    return [...this.chats.values()].filter(chat => chat.project_id === id && (include_archived || !chat.archived))
      .sort((a, b) => compare(b.updated_at || "", a.updated_at || ""));
  }

  get_chat(chat_id: string, project_id?: string | null): Chat | null {
    this.ensure_refreshed();
    const id = project_id && (this.resolve_project_ref(project_id)?.project_id ?? project_id);
    let chat = this.chats.get(chat_id);
    if (!chat) {
      for (const candidate of this.chats.values()) {
        if (candidate.thread_id !== chat_id) continue;
        chat = candidate;
        break;
      }
    }
    return chat && (!id || chat.project_id === id) ? chat : null;
  }

  get_thread_row(thread_id: string): CodexThreadRow | null {
    this.ensure_refreshed();
    return this.state_rows_by_thread.get(thread_id) ?? null;
  }

  locate_transcript(chat: Chat): string | null {
    const path = chat.transcript_path;
    if (this.config.bound_projects !== null) {
      if (path !== TRACKED_TURN_HISTORY_PREFIX + chat.thread_id) return null;
      return this.recorded_project(chat.project_id, chat.project_path) ? path : null;
    }
    if (path && (virtual_history(path) || existsSync(path))) return path;
    const hook = this.hook_history.locate_thread(chat.thread_id);
    if (hook) return hook;
    const kb = this.kb_history.locate_thread_dir(chat.thread_id);
    if (kb && existsSync(kb)) return kb;
    const rollout = this.state_rows_by_thread.get(chat.thread_id)?.rollout_path;
    if (rollout && existsSync(rollout)) return rollout;
    this.refresh();
    const refreshed = this.chats.get(chat.chat_id)?.transcript_path;
    return refreshed && existsSync(refreshed) ? refreshed : null;
  }

  infer_chat_status(chat: Chat, active_window_minutes = 120): StatusEvidence {
    const path = this.locate_transcript(chat);
    if (!path) return [chat.status, "low", ["no transcript found"]];
    if (path.startsWith(HOOK_HISTORY_PREFIX)) {
      return this.hook_history.infer_thread_status(this.hook_history.thread_id_from_uri(path) || chat.thread_id);
    }
    if (path.startsWith(TRACKED_TURN_HISTORY_PREFIX)) return [chat.status, "medium", ["status inferred from tracked_turn journal"]];
    let stat;
    try { stat = statSync(path); }
    catch (error) {
      if (!file_error(error)) throw error;
      return ["unknown", "low", ["transcript stat failed"]];
    }
    const kb = stat.isDirectory();
    const mtime = kb ? Number(this.kb_history.fingerprint(path).max_mtime_ns) / 1e6 : stat.mtimeMs;
    if ((!kb || mtime) && Date.now() - mtime > active_window_minutes * 60_000) {
      return ["idle", "low", [`${kb ? "kb history" : "transcript"} older than active window (${active_window_minutes} minutes)`]];
    }
    return kb ? this.kb_history.infer_thread_status(path) : infer_transcript_tail_status(path);
  }

  private set_projects(projects: Project[]): void {
    this.projects = new Map(projects.map(p => [p.project_id, p]));
    this.projects_by_path_key = new Map(projects.map(p => [p.normalized_path_key, p]));
  }

  private ensure_refreshed(): void {
    if (this.config.bound_projects !== this.loaded_bindings) return this.refresh();
    if (this.refreshed) return;
    const projects = this.load_cached_projects();
    if (!projects.length) return this.refresh();
    this.set_projects(projects);
    this.load_cached_chats();
    this.refreshed = true;
  }

  private bound_project(project_id: string): Project | null {
    const bound = this.config.bound_projects;
    if (!bound || !Object.hasOwn(bound, project_id)) return null;
    const root = bound[project_id];
    // Re-check at each use, including after runtime setup and before dispatch.
    if (!is_directory(root) || normcase(canonical_existing_path(root)) !== normcase(root)) return null;
    const checkout = this.config.local_worktree;
    if (checkout && (checkout.root !== root || !checkout.is_current())) return null;
    return new Project({
      project_id, name: basename(root), path: root, normalized_path_key: path_key(root), source: "registry",
    });
  }

  get_registered_project(project_id: string): Project | null {
    if (this.config.bound_projects !== null) return this.bound_project(project_id);
    return this.projects_from_registry().find(item => item.project_id === project_id) ?? null;
  }

  require_bound_project(project_id?: string | null, cwd?: string | null): Project {
    if (project_id != null && (typeof project_id !== "string" || !project_id)) {
      throw invalid_argument("Expected a nonempty project_id.");
    }
    if (cwd != null && (typeof cwd !== "string" || !is_absolute_path(cwd))) {
      throw invalid_argument("Expected an absolute project cwd.");
    }
    const ref = project_id || cwd;
    if (!ref) throw invalid_argument("A bound project_id or cwd is required.");
    const project = this.resolve_project_ref(ref);
    if (!project) throw project_not_found(ref);
    if (cwd != null && normcase(cwd) !== normcase(project.path)) {
      throw invalid_argument("Requested cwd does not match the bound project root.");
    }
    return project;
  }

  recorded_project(project_id?: string | null, cwd?: string | null): Project | null {
    const project = project_id ? this.bound_project(project_id) : null;
    return project && cwd && normcase(cwd) === normcase(project.path) ? project : null;
  }

  require_recorded_project(project_id?: string | null, cwd?: string | null): Project {
    const project = this.recorded_project(project_id, cwd);
    if (!project) throw invalid_argument("The recorded project binding is no longer valid.");
    return project;
  }

  require_bound_thread(thread_id: string, project_id?: string | null, cwd?: string | null): Project {
    if (!thread_id || thread_id.startsWith("pi:")) throw thread_not_found(thread_id);
    const turn = this.storage.get_latest_tracked_turn_for_thread(thread_id);
    // A queued send cannot prove its own ownership. A start or fork without
    // a first turn can still supply the locally recorded project and root.
    const origin = turn || this.storage.get(`
      SELECT project_id, cwd AS project_path FROM codex_operations
      WHERE thread_id = ? AND operation_type IN ('start_chat', 'fork_thread')
      ORDER BY created_at DESC LIMIT 1`, [thread_id]);
    if (!origin) throw thread_not_found(thread_id);
    const project = this.require_recorded_project(origin.project_id, origin.project_path);
    if (project_id != null || cwd != null) {
      const requested = this.require_bound_project(project_id, cwd);
      if (requested.project_id !== project.project_id) throw invalid_argument("The thread belongs to a different project.");
    }
    return project;
  }

  private resolve_project_ref(ref: string, allow_refresh = true): Project | null {
    const bound = this.config.bound_projects;
    if (bound !== null) {
      // Compare exact strings, not resolved paths: no child/.., aliases or symlinks.
      if (!Object.hasOwn(bound, ref) && is_absolute_path(ref)) {
        for (const [id, root] of Object.entries(bound)) {
          if (normcase(ref) === normcase(root)) return this.bound_project(id);
        }
      }
      return this.bound_project(ref);
    }
    ref = ref.trim();
    if (!ref) return null;
    const key = path_key(ref);
    const all = [...this.projects.values()];
    let project = this.projects.get(ref) || this.project_aliases.get(ref) || this.projects_by_path_key.get(key)
      || all.find(item => key && (item.normalized_path_key === key || path_key(item.path) === key));
    if (!project) {
      const folded = ref.toLowerCase();
      for (const match of [
        (item: Project) => item.name === ref,
        (item: Project) => item.name.toLowerCase() === folded,
        (item: Project) => basename(item.path).toLowerCase() === folded,
      ]) {
        const candidates = all.filter(match);
        if (candidates.length > 1) return null;
        if (candidates.length === 1) { project = candidates[0]; break; }
      }
    }
    if (!project) return null;
    if (!allow_refresh || project.source === "registry") return project;
    const path = canonical_existing_path(project.path);
    if (!path || !existsSync(path) || !is_allowed_path(path, this.config.allowed_roots)
      || project.project_id === project_id_for_path(path)) return project;
    const project_key = path_key(path);
    if (!this.try_refresh()) return project;
    const refreshed = this.resolve_project_ref(ref, false) || this.projects_by_path_key.get(project_key);
    if (refreshed) this.project_aliases.set(project.project_id, refreshed);
    return refreshed || project;
  }

  private projects_from_registry(): Project[] {
    let data: unknown;
    try { data = JSON.parse(readFileSync(this.config.projects_registry_path, "utf8").replace(/^\uFEFF/, "")); }
    catch (error) {
      if (error instanceof SyntaxError || file_error(error)) return [];
      throw error;
    }
    if (!Array.isArray(data)) return [];
    const result: Project[] = [];
    for (const item of data) {
      if (!isObject(item) || typeof item.root_path !== "string") continue;
      const root = canonical_existing_path(item.root_path);
      if (!root || !is_allowed_path(root, this.config.allowed_roots)) continue;
      result.push(new Project({
        project_id: String(item.project_id || project_id_for_path(root)), name: String(item.name || basename(root)),
        path: root, created_at: item.created_at ?? null, source: "registry", normalized_path_key: path_key(root),
      }));
    }
    return result;
  }

  private *projects_from_allowed_roots(): Generator<Project> {
    const seen = new Set<string>();
    for (const root of this.config.allowed_roots) {
      if (!is_directory(root)) continue;
      for (const name of readdirSync(root).sort((a, b) => compare(a.toLowerCase(), b.toLowerCase()))) {
        if (name.startsWith(".") || name === "_kb_history") continue;
        const child = join(root, name);
        if (!is_directory(child) || !is_allowed_path(child, this.config.allowed_roots)) continue;
        const key = path_key(child);
        if (seen.has(key)) continue;
        seen.add(key);
        yield project_from_path(child, "disk_scan");
      }
    }
  }
}
