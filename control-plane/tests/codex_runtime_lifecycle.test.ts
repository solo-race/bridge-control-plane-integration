import { once } from "node:events";
import { expect, it, onTestFinished, vi } from "vitest";
import { ServerConfig } from "../src/config.js";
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
