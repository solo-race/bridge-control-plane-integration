import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { ServerConfig } from "../src/config.js";
import { PROBE_AFTER_MS, PROBE_TIMEOUT_MS } from "../src/execution_observation.js";
import * as runtime from "../src/runtime_process.js";
import { ToolService } from "../src/tools.js";
import { CentralWorker } from "../src/worker.js";
import { service_fixture } from "./service_fixture.js";
import { windows_stdout_eof } from "./windows_stdout_fixture.js";

async function dispatch(message: string) {
  const { service: client, storage, config, project_id } = service_fixture({ execution_mode: "client" });
  const owner = new ToolService(new ServerConfig({ ...config, execution_mode: "worker" }));
  onTestFinished(() => owner.close());
  const worker = new CentralWorker(owner);
  const { operationId: operation_id } = client.operations.codex_submit_task({ operation_type: "start_chat", message, project_id });
  worker.schedule_startable_operations();
  const task = owner.operation_tasks.get(operation_id)!.promise;
  if (message === "hold start receipt") {
    await vi.waitFor(() => expect(storage.get_operation(operation_id)?.phase).toBe("recovery_pending"));
  } else await task;
  const status = () => client.operations.codex_get_operation_status({ operation_id });
  return { operation_id, storage, worker, status, task, app: owner.app_server!, client };
}

it("reconciles a delivered answer after worker restart without launching another App Server", async () => {
  const { worker, status, app, storage } = await dispatch("ask");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const [{ interaction_id: id }] = storage.list_pending_interactions();
  storage.run(`CREATE TRIGGER reject_answer BEFORE UPDATE ON pending_interactions
    BEGIN SELECT RAISE(ABORT, 'reject answer'); END`);
  await expect(app.interactions.answer(id, { answers: { q: "hidden-value" } },
    { current_process_generation: app.process_generation })).rejects.toMatchObject({ errcode: 1811 });
  await vi.waitFor(() => expect(status().finalReport?.text).toBe("verified"));
  await worker.service.close();
  const restarted = new CentralWorker(new ToolService(worker.service.config));
  onTestFinished(() => restarted.service.close());
  restarted.schedule_startable_operations();
  expect(storage.get_pending_interaction(id)?.status).toBe("receipt_pending");
  storage.run("DROP TRIGGER reject_answer");
  restarted.schedule_startable_operations();
  expect(storage.get_pending_interaction(id)).toMatchObject({ status: "answered", response_redacted: 1 });
  expect(restarted.service.app_server).toBeNull();
});

it("recovers only the exited generation after a writer outlasts worker shutdown", async () => {
  const { worker, status, app, storage, operation_id } = await dispatch("ask");
  await vi.waitFor(() => expect(storage.count_pending_interactions()).toBe(1));
  const { turnId } = status();
  const [question] = storage.list_pending_interactions({ turn_id: turnId });
  storage.upsert_tracked_turn({ turn_id: "peer", thread_id: "other", status: "running",
    process_generation: storage.allocate_app_server_generation() });
  storage.upsert_tracked_turn({ turn_id: "done", thread_id: "other", status: "completed",
    process_generation: app.process_generation, completed_at: "then", final_message: "verified" });
  const writer = new DatabaseSync(storage.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await worker.service.close();
    expect(app.running).toBe(false);
    expect(storage.get_pending_interaction(question.interaction_id)?.status).toBe("pending");
    expect(storage.list_resource_locks({ operation_id }).length).toBeGreaterThan(0);
  } finally { writer.close(); }

  storage.run(`CREATE TRIGGER reject_orphan BEFORE UPDATE ON pending_interactions
    BEGIN SELECT RAISE(ABORT, 'cannot orphan'); END`);
  expect(() => new ToolService(worker.service.config)).toThrow("cannot orphan");
  expect(storage.get_tracked_turn(turnId)?.status).toBe("waiting_for_user_input");
  expect(storage.list_resource_locks({ operation_id }).length).toBeGreaterThan(0);
  storage.run("DROP TRIGGER reject_orphan");

  const restarted = new ToolService(worker.service.config);
  onTestFinished(() => restarted.close());
  expect(storage.get_tracked_turn(turnId)?.status).toBe("unknown_after_app_server_exit");
  expect(storage.get_pending_interaction(question.interaction_id)?.status).toBe("orphaned_after_app_server_exit");
  expect(storage.get_prompt_submission_by_operation(operation_id)?.status).toBe("unknown_after_app_server_exit");
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
  expect(storage.get_tracked_turn("peer")?.status).toBe("running");
  expect(storage.get_tracked_turn("done")).toMatchObject({ status: "completed", completed_at: "then", final_message: "verified" });
  expect(status()).toMatchObject({
    status: "unknown_after_app_server_exit", slotState: { claimed: false }, attemptCount: 1,
    reconciliationState: { trustedTerminal: false }, executionObservation: { state: "unknown", process: { state: "exited" } },
  });
  expect(restarted.app_server).toBeNull();
}, 20_000);

