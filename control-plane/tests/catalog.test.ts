import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectChatCatalog } from "../src/catalog.js";
import { project_id_for_path, ServerConfig } from "../src/config.js";
import { CodexMcpError } from "../src/errors.js";
import { McpStorage } from "../src/storage.js";
import { ThreadResolver } from "../src/thread_resolver.js";
import { fixture_directory, windows_short_path } from "./temp_fixture.js";

let root: string;
let projects: string;
let project: string;
let config: ServerConfig;
let storage: McpStorage;
let catalog: ProjectChatCatalog;
let resolver: ThreadResolver;
const now = "2026-01-01T00:00:00+00:00";
beforeEach(() => {
  root = fixture_directory("plane-catalog-");
  projects = join(root, "repositories");
  project = join(projects, "Example");
  mkdirSync(project, { recursive: true });
  config = new ServerConfig({
    allowed_roots: [projects], projects_root: projects, projects_registry_path: join(root, "projects.json"),
    codex_state_db: join(root, "state.sqlite"), sessions_dir: join(root, "sessions"),
    archived_sessions_dir: join(root, "archive"), kb_history_projects_root: join(root, "kb"),
  });
  storage = new McpStorage(":memory:");
  catalog = new ProjectChatCatalog(config, storage);
  resolver = new ThreadResolver({ catalog, storage });
});
afterEach(() => {
  storage.close();
  rmSync(root, { recursive: true, force: true });
});

function rollout(id: string, cwd: string, archived = false): string {
  const dir = archived ? config.archived_sessions_dir : config.sessions_dir;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "rollout-" + id + ".jsonl");
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id, cwd, timestamp: now } }) + "\n" +
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }));
  return path;
}

it("combines allowed state rows, rollouts and archived flags without touching external projects", () => {
  expect(project_id_for_path("project-id-fixture")).toBe("46f17e9a-a69a-5eef-bd8c-75d624d22904");
  const path = rollout("visible", project);
  rollout("old", project, true);
  rollout("foreign", root);
  const db = new DatabaseSync(config.codex_state_db);
  db.exec(`CREATE TABLE threads(id, rollout_path, cwd, title, preview, created_at_ms, updated_at_ms,
         archived, source, thread_source, model, reasoning_effort, sandbox_policy, approval_mode)`);
  const add = db.prepare(`INSERT INTO threads VALUES(?, '', ?, 'UI title', 'preview', 1770000000000, 1770000100000,
    0, 'vscode', 'user', 'test', 'medium', '{}', 'never')`);
  add.run("visible", project);
  add.run("outside", root);
  db.close();
  expect(catalog.list_projects()).toMatchObject([{ name: "Example", path: project, source: "mixed" }]);
  const chats = catalog.list_project_chats("Example");
  expect(chats).toMatchObject([{ chat_id: "visible", title: "UI title", source: "mixed", last_message_preview: "preview" }]);
  expect(catalog.list_project_chats(project, true)).toHaveLength(2);
  expect(catalog.get_thread_row("visible")).toMatchObject({ approval_mode: "never", sandbox_policy: {} });
  expect(catalog.get_thread_row("outside")).toBeNull();
  expect(catalog.get_chat("foreign")).toBeNull();
  expect(catalog.locate_transcript(chats[0])).toBe(path);
  utimesSync(path, 100, 100);
  expect(catalog.infer_chat_status(chats[0])).toEqual(["idle", "low", ["transcript older than active window (120 minutes)"]]);
  const cached = new ProjectChatCatalog(config, storage);
  const refresh = vi.spyOn(cached, "refresh");
  expect(cached.get_chat("visible", "example")).toEqual(chats[0]);
  expect(cached.list_project_chats(project)).toEqual(chats);
  expect(refresh).not.toHaveBeenCalled();
  storage.run("UPDATE chats SET thread_id = 'alternate' WHERE chat_id = 'visible'");
  const reloaded = new ProjectChatCatalog(config, storage);
  expect(reloaded.get_chat("alternate", "example")?.chat_id).toBe("visible");
  expect(reloaded.get_chat("alternate", "foreign")).toBeNull();
});

