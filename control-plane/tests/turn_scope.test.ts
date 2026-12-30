import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { future_iso, now_iso, type Payload } from "../src/common.js";
import { record_payload } from "../src/hook_installer.js";
import { TurnTracker } from "../src/turn_tracker.js";
import { service_fixture } from "./service_fixture.js";
import { windows_short_path } from "./temp_fixture.js";

const thread_id = "same-thread";
const privateText = "private result from earlier grant";

function fixture() {
  const f = service_fixture({ execution_mode: "client" });
  const { service, storage, config, project, root } = f;
  const other = join(root, "other");
  mkdirSync(other);
  config.bind_projects({ own: project });
  function turn(turn_id: string, fields: Payload = {}) {
    const when = future_iso(-60);
    storage.upsert_tracked_turn({
      turn_id, thread_id, project_id: "other", project_path: other, status: "completed",
      started_at: when, updated_at: when, completed_at: when, final_message: privateText, ...fields,
    });
  }
  function hook(turn_id: string, cwd: string, text: string) {
    record_payload({ hook_event_name: "Stop", thread_id, turn_id, cwd, last_assistant_message: text },
      { state_db: config.state_db_path });
  }
  function kb(turn_id: string, cwd: string, text: string, updated_at_utc = now_iso()) {
    const dir = join(config.kb_history_projects_root, "Project", "threads", thread_id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, turn_id + ".json"), JSON.stringify({
      ids: { thread_id, turn_id }, project: { cwd }, status: "completed",
      timestamps: { updated_at_utc }, messages: [{ role: "assistant", text }],
    }));
  }
  const status = (turn_id: string, extra: Payload = {}) => service.call("codex_get_turn_status", { turn_id, ...extra });
  return { ...f, other, turn, hook, kb, status };
}

it("checks the requested turn's receipt, not the latest grant on a reused thread", async () => {
  const { service, storage, config, project, other, turn, status } = fixture();
  turn("old");
  turn("wrong-root", { project_id: "own" });
  turn("legacy", { project_id: null, project_path: project });
  turn("missing-root", { project_id: "own", project_path: null });
  turn("current", { project_id: "own", project_path: project, updated_at: now_iso(), final_message: "ours" });
  const messages = vi.spyOn(storage, "get_last_tracked_turn_messages");
  const history = vi.spyOn(service.catalog.hook_history, "locate_thread");
  for (const turn_id of ["old", "wrong-root", "legacy", "missing-root"]) {
    const result = await status(turn_id, { thread_id, project_id: "own", cwd: project });
    expect(result).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
    expect(JSON.stringify(result)).not.toContain(privateText);
  }
  expect(messages).not.toHaveBeenCalled();
  expect(history).not.toHaveBeenCalled();
  expect(await status("current")).toMatchObject({ finalMessage: "ours", projectId: "own" });
  expect(await status("current", { thread_id: "unrelated" })).toMatchObject({ error: { code: "CODEX_TURN_NOT_FOUND" } });
  config.bind_projects({ own: other });
  expect(await status("current")).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  config.bind_projects({});
  expect(await status("current")).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
});

it("checks grants before consulting a live tracker and distinguishes receipts from another app-server", async () => {
  const { service, storage, config, other, turn, status } = fixture();
  const app = await service.app();
  const projection = vi.spyOn(storage, "get_last_tracked_turn_messages");
  const receipts = vi.spyOn(storage, "get_tracked_turn");
  turn("live", { process_generation: app.process_generation });
  expect(await status("live")).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  expect(projection).not.toHaveBeenCalled();
  config.bind_projects({ other });
  receipts.mockClear();
  expect(await status("live")).toMatchObject({ source: "live", finalMessage: privateText });
  expect(receipts).toHaveBeenCalledExactlyOnceWith("live");
  const previous = app.process_generation + 1;
  turn("foreign-generation", { process_generation: previous });
  expect(await status("foreign-generation")).toMatchObject({ source: "storage", appServerGeneration: previous });
  turn("legacy");
  expect(await status("legacy")).toMatchObject({ source: "storage", appServerGeneration: null });
  config.bind_projects({});
  expect(await status("live")).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  expect(projection).toHaveBeenCalledTimes(3);
});

