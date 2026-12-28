import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { future_iso, now_iso, type Payload } from "../src/common.js";
import { COMMAND_APPROVAL_METHOD, PendingInteractionManager } from "../src/pending_interactions.js";
import { service_fixture } from "./service_fixture.js";

const thread_id = "reused";
const list = "codex_list_pending_interactions";
const answer = "codex_answer_pending_interaction";
const marker = "private request for another project";

function fixture(execution_mode: "client" | "worker" = "client") {
  const f = service_fixture({ execution_mode });
  const { config, root, storage, project } = f;
  const other = join(root, "other");
  mkdirSync(other);
  config.bind_projects({ own: project });
  function turn(turn_id: string, extra: Payload = {}) {
    const time = future_iso(-10);
    storage.upsert_tracked_turn({
      turn_id, thread_id, project_id: "own", project_path: project, process_generation: 1,
      status: "running", started_at: time, updated_at: time, ...extra,
    });
  }
  turn("old", { project_id: "other", project_path: other });
  turn("wrong-root", { project_path: other });
  turn("unowned", { project_id: null, project_path: null });
  turn("current", { updated_at: now_iso() });
  function create(turnId: string | null, threadId = thread_id, generation = f.service.app_server?.process_generation ?? 1) {
    const manager = f.service.app_server?.interactions ?? new PendingInteractionManager(storage);
    const command = turnId === "current" && threadId === thread_id && generation === 1 ? "own" : marker;
    return manager.create({
      method: COMMAND_APPROVAL_METHOD, app_server_request_id: 2, process_generation: generation, timeout_seconds: 30,
      params: { threadId, turnId, command },
    }).interactionId;
  }
  return { ...f, other, turn, create };
}

it("scopes global and same-thread lists to the request's own receipt before applying limits", async () => {
  const { service, config, other, create, storage } = fixture();
  const own = create("current");
  storage.run("UPDATE pending_interactions SET created_at = ? WHERE interaction_id = ?", [future_iso(-5), own]);
  const foreign = [create("old"), create("wrong-root"), create("unowned"), create("missing"), create(null),
    create("current", "mismatch"), create("current", thread_id, 99)];
  for (const args of [{}, { limit: 1 }, { thread_id }, { turn_id: "current" }, { status: null, thread_id }]) {
    const result = await service.call(list, args);
    expect(result.interactions.map((row: Payload) => row.interactionId)).toEqual([own]);
    expect(JSON.stringify(result)).not.toContain(marker);
  }
  expect((await service.call(list, { turn_id: "old" })).interactions).toEqual([]);
  expect(service.lifecycle.pending_interactions_for_context({ thread_id, turn_id: "old" })
    .map(row => row.interactionId)).toEqual([own]);
  expect(service.lifecycle.pending_interactions_for_context({ thread_id: null, turn_id: null })).toEqual([]);
  for (const interaction_id of foreign) {
    expect((await service.call(answer, { interaction_id, decision: "decline" })).error.code).toBe("CODEX_PENDING_INTERACTION_NOT_FOUND");
  }
  expect(storage.list_worker_commands()).toEqual([]);
  expect(await service.call(answer, { interaction_id: own, decision: "decline" })).toMatchObject({ status: "queued" });
  config.bind_projects({ own: other });
  expect((await service.call(list)).interactions.map((row: Payload) => row.interactionId)).toEqual([foreign[1]]);
  expect((await service.call(answer, { interaction_id: own, decision: "decline" })).error.code)
    .toBe("CODEX_PENDING_INTERACTION_NOT_FOUND");
  config.bind_projects({});
  expect((await service.call(list)).interactions).toEqual([]);
});

