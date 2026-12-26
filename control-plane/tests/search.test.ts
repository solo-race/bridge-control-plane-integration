import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectChatCatalog, project_id_for_path } from "../src/catalog.js";
import { ServerConfig } from "../src/config.js";
import { build_fts_query, SearchIndex } from "../src/search.js";
import { McpStorage } from "../src/storage.js";

let root: string;
let project: string;
let other: string;
let config: ServerConfig;
let storage: McpStorage;
let catalog: ProjectChatCatalog;
let index: SearchIndex;
const refresh = { include_archived: true, time_budget_seconds: 8 };
const search = {
  match_mode: "auto", project_id: null, include_archived: false, offset: 0, limit: 10,
  include_snippets: true, snippets_per_chat: 2, snippet_max_chars: 80,
};
const now = "2026-01-01T00:00:00+00:00";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plane-search-"));
  project = join(root, "repositories", "A");
  other = join(root, "repositories", "B");
  mkdirSync(project, { recursive: true });
  mkdirSync(other);
  config = new ServerConfig({
    allowed_roots: [project, other], projects_root: join(root, "repositories"), projects_registry_path: join(root, "projects.json"),
    codex_state_db: join(root, "state_5.sqlite"), sessions_dir: join(root, "sessions"),
    archived_sessions_dir: join(root, "archive"), kb_history_projects_root: join(root, "kb"),
  });
  storage = new McpStorage(":memory:");
  catalog = new ProjectChatCatalog(config, storage);
  index = new SearchIndex(config, storage, catalog);
});
afterEach(() => {
  storage.close();
  rmSync(root, { recursive: true, force: true });
});

function write_chat(id: string, messages: string[], cwd = project, archived = false): string {
  const dir = archived ? config.archived_sessions_dir : config.sessions_dir;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "rollout-" + id + ".jsonl");
  writeFileSync(path, [
    { type: "session_meta", payload: { id, cwd, timestamp: now } },
    ...messages.map((message, i) => ({ type: "event_msg", payload: { type: i ? "agent_message" : "user_message", message } })),
    { type: "response_item", payload: { type: "function_call", arguments: "hidden operational record" } },
  ].map(item => JSON.stringify(item)).join("\n"));
  return path;
}

it("normalizes Unicode queries, quotes operators, and handles punctuation-only or missing terms", () => {
  expect(build_fts_query(' "точная   фраза" ', "auto")).toMatchObject({
    match_mode: "phrase", terms: ["точная", "фраза"], fts_query: '"точная фраза"', phrase: "точная фраза",
  });
  expect(build_fts_query("alpha beta!", "all_terms").fts_query).toBe('"alpha" "beta"');
  expect(build_fts_query("alpha beta", "any_term").fts_query).toBe('"alpha" OR "beta"');
  expect(build_fts_query("!!!", "auto").fts_query).toBe('"__codex_mcp_no_terms__"');
  expect(build_fts_query('A "B" OR C', "phrase").fts_query).toBe('"A ""B"" OR C"');
  expect(build_fts_query("Σίσυφος Straße", "unknown").terms).toEqual(["σίσυφοσ", "strasse"]);
  expect(() => build_fts_query(" \t", "auto")).toThrow("query is empty");
});

it("groups by chat, scores title matches, scopes projects, and omits tool records and archived chats", () => {
  write_chat("alpha-beta", ["ordinary request"]);
  write_chat("message", ["alpha beta in logs", "alpha beta was found"]);
  write_chat("archived", ["alpha beta archived"], other, true);
  expect(index.refresh(refresh).to_tool()).toEqual({
    refreshed: true, indexed_files: 3, skipped_unchanged_files: 0, pending_files: 0, time_budget_exhausted: false,
  });
  const [, total, hits] = index.search("alpha beta", search);
  expect(total).toBe(2);
  expect(hits).toMatchObject([
    { rank: 1, chat_id: "alpha-beta", matched_fields: ["title"], match_count: 2 },
    { rank: 2, chat_id: "message", matched_fields: ["message"], match_count: 2, snippets: [
      { role: "user", text: "alpha beta in logs", source_line_start: 2 },
      { role: "assistant", text: "alpha beta was found", source_line_start: 3 },
    ] },
  ]);
  expect(index.search("alpha beta", { ...search, include_archived: true })[1]).toBe(3);
  expect(index.search("alpha beta", { ...search, include_archived: true, project_id: project_id_for_path(other) })[2])
    .toMatchObject([{ rank: 1, archived: true, chat_id: "archived" }]);
  expect(index.search("hidden operational record", search)[1]).toBe(0);
  expect(index.search("alpha beta", { ...search, offset: 1, limit: 1, include_snippets: false })[2])
    .toMatchObject([{ rank: 2, snippets: [] }]);
  config.bind_projects({ A: project });
  expect(index.search("alpha beta", search)[1]).toBe(0);
  expect(index.refresh(refresh).indexed_files).toBe(0);
});