it("never treats a matching thread, hook or legacy history as a grant for an untracked turn", async () => {
  const { service, project, status, turn, hook, kb } = fixture();
  turn("current", { project_id: "own", project_path: project, final_message: "ours" });
  hook("ambient-hook", project, privateText);
  kb("ambient-kb", project, privateText);
  const hooks = vi.spyOn(service.catalog.hook_history, "parse_thread");
  const files = vi.spyOn(service.catalog.kb_history, "parse_thread_dir");
  for (const id of ["ambient-hook", "ambient-kb"]) {
    expect(await status(id)).toMatchObject({ error: { code: "CODEX_TURN_NOT_FOUND" } });
    expect(await status(id, { thread_id })).toMatchObject({ error: { code: "CODEX_TURN_NOT_FOUND" } });
  }
  expect(hooks).not.toHaveBeenCalled();
  expect(files).not.toHaveBeenCalled();
});

it.each(["hook", "kb"] as const)("recovers %s evidence only for the original project root", async source => {
  const f = fixture();
  const { project, other, storage, status, turn } = f;
  f.config.bind_projects({ own: project, other });
  const receipt = { project_id: "own", project_path: project, status: "running", completed_at: null, final_message: null };
  turn("authorized", receipt);
  f[source]("authorized", project, "ours");
  expect(await status("authorized")).toMatchObject({ status: "completed", finalMessage: "ours" });
  turn("mismatched", receipt);
  f[source]("mismatched", other, privateText);
  const result = await status("mismatched");
  expect(result).toMatchObject({ status: "running", finalMessage: null });
  expect(JSON.stringify(result)).not.toContain(privateText);
  expect(storage.get_tracked_turn("mismatched")).toMatchObject({ status: "running", final_message: null });
});

it.runIf(process.platform === "win32")("matches 8.3 evidence but not junctions to the same bound turn root", async () => {
  const f = fixture();
  const short = windows_short_path(f.project);
  const link = join(f.root, "redirect");
  symlinkSync(f.project, link, "junction");
  const receipt = { project_id: "own", project_path: f.project, status: "running", completed_at: null, final_message: null };
  for (const source of ["hook", "kb"] as const) {
    f.turn(source, receipt);
    f[source](source, short, "ours");
    expect(await f.status(source)).toMatchObject({ status: "completed", finalMessage: "ours" });
    f.turn(source + "-link", receipt);
    f[source](source + "-link", link, privateText);
    expect(await f.status(source + "-link")).toMatchObject({ status: "running", finalMessage: null });
  }
});

it("queries the exact bound hook turn instead of loading earlier turns on the thread", async () => {
  const { storage, project, turn, hook, status } = fixture();
  turn("current", { project_id: "own", project_path: project, status: "running", completed_at: null, final_message: null });
  hook("other", project, privateText);
  hook("current", project, "ours");
  const turns = vi.spyOn(storage, "list_hook_turns");
  const messages = vi.spyOn(storage, "list_hook_messages");
  expect(await status("current")).toMatchObject({ status: "completed", finalMessage: "ours" });
  expect(turns).not.toHaveBeenCalled();
  expect(messages).toHaveBeenCalledExactlyOnceWith({ thread_id, turn_id: "current" });
});

it.each([true, false])("uses the hook turn's own root when the thread moves (older authorized: %s)", async authorized => {
  const { project, other, storage, turn, hook, status } = fixture();
  turn("older", { project_id: "own", project_path: project, status: "running", completed_at: null, final_message: null });
  hook("older", authorized ? project : other, authorized ? "ours" : privateText);
  hook("recent", authorized ? other : project, authorized ? privateText : "new");
  const result = await status("older");
  expect(result).toMatchObject(authorized
    ? { status: "completed", finalMessage: "ours" }
    : { status: "running", finalMessage: null });
  expect(JSON.stringify(result)).not.toContain(privateText);
  expect(storage.get_tracked_turn("older")?.final_message).toBe(authorized ? "ours" : null);
});

it("does not rebind a hook turn by replaying its ID with another root", async () => {
  const { project, other, turn, hook, status } = fixture();
  turn("t", { project_id: "own", project_path: project, status: "running", completed_at: null, final_message: null });
  hook("t", project, "ours");
  hook("t", other, privateText);
  hook("recent", project, "new");
  const result = await status("t");
  expect(result).toMatchObject({ status: "completed", finalMessage: "ours" });
  expect(JSON.stringify(result)).not.toContain(privateText);
});