it("filters stale cache rows and resolves old project IDs, names and canonical paths", () => {
  for (const [id, path] of [["old", project], ["foreign", root]]) {
    storage.upsert_project({ project_id: id, path, name: "Example", normalized_path_key: path, source: "cache", updated_at: now });
  }
  const expected = project_id_for_path(project);
  expect(catalog.load_cached_projects().map(p => p.project_id)).toEqual([expected]);
  for (const ref of [project, "Example", "EXAMPLE", "old", expected]) expect(catalog.get_project(ref)?.project_id).toBe(expected);
  expect(catalog.get_project("foreign")).toBeNull();
  expect(catalog.get_registered_project(expected)).toBeNull();
});

it("distinguishes unresolvable project paths from absent ones in rollouts and the cache", () => {
  const file = join(project, "file");
  writeFileSync(file, "");
  rollout("bad", join(file, "child"));
  rollout("file", file);
  rollout("pathless", "");
  rollout("cached", project);
  catalog.refresh();
  expect(catalog.get_chat("bad")).toBeNull();
  expect(catalog.get_chat("file")).toBeNull();
  expect(catalog.get_chat("pathless")?.project_path).toBeNull();
  expect(catalog.get_chat("cached")).not.toBeNull();
  storage.run("UPDATE chats SET project_path = ? WHERE chat_id = 'cached'", [join(file, "child")]);
  const cached = new ProjectChatCatalog(config, storage);
  expect(cached.get_chat("bad")).toBeNull();
  expect(cached.get_chat("cached")).toBeNull();
});

it("uses the current registry for native execution and rejects ambiguous names", () => {
  const nested = join(project, "nested");
  const other = join(project, "other");
  mkdirSync(nested);
  mkdirSync(other);
  writeFileSync(config.projects_registry_path, "\ufeff" + JSON.stringify([
    { root_path: nested, project_id: "reg", name: "Duplicate" },
    { root_path: other, project_id: "second", name: "Duplicate" },
    { root_path: root, project_id: "foreign" },
  ]));
  expect(catalog.get_project("reg")?.path).toBe(nested);
  expect(catalog.get_project("DUPLICATE")).toBeNull();
  expect(catalog.get_project("nested")?.project_id).toBe("reg");
  expect(catalog.get_registered_project("reg")?.path).toBe(nested);
  expect(catalog.get_registered_project("foreign")).toBeNull();
  writeFileSync(config.projects_registry_path, "[]");
  expect(catalog.get_registered_project("reg")).toBeNull();
});

it("merges hook and KB records without replacing virtual hook transcripts", () => {
  storage.upsert_hook_thread({ thread_id: "th", project_path: project, title: "Hook title", updated_at: now });
  storage.upsert_hook_turn({ thread_id: "th", turn_id: "turn", status: "completed", updated_at: now });
  const dir = join(config.kb_history_projects_root, "key", "threads", "th");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "turn.json"), JSON.stringify({
    ids: { thread_id: "th", turn_id: "turn" }, project: { cwd: project }, status: "running",
    timestamps: { updated_at_utc: "2026-02-01T00:00:00Z" }, messages: [{ role: "user", text: "newer" }],
  }));
  const chat = catalog.get_chat("th")!;
  expect(chat).toMatchObject({ source: "mixed", title: "Hook title", status: "running",
    transcript_path: "hook_history:th", last_message_preview: "newer" });
  expect(catalog.infer_chat_status(chat)).toEqual(["idle", "medium", ["hook latest turn turn status is completed"]]);
});

