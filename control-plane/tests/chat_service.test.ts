import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectChatCatalog } from "../src/catalog.js";
import { ChatService } from "../src/chat_service.js";
import type { Payload } from "../src/common.js";
import { project_id_for_path, ServerConfig } from "../src/config.js";
import { PendingInteractionManager, TOOL_USER_INPUT_METHOD } from "../src/pending_interactions.js";
import { McpStorage } from "../src/storage.js";
import { ThreadResolver } from "../src/thread_resolver.js";

let root: string;
let project: string;
let config: ServerConfig;
let storage: McpStorage;
let catalog: ProjectChatCatalog;
let service: ChatService;
const timestamp = "2026-01-01T00:00:00Z";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plane-chat-"));
  const projects = join(root, "projects");
  project = join(projects, "Project");
  mkdirSync(project, { recursive: true });
  config = new ServerConfig({
    allowed_roots: [projects], projects_root: projects, projects_registry_path: join(root, "projects.json"),
    codex_state_db: join(root, "state.sqlite"), sessions_dir: join(root, "sessions"),
    archived_sessions_dir: join(root, "archive"), kb_history_projects_root: join(root, "kb"),
    deepseek_env_path: join(root, ".env"), deepseek_summary_enabled: false,
  });
  storage = new McpStorage(":memory:");
  catalog = new ProjectChatCatalog(config, storage);
  service = new ChatService({ config, catalog, storage, thread_resolver: new ThreadResolver({ catalog, storage }) });
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("unexpected fetch"); }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  storage.close();
  rmSync(root, { recursive: true, force: true });
});

function turn(turn_id: string, request: string, answer: string) {
  return [
    { type: "turn_context", payload: { turn_id } },
    { type: "response_item", payload: { type: "message", role: "user", content: request } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: answer } },
    { type: "event_msg", payload: { type: "task_complete", turn_id } },
  ];
}

function rollout(id: string, archived = false) {
  const dir = archived ? config.archived_sessions_dir : config.sessions_dir;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "rollout-" + id + ".jsonl");
  const rows = [{ type: "session_meta", payload: { id, cwd: project } },
    ...turn(id + "-1", "old user", "old assistant"), ...turn(id + "-2", "new user", "new assistant")];
  writeFileSync(path, rows.map((row, i) => JSON.stringify({ ...row, timestamp: "2026-01-01T00:00:0" + i + "Z" })).join("\n") + "\n");
  return path;
}

it("lists projects compactly by default, honors scoped refresh, aliases, paging and archive filters", () => {
  rollout("thread");
  rollout("archived", true);
  const initial = service.codex_list_projects();
  const id = project_id_for_path(project);
  expect(initial).toMatchObject({
    totalCount: 1, projects: [{ name: "Project", project_id: id, projectId: id }], compact: true,
    cacheState: { source: "catalog_refresh", hit: false, timeBudgetSeconds: 5 }, budget: { deepseek_calls: 0 },
  });
  expect(initial.projects[0]).not.toHaveProperty("path");
  const refresh = vi.spyOn(catalog, "refresh");
  const cached = service.codex_list_projects({ roots: [project], refresh: true });
  expect(cached.cacheState).toMatchObject({ hit: true, refreshSkippedReason: "scoped_compact_refresh_uses_cache" });
  expect(refresh).not.toHaveBeenCalled();
  expect(service.codex_list_projects({ roots: [join(root, "other")] }).projects).toEqual([]);
  expect(service.codex_list_projects({ roots: [join(project, "bad\0path")] }).projects).toEqual([]);
  expect(service.codex_list_projects({ include_private_details: true }).projects[0]).toMatchObject({ path: project });
  expect(service.codex_list_project_chats({ project_id: "Project" })).toMatchObject({
    requestedProjectId: "Project", projectId: id, chats: [{ thread_id: "thread", last_message_preview: null }], next_cursor: null,
  });
  const first = service.codex_list_project_chats({ project_id: id, include_archived: true, limit: 1 });
  const second = service.codex_list_project_chats({ project_id: id, include_archived: true, limit: 1, cursor: first.next_cursor });
  expect(first.next_cursor).toBe("1");
  expect(second.next_cursor).toBeNull();
  expect(first.chats[0].thread_id).not.toBe(second.chats[0].thread_id);
  expect(() => service.codex_list_project_chats({ project_id: "absent" })).toThrow(/not found/);
});