it("checks ownership again at the live resolver, including when a grant is revoked", async () => {
  const { service, config, storage, create, turn } = fixture("worker");
  const app = await service.app();
  turn("live", { process_generation: app.process_generation });
  const denied = create("old");
  const own = create("live");
  const revoked = create("live");
  const reply = (interaction_id: string) => service.call(answer, { interaction_id, decision: "accept" });
  expect((await reply(denied)).error.code).toBe("CODEX_PENDING_INTERACTION_NOT_FOUND");
  expect(await reply(own)).toMatchObject({ answered: true });
  config.bind_projects({});
  expect((await reply(revoked)).error.code).toBe("CODEX_PENDING_INTERACTION_NOT_FOUND");
  expect(storage.get_pending_interaction(denied)?.status).toBe("pending");
  expect(storage.get_pending_interaction(revoked)?.status).toBe("pending");
});

it("only shows this attempt's requests on both stored and live turn status", async () => {
  const { service, create, turn } = fixture("worker");
  for (const source of ["storage", "live"]) {
    const generation = source === "storage" ? 1 : (await service.app()).process_generation;
    turn("status-" + source, { process_generation: generation });
    const turn_id = "status-" + source;
    if (source === "live") {
      // Matching the live process generation alone isn't a turn observation.
      expect(await service.call("codex_get_turn_status", { turn_id })).toMatchObject({
        source: "storage", executionObservation: { state: "unknown", currentStatus: null },
      });
      service.app_server!.tracker.record_event({ method: "turn/started", params: { threadId: thread_id, turnId: turn_id } });
    }
    const own = create(turn_id, thread_id, generation);
    create(turn_id, "other-thread", generation);
    create(turn_id, thread_id, generation + 1);
    const result = await service.call("codex_get_turn_status", { turn_id });
    expect(result.source).toBe(source);
    for (const pending of [result.pendingInteractions, result.pending_interactions]) {
      expect(pending.map((row: Payload) => row.interactionId)).toEqual([own]);
    }
  }
});

function controls(mode: "client" | "worker") {
  const f = fixture(mode);
  const { other, project, storage } = f;
  const now = now_iso();
  for (const [operation_id, project_id, cwd] of [
    ["ours", "own", project], ["foreign", "other", other], ["moved", "own", other],
  ]) {
    storage.create_operation({
      operation_id, project_id, cwd, operation_type: "start_chat", created_at: now, updated_at: now,
      status: "queued", phase: "queued", request_json: '{"runner":"pi_rpc"}',
    });
    storage.create_workflow({
      workflow_id: operation_id, project_id, thread_id, plan_operation_id: operation_id, plan_turn_id: "current",
      status: "running", phase: "planning", created_at: now, updated_at: now,
    });
  }
  return f;
}

it.each(["client", "worker"] as const)("validates operation and workflow grants in %s mode, including queued Pi cancellation", async mode => {
  const { service, storage, create } = controls(mode);
  create("current");
  for (const id of ["foreign", "moved"]) {
    for (const args of [{ operation_id: id }, { workflow_id: id }]) {
      expect((await service.call(list, args)).error).toBeDefined();
      expect((await service.call("codex_interrupt_turn", args)).error).toBeDefined();
    }
    expect(storage.get_operation(id)?.status).toBe("queued");
  }
  expect(storage.list_worker_commands()).toEqual([]);
  expect(service.app_server).toBeNull();
  expect(await service.call(list, { operation_id: "ours" })).toMatchObject({ returnedCount: 0 });
  expect(await service.call(list, { workflow_id: "ours" })).toMatchObject({ returnedCount: 1 });
  expect(await service.call("codex_interrupt_turn", { operation_id: "ours" }))
    .toMatchObject({ status: mode === "worker" ? "interrupted" : "queued" });
});