it("binds tracker evidence after an early event, without overriding a conflicting Stop hook", async () => {
  const { project, other, storage, hook, status } = fixture();
  const tracker = new TurnTracker(storage);
  const own = { thread_id, project_id: "own", project_path: project };
  tracker.record_event({ method: "turn/started", params: { threadId: thread_id, turnId: "early" } });
  tracker.register_turn({ ...own, turn_id: "early", user_message: "question" });
  hook("early", project, "answer");
  expect(await status("early")).toMatchObject({ status: "completed", finalMessage: "answer" });
  hook("conflict", other, privateText);
  tracker.register_turn({ ...own, turn_id: "conflict", user_message: "not in the other root" });
  expect(await status("conflict")).toMatchObject({ status: "running", finalMessage: null });
  expect(storage.list_hook_messages({ turn_id: "conflict" }).map(m => m.text)).toEqual([privateText]);
});

it("never infers legacy turn ownership from a mutable thread row during migration", async () => {
  const { project, storage, service, turn, hook, status } = fixture();
  turn("old", { project_id: "own", project_path: project, status: "running", completed_at: null, final_message: null });
  hook("old", project, privateText);
  storage.connection.exec("ALTER TABLE codex_hook_turns DROP COLUMN project_path");
  storage.close();
  storage.connect();
  expect(storage.get_hook_turn("old")?.project_path).toBeNull();
  expect(service.catalog.hook_history.parse_thread(thread_id).messages[0].text).toBe(privateText);
  expect(await status("old")).toMatchObject({ status: "running", finalMessage: null });
});

it("does not let newer KB metadata reattribute an earlier turn to a different project", async () => {
  const { project, other, turn, kb, status } = fixture();
  const receipt = { project_id: "own", project_path: project, status: "running", completed_at: null, final_message: null };
  turn("older", receipt);
  kb("older", other, privateText, future_iso(-1000));
  kb("recent", project, "new");
  expect(await status("older")).toMatchObject({ status: "running", finalMessage: null });
  kb("older", project, "own older result", future_iso(-1000));
  expect(await status("older")).toMatchObject({ status: "completed", finalMessage: "own older result" });
});

it("recovers a bound turn even when the latest KB file belongs to another project", async () => {
  const { project, other, turn, kb, status } = fixture();
  turn("older", { project_id: "own", project_path: project, status: "running", completed_at: null, final_message: null });
  kb("older", project, "own older result", future_iso(-1000));
  kb("recent", other, privateText);
  expect(await status("older")).toMatchObject({ status: "completed", finalMessage: "own older result" });
});

it("uses the KB file's own cwd even for hidden outputs stored under a noncanonical filename", async () => {
  const { project, other, config, turn, kb, status } = fixture();
  config.bind_projects({ own: project, other });
  turn("t", { project_id: "own", project_path: project, status: "running", completed_at: null, final_message: null });
  kb("t", project, "ours");
  const path = join(config.kb_history_projects_root, "Project", "threads", thread_id, "z.json");
  writeFileSync(path, JSON.stringify({
    ids: { thread_id, turn_id: "t" }, project: { cwd: other }, status: "failed",
    messages: [{ role: "tool", type: "tool_result", text: privateText }],
  }));
  expect(await status("t")).toMatchObject({ status: "completed", finalMessage: "ours", sessionResult: { source: "assistant" } });
});

it("does not turn an inaccessible receipt into an operation report or diagnostic repair", async () => {
  const { storage, project, service, turn } = fixture();
  const operation_id = "old-op";
  turn("old");
  storage.create_operation({
    operation_id, client_request_id: operation_id, operation_type: "send_message", project_id: "own",
    chat_id: thread_id, thread_id, turn_id: "old", cwd: project, status: "running", phase: "running",
    request_json: "{}", created_at: now_iso(), updated_at: now_iso(),
  });
  const status = await service.call("codex_get_operation_status", { operation_id });
  expect(status).toMatchObject({ status: "running", turnStatus: null, latestMessages: [] });
  const repair = await service.call("codex_repair_issue", {
    operation_id, action: "reconcile_operations_with_tracked_turns", dry_run: false,
  });
  expect(repair).toMatchObject({ changed: false, result: { previews: [{ operationId: operation_id, action: "skip" }] } });
  expect(JSON.stringify([status, repair])).not.toContain(privateText);
  expect(storage.get_operation(operation_id)).toMatchObject({ status: "running", final_report_json: null });
});
