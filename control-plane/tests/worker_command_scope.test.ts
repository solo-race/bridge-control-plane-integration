import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { future_iso, now_iso, type Payload } from "../src/common.js";
import { ServerConfig } from "../src/config.js";
import { ToolService } from "../src/tools.js";
import { CentralWorker } from "../src/worker.js";
import { service_fixture } from "./service_fixture.js";

const interrupt = "codex_interrupt_turn";
const thread_id = "shared-thread";
const turn_id = "turn";
const marker = "private transcript excerpt";

function fixture() {
  const f = service_fixture({ execution_mode: "client" });
  const { config, project, root, service, storage } = f;
  const other = join(root, "other");
  mkdirSync(other);
  config.bind_projects({ own: project });
  const executor = new ToolService(new ServerConfig({ ...config, execution_mode: "worker" }));
  onTestFinished(() => executor.close());
  const worker = new CentralWorker(executor);
  function turn(fields: Payload = {}) {
    storage.upsert_tracked_turn({
      turn_id, thread_id, project_id: "own", project_path: project, status: "completed",
      started_at: future_iso(-10), updated_at: now_iso(), ...fields,
    });
  }
  const poll = (command_id: string, options: Payload = {}) =>
    service.call("codex_get_worker_command_status", { command_id, ...options });
  const recent = async (limit = 20) => (await service.call("codex_get_worker_status", { include_recent_commands: true, limit }))
    .recentCommands.map((command: Payload) => command.commandId);
  async function hidden(command_id: string) {
    for (const options of [{}, { include_result: false }, { max_result_chars: 0 }]) {
      const response = await poll(command_id, options);
      expect(response.error?.code).toBe("INVALID_ARGUMENT");
      expect(JSON.stringify(response)).not.toContain(marker);
    }
    expect(await recent()).not.toContain(command_id);
    expect(() => service.worker.codex_get_worker_command_status({ command_id })).toThrow(/not found/i);
  }
  return { ...f, turn, worker, other, poll, recent, hidden };
}

it("rechecks the interrupted attempt before returning either the command or its transcript", async () => {
  const { service, worker, storage, turn, other, project, config, poll, recent, hidden } = fixture();
  const app = await worker.service.app();
  turn({ status: "running", process_generation: app.process_generation });
  storage.record_tracked_turn_message({
    thread_id, turn_id, event_hash: "message", event_type: "item/completed", role: "assistant",
    text: marker, created_at: now_iso(), payload_json: "{}",
  });
  const { commandId } = await service.call(interrupt, { thread_id, turn_id });
  expect(await poll(commandId)).toMatchObject({ status: "queued" });
  await worker.process_worker_commands();
  expect(storage.get_worker_command(commandId)?.result_json).toContain(marker);
  expect(await poll(commandId)).toMatchObject({
    status: "completed", result: { interrupted: true, turnStatus: { latestMessages: [{ text: marker }] } },
  });
  expect(await recent()).toEqual([commandId]);
  config.bind_projects({});
  await hidden(commandId);
  // Neither the latest turn on this thread nor reuse of the project ID
  // can transfer an older command's authorization.
  turn({ turn_id: "replacement", project_path: other, updated_at: future_iso(10) });
  config.bind_projects({ own: other });
  await hidden(commandId);
  config.bind_projects({ own: project });
  expect(await poll(commandId)).toMatchObject({ status: "completed" });
  turn({ project_path: other, updated_at: future_iso(20) });
  config.bind_projects({ own: other });
  await hidden(commandId);
});