it("searches FTS by project with archive filters, cache-only mode, and a bounded global refresh", () => {
  rollout("thread");
  rollout("archived", true);
  const query = "new assistant";
  const result = service.codex_search_chats({ query, project_id: "Project" });
  expect(result).toMatchObject({
    results: [{ thread_id: "thread", matched_fields: ["message"] }], total_results: 1,
    match_mode: "all_terms", source: "chat_search_fts_index", index_status: { refreshed: true },
  });
  expect(result.results[0].snippets).toHaveLength(1);
  const all = service.codex_search_chats({ query, include_archived: true, limit: 1 });
  expect(all).toMatchObject({ total_results: 2, next_cursor: "1", returned_count: 1 });
  expect(all.results[0].snippets).toEqual([]);
  expect(service.codex_search_chats({ query, refresh_index: false })).toMatchObject({
    index_status: { refreshed: false, time_budget_exhausted: false }, nextRecommendedAction: "none", total_results: 1,
  });
  expect(service.codex_search_chats({ query, index_time_budget_seconds: 1 })).toMatchObject({
    index_status: { refreshed: false, time_budget_exhausted: true }, nextRecommendedAction: "retry_without_refresh_or_increase_budget",
  });
  expect(() => service.codex_search_chats({ query: "🌊".repeat(1001) })).toThrow("at most 1000");
});

it("shows pending input as active and applies status filters and evidence options", () => {
  rollout("thread");
  expect(service.codex_list_active_chats({}).active_chats).toEqual([]);
  const manager = new PendingInteractionManager(storage);
  const request = manager.create({
    method: TOOL_USER_INPUT_METHOD, app_server_request_id: 1, process_generation: 1, timeout_seconds: 60,
    params: { threadId: "thread", turnId: "thread-2", questions: [{ id: "q", question: "Continue?" }] },
  });
  expect(service.codex_list_active_chats({ project_id: "Project" }).active_chats).toMatchObject([{
    thread_id: "thread", status: "waiting_for_user_input", confidence: "high", evidence: [], evidence_available: true,
    pending_question: { interactionId: request.interactionId, prompt: "Continue?" }, pending_approval: null,
  }]);
  expect(service.codex_list_active_chats({ include_evidence: true }).active_chats[0].evidence.length).toBeGreaterThan(0);
  expect(service.codex_list_active_chats({ include_waiting_for_user: false }).active_chats).toEqual([]);
});

it("serves lightweight status, raw tail and plan metadata with persisted budgets and no API calls", async () => {
  rollout("thread");
  const chat_id = "thread";
  storage.upsert_tracked_plan_item({
    item_id: "p", turn_id: "thread-2", thread_id: chat_id, status: "completed", text: "chat plan",
    created_at: timestamp, updated_at: timestamp, completed_at: timestamp, sequence: 1, payload_json: "{}",
  });
  storage.upsert_tracked_plan_item({
    item_id: "older", turn_id: "thread-2", thread_id: chat_id, status: "completed", text: "earlier plan",
    created_at: timestamp, updated_at: timestamp, completed_at: "2025-12-31T23:59:59Z", sequence: 2, payload_json: "{}",
  });
  storage.upsert_tracked_plan_item({
    item_id: "preview", turn_id: "thread-3", thread_id: chat_id, status: "in_progress", text: "latest preview",
    created_at: timestamp, updated_at: timestamp, sequence: 1, payload_json: "{}",
  });
  const status = service.codex_get_chat_status({ chat_id });
  expect(status).toMatchObject({
    latest_turn: { turn_id: "thread-2", status: "completed" }, last_user_preview: "new user",
    last_assistant_preview: "new assistant", transcript: { messages: 4, turns: 2, source: "transcript" },
  });
  expect(status).not.toHaveProperty("history_summary");
  expect(status).not.toHaveProperty("messages");
  const chat = await service.codex_get_chat({ chat_id, range: { mode: "all" } });
  expect(chat).toMatchObject({
    plans: [{ itemId: "p" }, { itemId: "older" }, { itemId: "preview" }],
    latestPlan: { markdown: "chat plan" }, history_summary: { status: "skipped_small_history", messages_summarized: 2 },
    messages: [{ text: "new user", items: [], items_available: true }, { text: "new assistant", items: [], items_available: true }],
    budget: { tool_name: "codex_get_chat", deepseek_calls: 0 },
  });
  expect(storage.all("SELECT tool_name FROM budget_audit WHERE thread_id='thread' ORDER BY id").map(row => row.tool_name))
    .toEqual(["codex_get_chat_status", "codex_get_chat"]);
  expect(service.refresh_thread_tracking_from_transcript(chat_id)).toMatchObject({ turnsImported: 2, messagesImported: 4 });
  expect(service.refresh_thread_tracking_from_transcript("missing")).toMatchObject({ imported: false, reason: "chat_not_found" });
  expect(fetch).not.toHaveBeenCalled();
});