it("invalidates replaced transcripts without leaving stale match rows, while reusing unrelated checkpoints", () => {
  for (let i = 0; i < 12; i++) write_chat("chat-" + i, ["needle before " + i]);
  expect(index.refresh(refresh).indexed_files).toBe(12);
  const [, total, page] = index.search("needle before", search);
  expect(total).toBe(12);
  expect(page).toHaveLength(10);
  const path = write_chat("chat-0", ["needle after replacement"]);
  expect(index.refresh(refresh)).toMatchObject({ indexed_files: 1, skipped_unchanged_files: 11 });
  expect(storage.get("SELECT mtime_ns FROM chat_search_transcripts WHERE transcript_path=?", [path])?.mtime_ns)
    .toBe(statSync(path, { bigint: true }).mtimeNs);
  expect(index.search("needle before", search)[1]).toBe(11);
  expect(index.search("needle after", search)[2]).toMatchObject([{ thread_id: "chat-0", match_count: 1 }]);
  expect(storage.get("SELECT count(*) AS n FROM chat_search_fts")?.n).toBe(24);
  expect(storage.get("SELECT count(*) AS n FROM chat_search_docs")?.n).toBe(24);
});

it("reindexes an unchanged rollout when Codex later records or changes its project", () => {
  const path = write_chat("orphan", ["searchable needle"], "");
  expect(index.refresh(refresh).indexed_files).toBe(1);
  expect(index.search("needle", search)[2]).toMatchObject([{ project_id: null, match_count: 1 }]);
  expect(index.refresh(refresh).skipped_unchanged_files).toBe(1);

  const state = new DatabaseSync(config.codex_state_db);
  try {
    state.exec(`CREATE TABLE threads(id PRIMARY KEY, rollout_path, cwd, title, preview, created_at_ms, updated_at_ms,
      archived, source, thread_source, model, reasoning_effort, sandbox_policy, approval_mode)`);
    for (const [current, excluded] of [[project, other], [other, project]]) {
      state.prepare("INSERT OR REPLACE INTO threads(id, rollout_path, cwd) VALUES('orphan', ?, ?)").run(path, current);
      const status = index.refresh(refresh);
      const project_id = project_id_for_path(current);
      expect(index.search("needle", search)[2]).toMatchObject([{ project_id, match_count: 1 }]);
      expect(index.search("needle", { ...search, project_id })[1]).toBe(1);
      expect(index.search("needle", { ...search, project_id: project_id_for_path(excluded) })[1]).toBe(0);
      expect(status.indexed_files).toBe(1);
      expect(index.refresh(refresh).skipped_unchanged_files).toBe(1);
      expect(storage.all("SELECT project_id FROM chat_search_docs WHERE doc_type='message'")).toEqual([{ project_id }]);
    }
  } finally {
    state.close();
  }
});

it("checks the cache without forcing discovery under tight budgets", () => {
  write_chat("test", ["needle"]);
  const spy = vi.spyOn(catalog, "refresh");
  expect(index.refresh({ ...refresh, time_budget_seconds: 1 })).toMatchObject({
    indexed_files: 0, pending_files: 1, time_budget_exhausted: true,
  });
  expect(spy).not.toHaveBeenCalled();
  catalog.refresh();
  const other_index = new SearchIndex(config, storage, new ProjectChatCatalog(config, storage));
  expect(other_index.refresh({ ...refresh, time_budget_seconds: 1 })).toMatchObject({
    indexed_files: 1, pending_files: 0, time_budget_exhausted: false,
  });
  expect(other_index.search("needle", search)[1]).toBe(1);
});

it("indexes virtual hook rows and KB directories and chunks long Unicode messages without splitting characters", () => {
  storage.upsert_hook_thread({ thread_id: "hook", project_path: project, updated_at: now });
  storage.record_hook_message({ thread_id: "hook", turn_id: "t", role: "assistant", text: "👋".repeat(12_000) + "needle",
    created_at: now, message_id: "message", event_hash: "event", text_kind: "text" });
  const dir = join(config.kb_history_projects_root, "key", "threads", "kb");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "turn.json"), JSON.stringify({
    ids: { thread_id: "kb", turn_id: "turn" }, project: { cwd: project }, status: "done",
    timestamps: { updated_at_utc: now }, messages: [{ role: "user", text: "needle" + "👋".repeat(100) }],
  }));
  expect(index.refresh(refresh)).toMatchObject({ indexed_files: 2 });
  expect(index.refresh(refresh)).toMatchObject({ indexed_files: 0, skipped_unchanged_files: 2 });
  const [, total, hits] = index.search("needle", search);
  expect(total).toBe(2);
  expect(hits.find(hit => hit.chat_id === "hook")?.snippets).toMatchObject([{ role: "assistant", text: "needle" }]);
  expect(hits.find(hit => hit.chat_id === "kb")?.snippets[0].text).toBe("needle" + "👋".repeat(71) + "...");
});