it("keeps an operation-only interrupt visible when the turn arrives before the worker claims it", async () => {
  const { service, worker, storage, config, other, poll, recent, hidden } = fixture();
  const { operationId: operation_id } = worker.service.operations.codex_submit_task({
    operation_type: "start_chat", project_id: "own", message: "leased before command pickup",
  });
  const { commandId } = await service.call(interrupt, { operation_id });
  expect(await poll(commandId)).toMatchObject({ status: "queued" });
  await worker.service.operations.run_operation(operation_id);
  const receipt = storage.get_operation(operation_id)!;
  expect(receipt.turn_id).toBeTruthy();
  expect(await poll(commandId)).toMatchObject({ status: "queued" });
  expect(await recent()).toContain(commandId);
  await worker.process_worker_commands();
  expect(await poll(commandId)).toMatchObject({
    status: "completed", result: { interrupted: true, operationId: operation_id, turnId: receipt.turn_id },
  });
  const status = () => service.call("codex_get_operation_status", { operation_id, include_controls: true });
  expect((await status()).controls).toMatchObject({ commands: [{
    operationId: operation_id, commandId, status: "completed", result: { interrupted: true },
  }] });
  storage.update_operation(operation_id, { app_server_generation: receipt.app_server_generation + 1 });
  await hidden(commandId);
  expect((await status()).controls.commands).toEqual([]);
  storage.update_operation(operation_id, { app_server_generation: receipt.app_server_generation });
  config.bind_projects({ own: other });
  await hidden(commandId);
  expect((await status()).controls).toBeUndefined();
});

it("limits the operation control projection and reconciles only commands on its own attempt", async () => {
  const { service, storage, worker } = fixture();
  const { operationId: operation_id } = worker.service.operations.codex_submit_task({
    operation_type: "start_chat", project_id: "own", message: marker,
  });
  const commands = [];
  for (let i = 0; i < 21; i++) commands.push((await service.call(interrupt, { operation_id })).commandId);
  const last = commands.at(-1);
  storage.run("UPDATE codex_worker_commands SET created_at = ? WHERE command_id = ?", [future_iso(-60), last]);
  const status = () => service.call("codex_get_operation_status", { operation_id, include_controls: true });
  expect((await service.call("codex_get_operation_status", { operation_id })).controls).toBeUndefined();
  const { controls } = await status();
  expect(controls.commands.map((c: Payload) => c.commandId)).toEqual(commands.slice(1).reverse());
  expect(controls).toMatchObject({ truncated: true, steers: [] });
  expect(controls.commands[0]).toMatchObject({ status: "timed_out", delivery: { reason: "deadline_elapsed" } });
  expect(JSON.stringify(controls)).not.toContain(marker);
  storage.update_operation(operation_id, { attempt_count: 2 });
  expect((await status()).controls.commands).toEqual([]);
  expect(storage.get_worker_command(commands[1])?.status).toBe("queued");
});

it("authorizes a Pi interruption using the operation even before a turn is allocated", async () => {
  const { service, worker, storage, other, project, config, poll, hidden } = fixture();
  storage.create_operation({
    operation_id: "pi", operation_type: "start_chat", status: "queued", phase: "queued",
    project_id: "own", cwd: project, created_at: now_iso(), updated_at: now_iso(), request_json: '{"runner":"pi_rpc"}',
  });
  const { commandId } = await service.call(interrupt, { operation_id: "pi" });
  expect(await poll(commandId)).toMatchObject({ status: "queued" });
  await worker.process_worker_commands();
  expect(await poll(commandId)).toMatchObject({ status: "completed", result: { operationId: "pi", interrupted: true } });
  config.bind_projects({ own: other });
  await hidden(commandId);
  storage.update_operation("pi", { cwd: other });
  await hidden(commandId);
});

it.each(["codex_archive_thread", "codex_unarchive_thread", "codex_start_thread_compaction"])(
  "keeps %s command receipts bound across lifecycle changes", async tool => {
    const { service, worker, storage, turn, other, project, config, poll, hidden } = fixture();
    turn();
    const { commandId } = await service.call(tool, { thread_id });
    expect(await poll(commandId)).toMatchObject({ status: "queued" });
    config.bind_projects({ own: other });
    await hidden(commandId);
    config.bind_projects({ own: project });
    await worker.process_worker_commands();
    const response = await poll(commandId);
    expect(response).toMatchObject({ status: "completed", result: { actionId: expect.any(String), threadId: thread_id } });
    const action = storage.get_thread_lifecycle_action(response.result.actionId)!;
    expect(JSON.parse(action.request_json).cwd).toBe(project);
    // A pre-upgrade command lacked a pinned cwd. Its recorded action
    // still proves ownership independently of the projected status payload.
    storage.create_worker_command({
      command_id: "legacy", command_type: tool, status: "completed", created_at: now_iso(), updated_at: now_iso(),
      request: { toolName: tool, arguments: { thread_id, project_id: "own" } },
    });
    storage.run("UPDATE codex_worker_commands SET result_json = ? WHERE command_id = 'legacy'",
      [storage.get_worker_command(commandId)!.result_json]);
    turn({ turn_id: "later", project_path: other, updated_at: future_iso(10) });
    expect(await poll(commandId, { include_result: false })).toMatchObject({ status: "completed" });
    expect(await poll("legacy", { include_result: false })).toMatchObject({ status: "completed" });
    config.bind_projects({ own: other });
    await hidden(commandId);
    await hidden("legacy");
  },
);