it("supports tail expansion, caps, markdown, compact output, and best-effort budget auditing", async () => {
  rollout("thread");
  const chat_id = "thread";
  const markdown = await service.codex_get_chat({ chat_id, format: "markdown", range: { limit: 1 } });
  expect(markdown.markdown).toContain("### user (thread-2)\n\nnew user");
  expect(markdown.markdown).toContain("expanded back to the previous user message.");
  expect(markdown.messages).toBeUndefined();
  const compact = await service.codex_get_chat({ chat_id, format: "compact", tail_max_messages: 1 });
  expect(compact).toMatchObject({ tail_truncated: true, tail_omitted_messages: 1, messages: [{ text: "new assistant" }] });
  expect(compact.messages[0]).not.toHaveProperty("metadata");
  vi.spyOn(storage, "record_budget_audit").mockImplementation(() => { throw new Error("DB busy"); });
  const full = await service.codex_get_chat({ chat_id, include_items: true, include_metadata: false });
  expect(full.messages[0].items.length).toBeGreaterThan(0);
  expect(full.messages[0].metadata).toEqual({});
  await expect(service.codex_get_chat({ chat_id: "absent" })).rejects.toMatchObject({ code: "CODEX_THREAD_NOT_FOUND" });
  await expect(service.codex_get_chat({ chat_id, tail_max_messages: 0 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("caches successful summaries with exact nanoseconds, rolls forward on append, and honors force refresh", async () => {
  const path = rollout("thread");
  const chat_id = "thread";
  config.deepseek_summary_enabled = true;
  config.deepseek_small_history_message_limit = config.deepseek_small_history_chars = 0;
  vi.stubEnv("DEEPSEEK_API_KEY", "fixture-key");
  vi.stubEnv("DEEPSEEK_BASE_URL", "https://example.invalid");
  const prompts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    prompts.push(body.messages[1].content);
    return Response.json({ choices: [{ message: { content: "summary #" + prompts.length } }] });
  }));
  const first = await service.codex_get_chat({ chat_id });
  expect(first.history_summary).not.toHaveProperty("chunks");
  storage.run("UPDATE summary_cache SET summary_json = json_set(summary_json, '$.chunks', 1) WHERE cache_key = ?",
    [first.history_summary.cache_key]);
  const second = await service.codex_get_chat({ chat_id });
  expect(second.history_summary).not.toHaveProperty("chunks");
  expect(first).toMatchObject({
    history_summary: { cache_hit: false, text: "summary #1" }, source: "transcript+deepseek_summary",
    budget: { cache_hit: false, deepseek_calls: 1 },
  });
  expect(second).toMatchObject({
    history_summary: { cache_hit: true, text: "summary #1" }, budget: { cache_hit: true, deepseek_calls: 0, estimated_chars_sent_to_deepseek: 0 },
  });
  expect(storage.get("SELECT transcript_mtime_ns FROM summary_cache")?.transcript_mtime_ns).toBe(statSync(path, { bigint: true }).mtimeNs);
  expect(service.codex_get_chat_status({ chat_id }).summary_cache_available).toBe(true);
  expect(prompts).toHaveLength(1);
  appendFileSync(path, turn("thread-3", "last", "reply").map(row => JSON.stringify({ ...row, timestamp })).join("\n"));
  const third = await service.codex_get_chat({ chat_id });
  expect(third.history_summary).toMatchObject({ rolling_summary_used: true, cache_hit: false, text: "summary #2" });
  expect(prompts[1]).toContain("Rolling summary before recent messages:\nsummary #1");
  expect(prompts[1]).toContain("new user");
  expect(prompts[1]).not.toContain("old user");
  expect((await service.codex_get_chat({ chat_id, force_refresh_summary: true })).history_summary.text).toBe("summary #3");
});

it("reads KB and hook history without importing a virtual source as a rollout", async () => {
  const dir = join(config.kb_history_projects_root, "key", "threads", "kb");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "1.json"), JSON.stringify({
    ids: { thread_id: "kb", turn_id: "turn" }, project: { cwd: project }, status: "done",
    timestamps: { created_at_utc: timestamp, updated_at_utc: timestamp },
    messages: [{ role: "user", text: "KB request" }, { role: "assistant", text: "KB response" }],
  }));
  const ids = { thread_id: "hook", turn_id: "hook-turn" };
  storage.upsert_hook_thread({ thread_id: "hook", project_path: project, updated_at: timestamp });
  storage.upsert_hook_turn({ ...ids, started_at: timestamp, status: "completed" });
  for (const [role, text] of [["user", "Hook request"], ["assistant", "Hook response"]]) {
    storage.record_hook_message({ ...ids, role, text, created_at: timestamp, message_id: role, event_hash: role, text_kind: "text" });
  }
  for (const [chat_id, label] of [["kb", "KB"], ["hook", "Hook"]]) {
    expect(service.codex_get_chat_status({ chat_id })).toMatchObject({
      transcript: { source: chat_id + "_history" }, last_user_preview: label + " request", last_assistant_preview: label + " response",
    });
    const chat = await service.codex_get_chat({ chat_id });
    expect(chat.messages.map((message: Payload) => message.text)).toEqual([label + " request", label + " response"]);
  }
  expect(service.refresh_thread_tracking_from_transcript("kb")).toMatchObject({ reason: "transcript_not_readable" });
  expect(service.refresh_thread_tracking_from_transcript("hook")).toMatchObject({ reason: "virtual_history_source", source: "hook_history" });
});