it.each(["client", "worker"] as const)("rejects mismatched and revoked lifecycle controls in %s mode", async mode => {
  const { service, storage, other, turn } = fixture(mode);
  const denied = "foreign-thread";
  turn("other-turn", { thread_id: denied, project_id: "other", project_path: other, status: "completed" });
  for (const tool of ["codex_archive_thread", "codex_unarchive_thread", "codex_start_thread_compaction"]) {
    expect((await service.call(tool, { thread_id: denied })).error).toBeDefined();
  }
  storage.create_operation({
    operation_id: "foreign", project_id: "other", cwd: other, operation_type: "start_chat", created_at: now_iso(), updated_at: now_iso(),
    thread_id: denied, turn_id: "other-turn", status: "running", phase: "running", request_json: "{}",
  });
  for (const args of [
    { thread_id, turn_id: "current", operation_id: "foreign" },
    { thread_id, turn_id: "old" },
    { thread_id: denied, turn_id: "other-turn" },
  ]) expect((await service.call("codex_interrupt_turn", args)).error).toBeDefined();
  storage.create_thread_lifecycle_action({
    action_id: "private", thread_id, project_id: "other", action_type: "compact", status: "running",
    created_at: now_iso(), updated_at: now_iso(), request_json: "{}", last_error: marker, app_server_generation: 5,
  });
  const result = await service.call("codex_get_thread_compaction_status", { action_id: "private" });
  expect(result.error).toBeDefined();
  expect(JSON.stringify(result)).not.toContain(marker);
  expect(storage.get_thread_lifecycle_action("private")?.status).toBe("running");
  expect(storage.get_operation("foreign")?.status).toBe("running");
  expect(storage.list_worker_commands()).toEqual([]);
  expect(service.app_server).toBeNull();
});

it("does not reattribute a compaction receipt after an ID and thread are reused on another checkout", async () => {
  const { service, storage, other, turn, config } = fixture("worker");
  storage.run("UPDATE tracked_turns SET status = 'completed'");
  const started = await service.call("codex_start_thread_compaction", { thread_id });
  expect(started.status).toBe("running");
  const status = () => service.call("codex_get_thread_compaction_status", { action_id: started.actionId });
  expect((await status()).status).toBe("running");
  config.bind_projects({ own: other });
  turn("replacement", { project_path: other, updated_at: future_iso(10) });
  expect((await status()).error).toBeDefined();
});

it("does not expose answers through legacy worker command requests or after a grant is revoked", async () => {
  const { service, config, storage, create } = fixture();
  const interaction_id = create("current");
  const command_id = "legacy-command";
  storage.create_worker_command({
    command_id, command_type: answer, status: "completed", created_at: now_iso(), updated_at: now_iso(),
    request: { toolName: answer, arguments: { interaction_id, answers: { q: marker } } },
  });
  storage.run("UPDATE codex_worker_commands SET result_json = ? WHERE command_id = ?",
    [JSON.stringify({ ok: true, answered: true, interaction: { interaction_id } }), command_id]);
  const poll = () => service.call("codex_get_worker_command_status", { command_id });
  const recent = async () => (await service.call("codex_get_worker_status", { include_recent_commands: true })).recentCommands;
  expect(await poll()).toMatchObject({ result: { answered: true, interaction: { interaction_id } } });
  expect(JSON.stringify([await poll(), await recent()])).not.toContain(marker);
  config.bind_projects({});
  expect((await poll()).error?.code).toBe("INVALID_ARGUMENT");
  expect(await recent()).toEqual([]);
});

it("keeps the selected workflow separate even when both projects on the same thread are granted", async () => {
  const { service, storage, project, config, other, create } = controls("client");
  config.bind_projects({ own: project, other });
  const ours = create("current");
  const previous = create("old");
  const ids = (rows: Payload[]) => rows.map(row => row.interactionId).sort();
  expect(ids((await service.call(list)).interactions)).toEqual([ours, previous].sort());
  expect(ids((await service.call(list, { workflow_id: "ours" })).interactions)).toEqual([ours]);
  expect(ids(service.lifecycle.pending_interactions_for_context({ thread_id, turn_id: null }))).toEqual([ours]);
  expect(ids(service.lifecycle.pending_interactions_for_context({ thread_id, turn_id: "current" }))).toEqual([ours]);
  storage.update_workflow("ours", { plan_turn_id: "old" });
  expect((await service.call(list, { workflow_id: "ours" })).error?.code).toBe("INVALID_ARGUMENT");
});