it("does not let unowned or mismatched receipts displace authorized recent commands", async () => {
  const { service, storage, turn, recent, hidden } = fixture();
  turn();
  const { commandId } = await service.call("codex_restart_app_server", { start_after_restart: false });
  for (const [id, command_type, args] of [
    ["missing", interrupt, { thread_id, turn_id: "unknown" }],
    ["mismatch", interrupt, { thread_id: "different", turn_id }],
    ["unproven", "codex_archive_thread", { thread_id, project_id: "own" }],
    ["missing-operation", interrupt, { operation_id: "gone" }],
  ] as [string, string, Payload][]) {
    storage.create_worker_command({
      command_id: id, command_type, request: { toolName: command_type, arguments: args },
      status: "completed", created_at: now_iso(), updated_at: future_iso(2),
    });
    await hidden(id);
  }
  expect(await recent(1)).toEqual([commandId]);
});

it("pins explicit and default capability roots before queuing a refresh", async () => {
  const { service, other, project, config, poll, hidden } = fixture();
  const refresh = (cwd?: string) => service.call("codex_get_runtime_capabilities", { refresh: true, cwd });
  expect((await refresh(other)).error).toBeDefined();
  const { commandId } = await refresh(project);
  config.projects_root = project;
  const queued = await refresh();
  expect(await poll(commandId)).toMatchObject({ status: "queued" });
  expect(await poll(queued.commandId)).toMatchObject({ status: "queued" });
  config.bind_projects({ replacement: project });
  await hidden(commandId);
  await hidden(queued.commandId);
});

it("does not dispatch a pinned control after the receipt and grant both move", async () => {
  const { service, worker, storage, turn, other } = fixture();
  turn();
  const { commandId } = await service.call(interrupt, { thread_id, turn_id });
  turn({ project_path: other });
  worker.service.config.bind_projects({ own: other });
  await worker.process_worker_commands();
  expect(storage.get_worker_command(commandId)?.status).toBe("failed");
  expect(worker.service.app_server).toBeNull();
});

it("does not transfer access to an old command when a replacement app-server reuses both IDs", async () => {
  const { service, turn, storage, poll, hidden } = fixture();
  turn({ process_generation: 7 });
  const { commandId } = await service.call(interrupt, { thread_id, turn_id, binding: { generation: 8 } });
  expect(JSON.parse(storage.get_worker_command(commandId)!.request_json).binding).toEqual({ generation: 7 });
  expect(await poll(commandId)).toMatchObject({ status: "queued" });
  turn({ process_generation: 8 });
  await hidden(commandId);
});

it("does not send an unbound command to a turn first created or replaced after enqueue", async () => {
  const { service, turn, worker, storage, config } = fixture();
  config.bound_projects = null;
  const app = await worker.service.app();
  const args = { thread_id, turn_id };
  const missing = await service.call(interrupt, args);
  turn({ process_generation: app.process_generation + 1, status: "running" });
  const previous = await service.call(interrupt, args);
  turn({ process_generation: app.process_generation, status: "running" });
  await worker.process_worker_commands();
  for (const { commandId } of [missing, previous]) {
    expect(storage.get_worker_command(commandId)).toMatchObject({ status: "failed" });
  }
  expect(storage.get_tracked_turn(turn_id)).toMatchObject({ status: "running", interrupt_json: null });
  expect(storage.get("SELECT COUNT(*) n FROM app_server_events WHERE method = 'turn/interrupt'")).toEqual({ n: 0 });
});