it("flushes an exit at shutdown after a non-busy SQLite error rolls back cleanup", async () => {
  const { worker, app, status, storage, operation_id } = await dispatch("hold");
  storage.run(`CREATE TRIGGER reject_exit BEFORE UPDATE OF status ON codex_operations
    WHEN NEW.status = 'unknown_after_app_server_exit' BEGIN SELECT RAISE(ABORT, 'cannot persist exit'); END`);
  await app.stop();
  expect(app.last_error).toContain("cannot persist exit");
  expect(status()).toMatchObject({ status: "running", slotState: { claimed: true } });
  storage.run("DROP TRIGGER reject_exit");
  await worker.service.close();
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
  expect(status()).toMatchObject({ status: "unknown_after_app_server_exit", slotState: { claimed: false } });
});

it("holds claims on stdout EOF until the owned child actually exits", async () => {
  const { app, worker, status, storage, operation_id } = await dispatch("hold");
  const child = app.process!;
  const exited = once(child, "exit");
  const disconnected = expect(app.request("drop stdout", {}, 2)).rejects.toThrow("stdout closed");
  if (process.platform === "win32") {
    await vi.waitFor(() => expect(storage.list_app_server_events().some(e => e.method === "drop stdout")).toBe(true));
    await windows_stdout_eof(child);
  }
  await disconnected;
  expect(child.exitCode).toBeNull();
  expect(status()).toMatchObject({
    status: "running", phase: "recovery_pending", pollRecommended: true, slotState: { claimed: true },
    executionObservation: { state: "unknown", reason: "app_server_disconnected", connection: "disconnected",
      currentStatus: null, process: { state: "running" } },
  });
  worker.cleanup_terminal_locks();
  expect(worker.active_operations()).toHaveLength(1);
  expect(storage.list_resource_locks({ operation_id }).length).toBeGreaterThan(0);
  expect(await exited).toEqual([17, null]);
  await app.stop();
  expect(storage.get_operation(operation_id)?.status).toBe("unknown_after_app_server_exit");
  expect(storage.get_prompt_submission_by_operation(operation_id)?.status).toBe("unknown_after_app_server_exit");
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
  expect(status()).toMatchObject({
    status: "unknown_after_app_server_exit", pollRecommended: false, slotState: { claimed: false },
    reconciliationState: { trustedTerminal: false },
    executionObservation: { state: "unknown", currentStatus: null, reason: "app_server_disconnected",
      process: { state: "exited", exitCode: 17, signal: null } },
  });
});

