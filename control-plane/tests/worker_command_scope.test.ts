import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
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

it("limits the operation control projection without settling or mixing attempts", async () => {
  const { service, storage, worker, poll } = fixture();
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
  expect(controls.commands[0]).toMatchObject({ status: "queued", delivery: {} });
  expect(storage.get_worker_command(last)?.status).toBe("queued");
  expect(await poll(last)).toMatchObject({ status: "timed_out", delivery: { reason: "deadline_elapsed" } });
  expect((await status()).controls.commands[0]).toMatchObject({
    status: "timed_out", delivery: { reason: "deadline_elapsed" },
  });
  expect(JSON.stringify(controls)).not.toContain(marker);
  storage.update_operation(operation_id, { attempt_count: 2 });
  expect((await status()).controls.commands).toEqual([]);
  expect(storage.get_worker_command(commands[1])?.status).toBe("queued");
});

it("polls twenty mixed control receipts with a fixed read budget and no command writes", async () => {
  const { service, worker, storage, turn, other } = fixture();
  const { operationId: operation_id } = worker.service.operations.codex_submit_task({
    operation_type: "start_chat", project_id: "own", message: marker,
  });
  const generation = 42;
  turn({ status: "running", process_generation: generation });
  storage.update_operation(operation_id, { thread_id, turn_id, app_server_generation: generation, attempt_count: 1 });
  for (let i = 0; i < 10; i++) {
    const interaction_id = "request-" + i;
    storage.upsert_pending_interaction({ interaction_id, app_server_request_id: String(i),
      method: "item/commandExecution/requestApproval", thread_id, turn_id, status: "pending", params_json: "{}",
      process_generation: generation, created_at: now_iso(), expires_at: future_iso(7200) });
    storage.create_worker_command({ command_id: interaction_id, command_type: "codex_answer_pending_interaction",
      status: "queued", request: { arguments: { interaction_id, timeout_seconds: 7200 }, binding: { generation } },
      created_at: now_iso(), updated_at: now_iso() });
    await service.call(interrupt, { operation_id, timeout_seconds: 7200 });
  }
  const operation = storage.get_operation(operation_id)!;
  const poll = () => service.worker.operation_controls(operation);
  const measure = async () => {
    const prepare = vi.spyOn(storage.connection, "prepare");
    const started = performance.now();
    try {
      const responses = await Promise.all(Array.from({ length: 100 }, () => Promise.resolve().then(poll)));
      expect(responses.map(result => result.commands.length)).toEqual(Array(100).fill(20));
      const writes = prepare.mock.calls.filter(([sql]) => /^\s*(?:UPDATE|INSERT|DELETE)\b/i.test(sql)).length;
      return { reads: prepare.mock.calls.length - writes, writes, elapsedMs: performance.now() - started };
    } finally {
      prepare.mockRestore();
    }
  };
  const live = await measure();
  storage.run("UPDATE codex_worker_commands SET created_at = ?", [future_iso(-7500)]);
  const expired = await measure();
  if (process.env.MEASURE_CONTROL_POLLS) console.log({ live, expired });
  expect(live.reads).toBeLessThanOrEqual(900);
  expect(expired.reads).toBe(live.reads);
  expect([live.writes, expired.writes]).toEqual([0, 0]);
  expect(poll().commands.every((command: Payload) => command.status === "queued")).toBe(true);
  // A one-way reply can be sent before the interaction row is writable.
  storage.upsert_status_snapshot({
    snapshot_key: "interaction_receipt:request-0", snapshot_type: "interaction_receipt",
    payload: { generation, requestId: 0, threadId: thread_id, turnId: turn_id }, created_at: now_iso(),
  });
  expect(poll().commands).toContainEqual(expect.objectContaining({
    commandId: "request-0", interactionStatus: "receipt_pending",
  }));
  // A newer turn can revoke the thread grant without changing the old
  // interaction's own turn. Interrupt and answer checks remain distinct.
  turn({ turn_id: "new-attempt", project_path: other, updated_at: future_iso(10) });
  expect(poll().commands.map((command: Payload) => command.commandType))
    .toEqual(Array(10).fill("codex_answer_pending_interaction"));
  turn({ project_path: other });
  expect(poll().commands).toEqual([]);
});

it.each(["targeted poll", "worker tick"])("recovers matching terminal interrupt evidence after owner exit via %s",
  async recovery => {
    const { service, worker, storage, turn, poll } = fixture();
    const { operationId: operation_id } = worker.service.operations.codex_submit_task({
      operation_type: "start_chat", project_id: "own", message: marker,
    });
    const generation = 42, at = now_iso(), owner = "stopped-owner";
    turn({ status: "running", process_generation: generation });
    storage.update_operation(operation_id, { thread_id, turn_id, app_server_generation: generation, attempt_count: 1 });
    const { commandId } = await service.call(interrupt, { operation_id, timeout_seconds: 7200 });
    storage.run("UPDATE codex_worker_commands SET status = 'running', worker_id = ?, delivery_json = ? WHERE command_id = ?",
      [owner, JSON.stringify({ claimedAt: at, dispatchingAt: at, sentAt: at }), commandId]);
    storage.upsert_worker({ worker_id: owner, role: "worker", status: "stopped", hostname: "fixture", pid: 1,
      config_fingerprint: service.config_fingerprint, started_at: at, last_heartbeat_at: at, app_server_generation: generation });
    turn({ status: "interrupted", process_generation: generation, completed_at: at });
    storage.run("UPDATE tracked_turns SET interrupt_json = ? WHERE turn_id = ? AND process_generation = ?",
      [JSON.stringify({ requestedAt: at }), turn_id, generation]);
    const operation = storage.get_operation(operation_id)!;
    expect(service.worker.operation_controls(operation).commands).toMatchObject([{ commandId, status: "running" }]);
    expect(storage.get_worker_command(commandId)?.status).toBe("running");
    const db = (recovery === "targeted poll" ? storage : worker.service.storage).connection;
    const prepare = vi.spyOn(db, "prepare");
    try {
      if (recovery === "targeted poll") await poll(commandId);
      else await worker.process_worker_commands();
      expect(await poll(commandId)).toMatchObject({
        status: "completed", result: { requestAccepted: false, terminalConfirmed: true, interrupted: true },
      });
      expect(prepare.mock.calls.filter(([sql]) => /^\s*UPDATE codex_worker_commands/i.test(sql))).toHaveLength(1);
    } finally { prepare.mockRestore(); }
    expect(service.worker.operation_controls(operation).commands).toMatchObject([{
      commandId, status: "completed", delivery: { sentAt: at },
      result: { requestAccepted: false, terminalConfirmed: true, interrupted: true },
    }]);
    expect(worker.service.app_server).toBeNull();
  },
);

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