it("rechecks exact grants at lookup, rejects ambient aliases and excludes replaced roots", () => {
  rollout("th", project);
  catalog.refresh();
  expect(catalog.chats.size).toBe(1);
  const ambient = catalog.get_chat("th")!;
  const second = join(projects, "second");
  mkdirSync(second);
  config.bind_projects({ first: project, "pi-override": second });
  expect(catalog.get_chat("th")).toBeNull();
  expect(catalog.locate_transcript(ambient)).toBeNull();
  expect(catalog.list_projects().map(p => p.project_id)).toEqual(["first", "pi-override"]);
  expect(catalog.chats.size).toBe(0);
  expect(catalog.require_bound_project(project, project).project_id).toBe("first");
  expect(catalog.require_bound_project(null, project).project_id).toBe("first");
  expect(catalog.require_bound_project("first").path).toBe(project);
  for (const id of ["Example", "first ", "second", "__proto__", project + sep + "child" + sep + "..", projects]) {
    expect(catalog.get_project(id)).toBeNull();
    expect(() => catalog.require_bound_project(id)).toThrow();
  }
  expect(() => catalog.require_bound_project("first", second)).toThrow("does not match");
  expect(() => catalog.require_bound_project("first", "relative")).toThrow("absolute");
  expect(() => catalog.require_bound_project()).toThrow("required");
  expect(() => catalog.require_recorded_project(project, project)).toThrow("no longer valid");
  renameSync(project, join(root, "removed"));
  symlinkSync(second, project, "junction");
  expect(catalog.get_registered_project("first")).toBeNull();
  expect(catalog.get_project(project)).toBeNull();
  config.bind_projects({});
  expect(catalog.list_projects()).toEqual([]);
});

it("does not accept a junction or symlink as an alternative route to a grant", () => {
  const alias = join(root, "alternate");
  symlinkSync(projects, alias, "junction");
  const via_alias = join(alias, "Example");
  expect(realpathSync.native(via_alias)).toBe(project);
  config.bind_projects({ first: project });
  expect(catalog.get_project(via_alias)).toBeNull();
  expect(() => catalog.require_bound_project("first", via_alias)).toThrow("does not match");
  expect(catalog.recorded_project("first", via_alias)).toBeNull();
});

it("does not transfer a grant to a new directory at the same path", () => {
  config.bind_projects({ first: project });
  renameSync(project, join(root, "removed"));
  mkdirSync(project);
  expect(catalog.get_project("first")).toBeNull();
  expect(catalog.recorded_project("first", project)).toBeNull();
  expect(catalog.list_projects()).toEqual([]);
});

it.runIf(process.platform === "win32")("matches genuine Windows short and long project roots across receipts", () => {
  const short = windows_short_path(project);
  expect(short).toMatch(/~\d/);
  expect(short.toLowerCase()).not.toBe(project.toLowerCase());
  expect(realpathSync.native(short)).toBe(project);
  expect(project_id_for_path(short)).toBe(project_id_for_path(project));
  config.bind_projects({ first: project });
  expect(catalog.require_bound_project(null, short).project_id).toBe("first");
  expect(catalog.require_bound_project("first", short).path).toBe(project);
  expect(catalog.require_recorded_project("first", short).path).toBe(project);
  expect(() => config.bind_projects({ first: project, second: short })).toThrow("duplicate");
  config.bind_projects({ first: short });
  expect(catalog.require_recorded_project("first", project).path).toBe(project);
  expect(catalog.recorded_project("first", short + sep + "child" + sep + "..")).toBeNull();
  config.bind_projects({ [short]: project });
  expect(catalog.require_bound_project(short, project).path).toBe(project);
});

