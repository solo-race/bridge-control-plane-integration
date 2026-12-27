import { once } from "node:events";
import { expect, it, onTestFinished, vi } from "vitest";
import { ServerConfig } from "../src/config.js";
import { PROBE_AFTER_MS, PROBE_TIMEOUT_MS } from "../src/execution_observation.js";
import { ToolService } from "../src/tools.js";
import { CentralWorker } from "../src/worker.js";
import { service_fixture } from "./service_fixture.js";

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

it.skipIf(process.platform === "win32")("holds claims on stdout EOF until the owned child actually exits", async () => {
  const { app, worker, status, storage, operation_id } = await dispatch("hold");
  const child = app.process!;
  const exited = once(child, "exit");
  await expect(app.request("drop stdout", {}, 2)).rejects.toThrow("stdout closed");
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
      expect(app.interactions.answer(interaction.interactionId, { answers: { q: "hidden-value" } },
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