it("requires a recorded grant for tracked history and never exposes an ambient transcript in bound mode", async () => {
  rollout("ambient");
  config.bind_projects({ allowed: project });
  const ids = { thread_id: "tracked", turn_id: "turn" };
  storage.upsert_tracked_turn({
    thread_id: "tracked", turn_id: "old", project_id: "previous", project_path: root, status: "completed",
    started_at: "2025-01-01", updated_at: "2025-01-01",
  });
  storage.upsert_tracked_plan_item({
    thread_id: "tracked", turn_id: "old", item_id: "old-plan", status: "completed", text: "previous plan",
    created_at: "2025-01-01", updated_at: "2025-01-01", completed_at: "2025-01-01", sequence: 1, payload_json: "{}",
  });
  storage.upsert_tracked_turn({
    ...ids, project_id: "allowed", project_path: project, status: "completed", started_at: timestamp, updated_at: timestamp,
  });
  for (const [sequence, role] of ["user", "assistant"].entries()) {
    storage.record_tracked_turn_message({
      ...ids, role, text: role + " message", event_hash: role, created_at: timestamp, sequence: sequence + 1, event_type: "test", payload_json: "{}",
    });
  }
  storage.record_tracked_turn_message({
    thread_id: "foreign", turn_id: "turn", role: "assistant", text: "foreign message", event_hash: "foreign",
    created_at: timestamp, sequence: 3, event_type: "test", payload_json: "{}",
  });
  expect(service.codex_get_chat_status({ chat_id: "tracked" })).toMatchObject({
    transcript: { source: "tracked_turn", messages: 2, turns: 1 }, last_assistant_preview: "assistant message",
  });
  expect(await service.codex_get_chat({ chat_id: "tracked" })).toMatchObject({
    messages: [{ role: "user" }, { role: "assistant" }], plans: [], latestPlan: null,
  });
  expect(service.refresh_thread_tracking_from_transcript("tracked")).toMatchObject({ reason: "virtual_history_source", source: "tracked_turn" });
  expect(() => service.codex_get_chat_status({ chat_id: "ambient" })).toThrow(/not found/);
  expect(service.codex_search_chats({ query: "ambient" }).total_results).toBe(0);
  config.bind_projects({});
  await expect(service.codex_get_chat({ chat_id: "tracked" })).rejects.toMatchObject({ code: "CODEX_THREAD_NOT_FOUND" });
});