it("accepts only recorded starts, forks and owned turns, not queued sends or reassigned targets", () => {
  const second = join(projects, "second");
  mkdirSync(second);
  config.bind_projects({ first: project, second });
  for (const type of ["start_chat", "fork_thread", "send_message"]) {
    expect(storage.create_operation({ operation_id: type, operation_type: type, thread_id: type,
      project_id: "first", cwd: project, status: "queued", phase: "queued", request_json: "{}", created_at: now, updated_at: now })).toBe(true);
  }
  for (const id of ["start_chat", "fork_thread"]) {
    expect(catalog.require_bound_thread(id).project_id).toBe("first");
    expect(() => catalog.require_bound_thread(id, "second")).toThrow("different project");
  }
  for (const id of ["send_message", "unknown", "pi:1"]) {
    expect(() => catalog.require_bound_thread(id, "first")).toThrow(expect.objectContaining({ code: "CODEX_THREAD_NOT_FOUND" }));
  }
  storage.upsert_tracked_turn({ thread_id: "fresh", turn_id: "turn", status: "running", project_id: "first", project_path: project });
  expect(catalog.require_bound_thread("fresh", project, project).project_id).toBe("first");
  expect(resolver.resolve("fresh", "second")).toBeNull();
  const resolution = resolver.resolve("fresh", "first")!;
  expect(resolution.source).toBe("tracked_turn");
  expect(resolution.chat).toMatchObject({ chat_id: "fresh", thread_id: "fresh", project_id: "first", project_path: project });
  expect(catalog.infer_chat_status(resolution.chat)).toEqual(["running", "medium", ["status inferred from tracked_turn journal"]]);
  config.bind_projects({ first: second });
  expect(() => catalog.require_bound_thread("fresh")).toThrow("no longer valid");
  expect(resolver.resolve("fresh")).toBeNull();
});

it("does not relabel journal or hook records with an unrelated requested project", () => {
  const other = join(projects, "Other");
  mkdirSync(other);
  catalog.refresh();
  const project_id = project_id_for_path(project);
  storage.upsert_tracked_turn({ turn_id: "turn", thread_id: "fresh", project_id, project_path: project, status: "running" });
  storage.upsert_hook_thread({ thread_id: "hook", project_path: project });
  for (const thread of ["fresh", "hook"]) {
    expect(resolver.resolve(thread, project_id_for_path(other), { refresh_catalog: false })).toBeNull();
    expect(resolver.resolve(thread, project_id, { refresh_catalog: false })?.chat.project_id).toBe(project_id);
  }
});

it("falls back to the local journal for unavailable history, not resolver bugs", () => {
  catalog.refresh();
  storage.upsert_tracked_turn({ turn_id: "turn", thread_id: "fresh", project_path: project, status: "running" });
  const refresh = vi.spyOn(catalog, "refresh");
  refresh.mockImplementationOnce(() => { throw new CodexMcpError("CODEX_INTERNAL_STATE_READ_ERROR", "unavailable"); });
  expect(resolver.resolve("fresh")?.source).toBe("tracked_turn");
  refresh.mockImplementationOnce(() => { throw new TypeError("broken projection"); });
  expect(() => resolver.resolve("fresh")).toThrow("broken projection");
});

it("resolves new threads through refresh or local journal before hook/KB history", () => {
  catalog.refresh();
  rollout("added", project);
  expect(resolver.resolve("added", null, { refresh_catalog: false })).toBeNull();
  expect(resolver.resolve("added")?.source).toBe("catalog_refresh");
  expect(resolver.resolve("added")?.source).toBe("catalog");
  expect(resolver.resolve("  ")).toBeNull();
  storage.upsert_hook_thread({ thread_id: "fresh", project_path: project, title: "Hook" });
  expect(resolver.resolve("fresh", null, { refresh_catalog: false })?.source).toBe("hook_history");
  storage.upsert_tracked_turn({ turn_id: "turn", thread_id: "fresh", project_path: project, status: "running" });
  expect(resolver.resolve("fresh", null, { refresh_catalog: false })?.source).toBe("tracked_turn");
  config.bind_projects({});
  catalog.refresh();
  expect(resolver.resolve("fresh")).toBeNull();
  expect(resolver.resolve("added")).toBeNull();
});