it("does not release claims if only a batch launcher's exit could be verified", async () => {
  const { app, status, storage, operation_id, worker } = await dispatch("hold");
  const child = app.process!;
  const forced = vi.spyOn(runtime, "force_stop_runtime").mockImplementationOnce(async () => false);
  onTestFinished(() => { forced.mockRestore(); vi.useRealTimers(); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // Drive the deadline before processing the real fixture's exit event.
  const stopping = app.stop();
  vi.advanceTimersByTime(5000);
  vi.useRealTimers();
  await stopping;
  expect(forced).toHaveBeenCalledWith(child);
  worker.cleanup_terminal_locks();
  expect(status()).toMatchObject({
    status: "running", phase: "recovery_pending", slotState: { claimed: true },
    executionObservation: { state: "unknown", reason: "app_server_disconnected" },
  });
  expect(storage.list_resource_locks({ operation_id }).length).toBeGreaterThan(0);
});

it.skipIf(process.platform === "win32")("settles an unbound start on confirmed exit and never replays it", async () => {
  const { app, worker, status, task, storage, operation_id } = await dispatch("hold start receipt");
  expect(status()).toMatchObject({ turnId: null, phase: "recovery_pending", slotState: { claimed: true } });
  app.process!.kill("SIGKILL");
  await task;
  await vi.waitFor(() => expect(storage.get_operation(operation_id)?.status).toBe("unknown_after_app_server_exit"));
  worker.schedule_startable_operations();
  expect(worker.active_operations()).toEqual([]);
  expect(status()).toMatchObject({
    status: "unknown_after_app_server_exit", slotState: { claimed: false }, turnId: null, attemptCount: 1,
    executionObservation: { currentStatus: null, process: { state: "exited", signal: "SIGKILL" } },
  });
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
});

it("distinguishes an ordinary tool exit and preserves final protocol bytes before its owner's exit", async () => {
  const { app, status } = await dispatch("hold");
  expect(await app.request("run tool", {}, 2)).toMatchObject({ exitCode: 8 });
  expect(status()).toMatchObject({ status: "running", slotState: { claimed: true } });
  const child = app.process!;
  const exited = once(child, "exit");
  await expect(app.request("exit after finish", {}, 2)).rejects.toMatchObject({ code: "CODEX_APP_SERVER_UNAVAILABLE" });
  expect(await exited).toEqual([0, null]);
  await app.stop();
  expect(status()).toMatchObject({
    status: "completed", reconciliationState: { trustedTerminal: true }, slotState: { claimed: false },
    finalReport: { text: "delivered before exit" },
  });
});

it("persists an explicit terminal receipt even when its owner exits before sending any events", async () => {
  const { app, status, storage, operation_id } = await dispatch("terminal receipt");
  await vi.waitFor(() => expect(app.status_snapshot().lastExit).toMatchObject({ exitCode: 0 }));
  await app.stop();
  const terminal = status();
  expect(terminal).toMatchObject({
    status: "completed", finalReport: { text: "one answer" }, reconciliationState: { trustedTerminal: true },
    executionObservation: { state: "terminal", method: "turn/start" }, slotState: { claimed: false },
  });
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
  expect(status().completedAt).toBe(terminal.completedAt);
});

it("does not bind an operation to a contradictory turn/start receipt", async () => {
  const { status, storage, worker } = await dispatch("contradictory receipt");
  worker.schedule_startable_operations();
  expect(status()).toMatchObject({
    status: "running", phase: "recovery_pending", slotState: { claimed: true }, turnId: null,
    executionObservation: { state: "unknown", reason: "turn_receipt_missing" },
  });
  expect(storage.get_running_tracked_turns()).toEqual([]);
});

// Only advance Plane's clocks. The transport, owner, fixture and passive
// client's independent database connection all remain real.
async function quiet(message: string) {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const fixture = await dispatch(message);
  const probes = () => fixture.storage.list_app_server_events().filter(e => e.method === "thread/read");
  const observe = () => vi.advanceTimersByTimeAsync(PROBE_AFTER_MS);
  return { ...fixture, probes, observe };
}

it("ignores malformed notifications and rejects invalid requests without losing the outstanding probe", async () => {
  const { app, status, observe } = await quiet("bad method");
  await observe();
  await vi.waitFor(() => expect(status().status).toBe("completed"));
  expect(status().finalReport.text).toBe("restored answer");
  expect(app.running).toBe(true);
  expect(await app.request("answer count", {}, 2)).toMatchObject({
    answers: 0, errors: [{ id: "bad-request", code: -32600 }],
  });
});

it("recovers a lost terminal from only the requested turn while the app-server remains up", async () => {
  const { app, status, storage, observe, probes, client } = await quiet("missed completion");
  const { turnId, executionObservation: { lastProgressAt } } = status();
  const { project_id, project_path } = storage.get_tracked_turn(turnId)!;
  app.config.bind_projects({ [project_id]: project_path });
  await observe();
  await vi.waitFor(() => expect(storage.get_tracked_turn(turnId)?.status).toBe("completed"));
  expect(app.running).toBe(true);
  expect(client.app_server).toBeNull();
  expect(probes()).toHaveLength(1);
  expect(storage.get_tracked_turn("other")).toBeNull();
  expect(JSON.stringify(storage.list_app_server_events())).not.toContain("private history");
  const result = status();
  expect(result).toMatchObject({
    status: "completed", slotState: { claimed: false }, finalReport: { text: "restored answer" },
    executionObservation: { state: "terminal", method: "thread/read", lastProgressAt },
    reconciliationState: { trustedTerminal: true },
  });
  expect(status().completedAt).toBe(result.completedAt);
  await observe();
  expect(probes()).toHaveLength(1);
});

it.each([["render", "executing_tool"], ["background", "background"], ["ask", "waiting_for_user_input"]])(
  "keeps a quiet %s turn in its own stage without inventing progress", async (message, stage) => {
    const { app, status, probes, observe } = await quiet(message);
    await vi.waitFor(() => expect(status().executionObservation.stage).toBe(stage));
    const { lastProgressAt } = status().executionObservation;
    const currentStatus = message === "ask" ? stage : "running";
    for (const n of [1, 2]) {
      const before = status().executionObservation.lastObservedAt;
      await observe();
      // The prior RPC reply may land just after the owner's interval tick.
      if (n === 2) await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
      await vi.waitFor(() => expect(status().executionObservation.lastObservedAt).not.toBe(before));
      expect(probes()).toHaveLength(n);
      expect(status()).toMatchObject({
        status: currentStatus, phase: currentStatus, slotState: { claimed: true }, reconciliationState: { trustedTerminal: false },
        executionObservation: { state: "current", currentStatus, stage, lastProgressAt,
          method: "thread/read", process: { state: "running" }, connection: "connected" },
      });
    }
    if (message === "ask") {
      const [interaction] = status().pendingInteractions;
      expect(await app.interactions.answer(interaction.interactionId, { answers: { q: "hidden-value" } },
        { current_process_generation: app.process_generation })).toMatchObject({ answered: true });
      await vi.waitFor(() => expect(status().finalReport?.text).toBe("verified"));
    } else await app.request("finish", {}, 2);
    expect(status()).toMatchObject({ status: "completed", slotState: { claimed: false } });
  },
);

it.each([
  ["missing", "turn_not_in_snapshot"], ["foreign thread", "turn_not_in_snapshot"], ["foreign cwd", "turn_not_in_snapshot"],
  ["unrecognized", "turn_state_unverified"], ["idle", "turn_state_unverified"],
  ["unsupported", "turn_probe_rejected"], ["late probe", "turn_probe_timeout"],
])("keeps claims after a %s observation until fresh evidence arrives", async (mode, reason) => {
  const { app, worker, operation_id, storage, probes, observe, status } = await quiet(mode);
  const { lastObservedAt, lastProgressAt } = status().executionObservation;
  await observe();
  await vi.waitFor(() => expect(probes()).toHaveLength(1));
  if (mode === "late probe") await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
  await vi.waitFor(() => expect(status().executionObservation.reason).toBe(reason));
  expect(status().executionObservation).toMatchObject({
    process: { state: "running" }, connection: mode === "late probe" ? "unresponsive" : "connected",
  });
  await vi.advanceTimersByTimeAsync(20 * PROBE_AFTER_MS);
  worker.schedule_startable_operations();
  worker.cleanup_terminal_locks();
  expect(probes()).toHaveLength(1);
  expect(worker.active_operations().map(row => row.operation_id)).toEqual([operation_id]);
  expect(storage.list_resource_locks({ operation_id }).length).toBeGreaterThan(0);
  expect(status()).toMatchObject({
    status: "running", phase: "recovery_pending", slotState: { claimed: true }, attemptCount: 1,
    pollRecommended: true, reconciliationState: { trustedTerminal: false },
    executionObservation: { state: "unknown", currentStatus: null, lastObservedAt, lastProgressAt, reason,
      recoveryAction: "poll_operation_status", process: { state: "unknown" }, connection: "unknown" },
  });
  expect(status().finalReport).toBeUndefined();
  await app.request(mode === "late probe" ? "release/probe" : "finish", {}, 2);
  expect(status()).toMatchObject({ status: "completed", slotState: { claimed: false },
    finalReport: { text: mode === "late probe" ? "restored answer" : "late completion" } });
  expect(storage.get_tracked_turn("other")).toBeNull();
  expect(JSON.stringify(storage.list_app_server_events())).not.toContain("private history");
});

it("does not overwrite newer activity with a delayed snapshot or query a revoked grant", async () => {
  const { app, observe, probes, status } = await quiet("out of order");
  await observe();
  await vi.waitFor(() => expect(status().executionObservation.stage).toBe("executing_tool"));
  expect(status()).toMatchObject({ status: "running", executionObservation: { state: "current", method: "item/started" } });
  app.config.bind_projects({});
  await vi.advanceTimersByTimeAsync(3 * PROBE_AFTER_MS);
  expect(probes()).toHaveLength(1);
  expect(status()).toMatchObject({ phase: "recovery_pending", slotState: { claimed: true },
    executionObservation: { currentStatus: null, reason: "observation_stale" } });
});

it("persists an interrupt ACK without completing the operation, then consumes only matching confirmation", async () => {
  const { operation_id, status, client, worker, app, storage } = await dispatch("interrupt ack");
  const before = status();
  const { commandId } = await client.call("codex_interrupt_turn", { operation_id });
  expect(status().interruptState).toBeUndefined();
  await worker.process_worker_commands();
  const command = await client.call("codex_get_worker_command_status", { command_id: commandId });
  expect(command).toMatchObject({ status: "completed", result: {
    requestAccepted: true, interrupted: false, terminalConfirmed: false, status: "running", pollRecommended: true,
  } });
  const pending = status();
  expect(pending).toMatchObject({
    status: "running", slotState: { claimed: true }, executionObservation: before.executionObservation,
    interruptState: { requestedAt: expect.any(String), acknowledgedAt: expect.any(String) },
    reconciliationState: { trustedTerminal: false },
  });
  expect(pending.interruptState.confirmedAt).toBeUndefined();
  expect(await worker.service.call("codex_interrupt_turn", { operation_id })).toMatchObject({ interrupted: false });
  expect(storage.list_app_server_events().filter(e => e.method === "turn/interrupt")).toHaveLength(1);
  await app.request("confirm interrupt", {}, 2);
  const confirmed = status();
  expect(confirmed).toMatchObject({
    status: "interrupted", slotState: { claimed: false }, pollRecommended: false,
    interruptState: { ...pending.interruptState, confirmedAt: confirmed.completedAt }, reconciliationState: { trustedTerminal: true },
  });
  expect(storage.get_prompt_submission_by_operation(operation_id)?.status).toBe("interrupted");
  expect(storage.list_resource_locks({ operation_id })).toEqual([]);
  await app.request("finish", {}, 2);
  expect(status()).toMatchObject({ status: "interrupted", completedAt: confirmed.completedAt });
});

it("reports an interrupted turn to a queued client even when the interrupt ACK misses the command deadline", async () => {
  const { operation_id, worker, status, client } = await dispatch("interrupt lost ack");
  const { commandId } = await client.call("codex_interrupt_turn", { operation_id, timeout_seconds: 1 });
  await worker.process_worker_commands();
  expect(status()).toMatchObject({ status: "interrupted", reconciliationState: { trustedTerminal: true } });
  expect(await client.call("codex_get_worker_command_status", { command_id: commandId })).toMatchObject({
    status: "completed", commandTimedOut: false, result: {
      operationId: operation_id, requestAccepted: false, interrupted: true, terminalConfirmed: true, status: "interrupted",
      interruptState: { confirmedAt: status().completedAt }, pollRecommended: false,
    },
  });
});

it.each([
  ["empty", "failed", null], ["tool", "completed", "tool"], ["history", "completed", "assistant"],
  ["concurrent history", "completed", "assistant"],
])("preserves %s completion evidence when an interrupt loses its ACK", async (kind, expected, source) => {
  const { operation_id, worker, status, client, storage } = await dispatch(`interrupt ${kind === "tool" ? "tool" : "empty"} completion`);
  let peerResult;
  if (source === "assistant") {
    const { thread_id, turn_id, cwd } = storage.get_operation(operation_id)!;
    const dir = join(client.config.kb_history_projects_root, "Project", "threads", thread_id);
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(dir, turn_id + ".json"), JSON.stringify({
      record_type: "turn", ids: { thread_id, turn_id }, status: "completed",
      project: { name: "Project", key: "Project", cwd },
      timestamps: { created_at_utc: now, updated_at_utc: now, completed_at_utc: now },
      messages: [{ sequence: 1, role: "assistant", text: "report from the same attempt" }],
    }));
    if (kind === "concurrent history") {
      const files = worker.service.catalog.kb_history;
      const read = files.parse_thread_dir.bind(files);
      vi.spyOn(files, "parse_thread_dir").mockImplementationOnce((...args) => {
        const snapshot = read(...args);
        peerResult = client.operations.codex_get_turn_status({ turn_id, thread_id });
        return snapshot;
      });
    }
  }
  const { commandId } = await client.call("codex_interrupt_turn", { operation_id, timeout_seconds: 1 });
  await worker.process_worker_commands();
  if (kind === "concurrent history") expect(peerResult).toMatchObject({
    status: "completed", finalMessage: "report from the same attempt",
  });
  const terminal = status();
  const error = kind === "empty" ? { lastError: "no_session_result" } : {};
  expect(terminal).toMatchObject({
    status: expected, ...error, reconciliationState: { trustedTerminal: true },
    sessionResult: { produced: !!source, source },
  });
  expect(await client.call("codex_get_worker_command_status", { command_id: commandId })).toMatchObject({
    status: "completed", commandTimedOut: false, result: {
      operationId: operation_id, threadId: terminal.threadId, turnId: terminal.turnId,
      requestAccepted: false, interrupted: false, terminalConfirmed: true, status: terminal.status, ...error, pollRecommended: false,
    },
  });
});

it.each([["interrupt race", "completed"], ["interrupt exit", "unknown_after_app_server_exit"],
  ["interrupt lost ack", "interrupted"]])("preserves actual evidence after %s", async (message, expected) => {
  const { operation_id, worker, status, app } = await dispatch(message);
  const result = await worker.service.call("codex_interrupt_turn", { operation_id, timeout_seconds: 1 });
  if (message === "interrupt exit") await app.stop();
  const terminal = status();
  expect(terminal).toMatchObject({
    status: expected, slotState: { claimed: false }, pollRecommended: false,
    interruptState: { requestedAt: expect.any(String) },
    reconciliationState: { trustedTerminal: message !== "interrupt exit" },
  });
  if (expected === "completed") expect(terminal.finalReport.text).toBe("completed before interrupt");
  if (expected === "interrupted") {
    expect(result).toMatchObject({ interrupted: true, requestAccepted: false, terminalConfirmed: true });
    expect(terminal.interruptState).toMatchObject({ confirmedAt: terminal.completedAt, unconfirmedAt: expect.any(String) });
  } else {
    expect(result.interrupted).not.toBe(true);
    expect(terminal.interruptState.confirmedAt).toBeUndefined();
  }
  if (message === "interrupt exit") expect(terminal.executionObservation.process).toMatchObject({ state: "exited", exitCode: 19 });
  expect(status().completedAt).toBe(terminal.completedAt);
});

it.each([["interrupt timeout", "unconfirmedAt"], ["interrupt rejected", "rejectedAt"]])(
  "does not infer interruption or free a slot on %s", async (message, field) => {
    const { operation_id, status, worker, app } = await dispatch(message);
    const result = await worker.service.call("codex_interrupt_turn", { operation_id, timeout_seconds: 1 });
    expect(result.error).toBeDefined();
    expect(status()).toMatchObject({ status: "running", slotState: { claimed: true }, interruptState: {
      requestedAt: expect.any(String), [field]: expect.any(String),
    } });
    await app.request("finish", {}, 2);
    expect(status()).toMatchObject({ status: "completed", finalReport: { text: "late completion" } });
  },
);

it("never redirects a stop for a settled operation to another active turn on the same thread", async () => {
  const { operation_id, status, worker, app, storage } = await dispatch("hold");
  const { threadId: thread_id, turnId: turn_id } = status();
  await app.request("finish", {}, 2);
  app.tracker.register_turn({ thread_id, turn_id: "later" });
  const stop = (args: object) => worker.service.call("codex_interrupt_turn", { operation_id, ...args });
  for (const args of [{ turn_id: "later" }, { thread_id: "other", turn_id }]) {
    expect(await stop(args)).toMatchObject({ error: { code: "INVALID_ARGUMENT" } });
  }
  expect(await stop({})).toMatchObject({ status: "completed", terminalConfirmed: true, interrupted: false, turnId: turn_id });
  expect(storage.get_tracked_turn("later")?.status).toBe("running");
  expect(storage.list_app_server_events().some(e => e.method === "turn/interrupt")).toBe(false);
  expect(status().status).toBe("completed");
});
